import { getCharacter, getPersona } from './db';
import type { ChatRow } from './db';
import type { EffectiveSettings } from './effective';
import { assemble, renderPersona } from '../../src/lib/prompt/assemble';
import type { AssembledPrompt, WireMessage } from '../../src/lib/prompt/types';
import type { AssembleInput } from '../../src/lib/prompt/input';
import { resolvePromptList } from '../../src/lib/presets/promptList';
import type { ResolvedPromptList } from '../../src/lib/presets/promptList';
import { applyScripts, placementForRole } from '../../src/lib/presets/regexScripts';
import { computeWindowStart } from '../../src/lib/prompt/window';
import { estimateChatTokens, estimateTokens, applyCalibration } from '../../src/lib/tokenEstimate';
import { alwaysOnLore, matchLore, parseLorebook } from '../../src/lib/cards/lorebook';
import type { CharacterCardJson } from '../../src/lib/cards/types';
import { renderMemoryBlock, renderMemoryBox } from '../../src/lib/prompt/memoryBlock';
import { dynamicMacrosIn, substituteHead, substituteTail } from '../../src/lib/prompt/macros';
import { renderStateBlock } from '../../src/lib/prompt/stateBlock';
import {
  renderAntiRepetition,
  renderCraftBlock,
  renderCraftDensity,
  renderCraftDialogue,
  renderCraftLength,
  renderContentPolicy,
  renderVocalisation,
} from '../../src/lib/prompt/craftBlock';
import { recall } from './memory/recall';
import { openerShapeLines, recentPhrases } from '../../src/lib/prose/guard';
import { isSuppressed, loadRules, ruleTerms } from './memory/rules';
import { summaryDateSpan } from '../../src/lib/prompt/memoryBlock';
import { loadStateForTurn } from './state/update';
import type { StatePoint } from './turn';
import { loadSceneSetup } from './scene';
import type { SceneSetup } from '../../src/lib/scene/setup';
import { loadPathTail, VISIBLE_PATH_SEQ_CTE, type BranchRow } from './branch';
import { loadCast, type CastRow } from './cast';
import { asNumber } from '../../src/lib/json';
import type { Frame } from './frame';
import type { Role } from '../../src/lib/prompt/types';

export { type Frame };

/**
 * One SSE event. `data: <json>\n\n`, the only shape either stream writes.
 *
 * Generic over the frame rather than fixed to `Frame`: the chat stream and the consult
 * stream are different protocols, and neither one's union belongs in the other's file. All
 * this needs is a tagged object to serialize.
 */
export function send<F extends { type: string }>(
  controller: ReadableStreamDefaultController<Uint8Array>,
  frame: F,
): void {
  controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
}

/**
 * Keeps an SSE response alive while the model is silent.
 *
 * The server sets `idleTimeout: 120` (server/index.ts) and a reverse proxy may have its own.
 * A provider that thinks before answering writes nothing for that whole time, so the socket
 * is closed and the browser sees a bare 502 with no frames at all — measured on prod: the
 * chat consultant answered in 2 seconds on four presses and returned 502 after 116.9 seconds
 * with zero bytes on the fifth. The reader's report was "I press the button, it doesn't reply
 * at all", which is exactly what a closed socket looks like: no error frame, no text.
 *
 * A comment line is SSE's own keep-alive: `parseSse` skips `:` lines, and a proxy forwards
 * them without touching its own buffering. Started before the model call and stopped in
 * `finally`, so no timer outlives the response.
 */
export function heartbeat(
  controller: ReadableStreamDefaultController<Uint8Array>,
  intervalMs = 10_000,
): () => void {
  const encoder = new TextEncoder();
  const timer = setInterval(() => {
    try {
      controller.enqueue(encoder.encode(': keepalive\n\n'));
    } catch {
      // The response is already closed; there is nothing left to keep alive.
      clearInterval(timer);
    }
  }, intervalMs);
  return () => clearInterval(timer);
}

export interface PromptOptions {
  mode: 'send' | 'regenerate' | 'impersonate' | 'continue';
  /**
   * Exclude this row and everything after it from the history window.
   *
   * `null` keeps the whole visible path. Set for the two modes where the transcript
   * continues PAST the point being written:
   *
   *  - `send` — the reader's message is not written yet, so nothing is cut; it arrives as
   *    the tail instead.
   *  - a recovery `continue` — the reader's row already exists and IS the target, and it is
   *    passed as `userContent`, so including it would duplicate it.
   *  - `regenerate` — the target reply and every turn after it are about to be replaced, so
   *    the model must not read them. The client already hides them (`Chat.tsx` cuts the
   *    visible list at the target); the prompt has to agree, or the model writes an early
   *    turn while reading how the story turned out — the same defect as an unbounded world
   *    state or memory, through the largest door of the three.
   *
   * Rows before this seq are the target's ANCESTORS on the path, which is what a re-roll
   * should see. That holds by construction: a child is always inserted after its parent, so
   * an ancestor's `seq` is always lower than its descendant's.
   */
  historyCutoff: number | null;
  /**
   * Whether this turn reads the FULL visible path, so the window anchor it computes may
   * be persisted.
   *
   * `send` reads the full path — its cutoff excludes only the reader's own new row, which
   * sits after every history row — so it must persist the anchor. That persistence is what
   * keeps the window's start FIXED while the window grows, which is the whole basis of the
   * cache. `regenerate` and a recovery `continue` read a view that STOPS at the target, and
   * an anchor derived from that truncated view would shrink the chat's context for every
   * later turn.
   *
   * Defaults to `historyCutoff === null`, the meaning it had before `send` carried a cutoff.
   */
  forward?: boolean;
  /**
   * Where the turn's world state is read from — an anchor row on the visible path plus
   * whether the anchor's own snapshot counts. See `statePointFor`.
   *
   * Reading from the path, never the live document, is what makes a delete un-advance the
   * world with it: the snapshot on a row is the state that row's own turn produced, so a
   * deleted turn's snapshot is off the path and cannot be read. A regenerate excludes its
   * target's snapshot (the outcome of the reply being rewritten); a send includes the
   * tail's (the state the new turn extends).
   */
  statePoint: StatePoint;
  userContent: string;
  /** Mode-specific instruction appended to the tail, after the author's note. */
  tailExtra: string;
  /**
   * The reader's one-shot steering for this turn only (the composer's chips: "more
   * conflict"). Joins the same instruction slot, dead last before their own message —
   * see the composition below. Per-turn state by construction; it must never be
   * assembled anywhere near the cached prefix.
   */
  steer?: string;
}

/**
 * Assembles the prompt for one turn.
 *
 * The mode changes only two things: which rows count as history, and what the tail ends
 * with. Everything before `tailStart` is identical across modes, which is what keeps the
 * cached prefix valid when the user re-rolls a reply.
 */
export async function buildPrompt(
  env: Env,
  chat: ChatRow,
  settings: EffectiveSettings,
  options: PromptOptions,
): Promise<AssembledPrompt> {
  const character = chat.character_id ? await getCharacter(env, chat.character_id) : null;
  if (!character) throw new Error('chat has no character');
  const card = JSON.parse(character.card_json) as CharacterCardJson;
  const personaRow = chat.persona_id ? await getPersona(env, chat.persona_id) : null;

  // `{{char}}` and `{{user}}` resolve to values fixed for the chat's life, so applying
  // them to the head leaves the cached prefix byte-identical between turns. Built here
  // because a preset prompt list is resolved (and measured) before the history window.
  //
  // `{{user}}` is only substituted when a persona actually exists. Falling back to "You"
  // is worse than leaving the placeholder: it produces "She calls You by name", which
  // reads as a proper noun and makes the model invent a name for the user.
  const macroContext = personaRow
    ? { char: card.name, user: personaRow.name, persona: personaRow.name }
    : { char: card.name, user: null, persona: null };

  // The craft document lives in `chat_scene_setup`, not on the chat row. One D1 row read,
  // the same read `maybeUpdateState` already performs after every turn.
  const setup = await loadSceneSetup(env, chat.id);
  // Rendered once: the same text feeds the head measurement and the assembled head.
  const craftBlock = renderCraftBlock(setup.craft);

  // A prompt-list preset (Freaky Frankenstein / SillyTavern) owns the head: its entries
  // are stored verbatim and its markers name where the card, persona and lorebook go.
  // Resolved before the budget is decided because `headTokens` must measure the real head.
  const promptListActive = settings.presetPrompts.length > 0;
  let presetList: ResolvedPromptList | null = null;
  let presetHead: WireMessage[] = [];
  if (promptListActive) {
    const alwaysOn = alwaysOnLore(parseLorebook(card.characterBook)).map((entry) => ({
      id: entry.id,
      content: substituteHead(entry.content, macroContext),
    }));
    presetList = resolvePromptList({
      prompts: settings.presetPrompts,
      order: settings.presetPromptOrder,
      markers: {
        worldInfoBefore: alwaysOn.map((entry) => entry.content).join('\n\n'),
        personaDescription: personaRow
          ? substituteHead(
              renderPersona({ name: personaRow.name, description: personaRow.description ?? '' }),
              macroContext,
            )
          : '',
        charDescription: substituteHead(card.description, macroContext),
        charPersonality: substituteHead(card.personality, macroContext),
        scenario: substituteHead(card.scenario, macroContext),
        worldInfoAfter: '',
        dialogueExamples: substituteHead(card.mesExample, macroContext),
      },
      context: {
        char: card.name,
        user: personaRow?.name ?? null,
        persona: personaRow?.name ?? null,
      },
    });
    presetHead = presetList.head.map((entry) => ({ role: entry.role, content: entry.content }));
  }

  // The history is the VISIBLE PATH through the conversation tree, not every active row.
  //
  // Those were the same thing while a chat was a flat list. With branching they diverge:
  // regenerating an early reply leaves the old continuation in the table, inactive and
  // off the path, so a flat filter would feed the model a scene the reader can no longer
  // see — and worse, one containing two different versions of the same turn.
  //
  // `walkPath` follows the active alternative at each position, so what the model reads
  // is exactly what is on screen.
  //
  // For `send`, the just-persisted user message is excluded from history and passed in
  // as the tail instead. Inferring it from the last row would turn any orphan user row
  // (from a turn that failed before the provider answered) into two consecutive user
  // turns, which providers reject.
  //
  // BOUNDED, and that is the point. This used to be `loadPath`, which walks the whole
  // conversation and then throws away everything before `window_start_seq` — so a turn on
  // a 2,000-message chat read 2,000 rows to send perhaps 60. The cost was quadratic in
  // conversation length on the hottest path in the app, and D1 bills row reads.
  //
  // The tail is the right set to load, because the persisted window start is held FIXED
  // while the window grows and only re-anchors when the budget is blown. That invariant
  // is what bounds the distance from `window_start_seq` to the tail: it is at most one
  // budget's worth of tokens, so a count derived from the budget is a real bound rather
  // than a guess. The floor keeps short chats whole and the ceiling keeps a single huge
  // message from being dropped — `computeWindowStart` has to SEE the message that does
  // not fit in order to decide where to re-anchor.
  const cutoff = options.historyCutoff;
  const forward = options.forward ?? cutoff === null;

  // The budget is expressed in real prompt tokens, but `content_tokens` is a local
  // estimate with a per-model bias. Applying the stored factor keeps the budget honest
  // for a model whose tokenizer differs from the estimator.
  const calibration = await loadCalibration(env, settings.model);

  const headTokens = estimateChatTokens(
    promptListActive ? presetHead : headMessages(card, personaRow, settings, craftBlock),
  );
  // The resolved prompt list's injected blocks and after-history prompts are part of the
  // tail for budget purposes: they are not in the history rows and not in the head.
  const presetTailText = presetList
    ? [
        ...presetList.injected.map((entry) => entry.content),
        ...presetList.afterHistory.map((entry) => entry.content),
      ].join('\n')
    : '';
  // Measured, not guessed: the pieces of the tail that are static this turn are counted
  // here, and the dynamic maxima are added at their own caps. See `tailReserveTokens`.
  const tailReserve = tailReserveTokens(
    settings,
    [
      promptListActive ? '' : renderContentPolicy(setup.craft),
      promptListActive ? '' : renderVocalisation(setup.craft),
      promptListActive ? '' : renderAntiRepetition(setup.craft),
      promptListActive ? '' : renderCraftLength(setup.craft),
      promptListActive ? '' : renderCraftDensity(setup.craft),
      promptListActive ? '' : renderCraftDialogue(setup.craft),
      settings.presetPostHistory,
      presetTailText,
      settings.authorsNote,
      settings.responseLengthRule,
      options.tailExtra,
      options.steer ?? '',
      options.userContent,
    ].join('\n'),
    calibration,
  );
  const historyBudget = Math.max(
    MIN_HISTORY_BUDGET,
    settings.contextBudget - headTokens - tailReserve,
  );

  const readWindow = (rows: BranchRow[]): Array<{
    seq: number;
    role: Role;
    content: string;
    content_tokens: number | null;
    speaker: string | null;
  }> => {
    const usable = cutoff === null ? rows : rows.filter((row) => row.seq < cutoff);
    return usable.map((row) => ({
      seq: row.seq,
      role: row.role,
      content: row.content,
      content_tokens: row.content_tokens,
      speaker: row.speaker,
    }));
  };

  // The load is bounded by the cutoff, not filtered after it. `loadPathTail` returns the
  // NEWEST rows of the path, so loading first and filtering afterwards would leave an early
  // `regenerate` with no history at all: on a 500-message chat, re-rolling turn 3 would read
  // the newest 400 rows, drop every one of them for being past the target, and send a prompt
  // with no scene in it.
  let limit = promptWindowLimit(historyBudget, calibration);
  let loaded = await loadPathTail(env, chat.id, limit, null, cutoff);
  let results = readWindow(loaded);

  const entries = (rows: typeof results) =>
    rows.map((row) => ({
      seq: row.seq,
      tokens: applyCalibration(row.content_tokens ?? estimateTokens(row.content), calibration),
    }));

  // The persisted window start describes the END of the path, because that is where the
  // budget is spent. It cannot be applied to a turn that stops early: `computeWindowStart`
  // treats its argument as the oldest row to INCLUDE, while a cutoff is an exclusive UPPER
  // bound, so flooring at the cutoff would exclude every row — the same empty-history
  // failure in a different place. With a cutoff the budget alone decides, working from the
  // loaded ancestry.
  //
  // The window start is still WRITTEN back below, from the full-path calculation, so the
  // chat's caching is unaffected by this turn's narrower read.
  const floor = forward ? chat.window_start_seq : 0;

  let windowStart = computeWindowStart(entries(results), floor, historyBudget);

  // The window wants rows older than the oldest one loaded, which means the load was too
  // small. Doubling ONCE is enough in every case the invariant above allows, and a loop
  // here would turn a wrong budget into an unbounded read — the exact failure this is
  // fixing. `loaded.length === limit` is what distinguishes "there is more to read" from
  // "that is the whole chat".
  if (windowStart < (results[0]?.seq ?? Infinity) && loaded.length === limit) {
    limit *= 2;
    loaded = await loadPathTail(env, chat.id, limit, null, cutoff);
    results = readWindow(loaded);
    windowStart = computeWindowStart(entries(results), floor, historyBudget);
    if (windowStart < (results[0]?.seq ?? Infinity) && loaded.length === limit) {
      // Still short. The prompt is still correct — it is windowed to what was loaded —
      // but the window start is older than the data, which means the budget arithmetic
      // does not match the conversation. Worth saying out loud rather than hiding.
      console.warn(
        `[window] chat=${chat.id} window_start_seq=${chat.window_start_seq} is older than ` +
          `the oldest of ${loaded.length} loaded rows (seq ${results[0]?.seq}); the context ` +
          `budget and the stored calibration disagree.`,
      );
    }
  }

  if (windowStart !== chat.window_start_seq) {
    // Persisted once per re-anchor, not per turn — the sawtooth is the point.
    //
    // NEVER written when the window was floored by a cutoff. A `regenerate` computes its
    // window from a truncated view, so persisting that value would record a window start
    // derived from the re-roll and shrink the chat's context for every later turn. The
    // persisted start belongs to the full path, which only a forward turn sees.
    if (forward) {
      await env.DB.prepare('UPDATE chats SET window_start_seq = ? WHERE id = ?')
        .bind(windowStart, chat.id)
        .run();
    }
  }

  // The cast, loaded once and used for two things: the tail block below, and the
  // `includeNames` prefixing here. Bounded by the same cut point as the memory and state
  // reads: a speaker introduced by a reply that has since been regenerated away was never
  // in this scene, and naming them puts a stranger in the room.
  const cast = await loadCast(env, chat.id, options.statePoint.seq);
  const multiSpeaker = cast.length > 1;

  // `includeNames` is the preset's lever for a scene with several speakers: prefix each
  // history row with who wrote it, so the model can tell who said what in a long script.
  // It was parsed, plumbed through `EffectiveSettings` and exposed in the preset editor
  // long before anything consumed it.
  const includeNames = settings.includeNames;

  const history = results
    .filter((row) => row.seq >= windowStart)
    .map((row) => ({ role: row.role, content: row.content, speaker: row.speaker }));
  // Recall is driven by whatever the user just said. In the non-send modes there is no
  // new user text, so the last thing in the conversation stands in for it.
  const recallQuery = options.userContent || history[history.length - 1]?.content || '';

  // Both blocks go in the TAIL. Recalled content and world state change as the scene
  // moves; putting either in the head would rewrite the cached prefix every turn.
  const [memoryBlock, stateBlock] = await Promise.all([
    buildMemoryBlock(
      env,
      chat.id,
      recallQuery,
      calibration,
      settings.contextBudget,
      options.statePoint.seq,
      setup,
    ),
    buildStateBlock(env, chat.id, calibration, options.statePoint, {
      bonds: setup.craft.bonds,
      threads: setup.craft.threads,
      // Derived/off chats keep their snapshots for memory dating but never inject them:
      // FF's own header is the clock of record in the prompt.
      stateMode: setup.stateMode,
    }),
  ]);

  // The cast block, when there is more than one speaker. It names the SHOWN name — the
  // CCv3 nickname, which is what the transcript calls the character — rather than the
  // card's title, which is often a dated label.
  //
  // Tail, not head: a cast grows during a scene, and a head block that changed would
  // rewrite the cached prefix every time someone was introduced.
  const castBlock = multiSpeaker ? renderCastBlock(cast, personaRow?.name ?? null) : '';

  // Keyword-triggered lorebook entries. Matched against the last `scanDepth` messages
  // and rendered into the TAIL — an entry firing on turn 12 must not rewrite the prefix
  // turns 1-11 already cached. Before this existed, the only way to use a card's world
  // knowledge was to mark every entry constant, which pays for all of it every turn.
  const loreEntries = parseLorebook(card.characterBook);
  const scanned = [...history.map((row) => row.content), options.userContent].filter(Boolean);
  const matched = matchLore(loreEntries, scanned, {
    scanDepth: settings.loreScanDepth,
    tokenBudget: Math.round(settings.loreTokenBudget * calibration),
    recursive: settings.loreRecursive,
    count: estimateTokens,
  });
  const loreBlock = matched.length > 0
    ? matched.map((hit) => hit.content).join('\n\n')
    : '';

  // The preset's regex suite on the prompt side: prompt-only scripts strip old
  // `<internal_states>` blocks and leaked thoughts from the history before it is sent
  // (FF's Context Saver has minDepth 2). Depth is distance from the newest message, with
  // the reader's new message (when there is one) counted as depth 0.
  const promptScripts = settings.presetRegexScripts;
  const newerThanHistory = options.userContent.length > 0 ? 1 : 0;
  const renderedHistory: WireMessage[] = history.map((row, index) => {
    const depth = history.length - 1 - index + newerThanHistory;
    const withRegex =
      promptScripts.length > 0
        ? applyScripts(row.content, promptScripts, 'prompt', {
            placement: placementForRole(row.role),
            depth,
          })
        : row.content;
    return {
      role: row.role,
      content: substituteHead(
        includeNames
          ? withSpeakerName({ ...row, content: withRegex }, character.name, personaRow?.name ?? null)
          : withRegex,
        macroContext,
      ),
    };
  });

  // Absolute in-chat prompts at depth >= 1 are spliced into the history at the
  // chronological position SillyTavern uses: depth 1 sits before the newest message,
  // depth 2 before the one before that, and so on. Depth 0 is emitted after the user
  // message in the tail below.
  const historyForPrompt: WireMessage[] = [];
  if (presetList && presetList.injected.some((entry) => entry.depth >= 1)) {
    const fullLength = renderedHistory.length + newerThanHistory;
    const insertAt = new Map<number, WireMessage[]>();
    const deeperFirst = presetList.injected
      .filter((entry) => entry.depth >= 1)
      .sort((a, b) => b.depth - a.depth);
    for (const entry of deeperFirst) {
      const position = Math.min(renderedHistory.length, Math.max(0, fullLength - entry.depth));
      const bucket = insertAt.get(position) ?? [];
      bucket.push({ role: entry.role, content: entry.content });
      insertAt.set(position, bucket);
    }
    for (let index = 0; index <= renderedHistory.length; index += 1) {
      const bucket = insertAt.get(index);
      if (bucket) historyForPrompt.push(...bucket);
      if (index < renderedHistory.length) historyForPrompt.push(renderedHistory[index]);
    }
  } else {
    historyForPrompt.push(...renderedHistory);
  }

  // The prompt side of the regex suite also runs on the reader's own message (placement 1,
  // depth 0). FF's user-input scripts are the thought strippers, which normally match
  // nothing in a reader's message.
  const renderedUserContent =
    promptScripts.length > 0 && options.userContent.length > 0
      ? applyScripts(options.userContent, promptScripts, 'prompt', {
          placement: placementForRole('user'),
          depth: 0,
        })
      : options.userContent;

  // Warn rather than silently accept: this is the one way a card can kill the cache
  // without anyone editing the app.
  const headSources = [
    card.systemPrompt || settings.systemPrompt,
    card.description,
    card.personality,
    card.scenario,
    card.mesExample,
    ...(promptListActive ? presetHead.map((message) => message.content) : []),
  ];
  const offending = [...new Set(headSources.flatMap(dynamicMacrosIn))];
  if (offending.length > 0) {
    console.warn(
      `[prefix-guard] chat=${chat.id} card has dynamic macros in the cached head ` +
        `(${offending.map((m) => `{{${m}}}`).join(', ')}); they are left unexpanded so the ` +
        `prefix stays stable. Move them to the tail to have them resolve.`,
    );
  }

  const input: AssembleInput = {
    // Order: the card's own system prompt, then the preset's, then the global default.
    // The card is the most specific statement of how this character should be played.
    systemPrompt: substituteHead(
      card.systemPrompt || settings.presetSystemPrompt || settings.systemPrompt,
      macroContext,
    ),
    character: {
      name: card.name,
      description: substituteHead(card.description, macroContext),
      personality: substituteHead(card.personality, macroContext),
      scenario: substituteHead(card.scenario, macroContext),
      mesExample: substituteHead(card.mesExample, macroContext),
    },
    persona: personaRow
      ? { name: personaRow.name, description: substituteHead(personaRow.description ?? '', macroContext) }
      : null,
    lorebook: alwaysOnLore(parseLorebook(card.characterBook)).map((entry) => ({
      id: entry.id,
      content: substituteHead(entry.content, macroContext),
    })),
    // A prompt list owns the head: its markers supply the card/persona/lorebook blocks.
    // An authored preset keeps Tessera's craft block and pre-history as before.
    ...(presetList
      ? { presetHead }
      : {
          craftBlock,
          preHistory: substituteHead(settings.presetPreHistory, macroContext),
        }),
    history: historyForPrompt,
    tail: {
      // The tail gets both tiers: it is after `tailStart`, so it cannot disturb the
      // cached prefix however much it changes.
      memoryBlock: substituteTail(memoryBlock, macroContext),
      stateBlock: substituteTail(stateBlock, macroContext),
      castBlock: substituteTail(castBlock, macroContext),
      loreBlock: substituteTail(loreBlock, macroContext),
      contentPolicy: promptListActive ? undefined : renderContentPolicy(setup.craft),
      vocalisation: promptListActive ? undefined : renderVocalisation(setup.craft),
      antiRepetition: promptListActive ? undefined : renderAntiRepetition(setup.craft),
      authorsNote: substituteTail(settings.authorsNote, macroContext),
      // Precedence, per the CCv2/v3 spec: the CARD's post-history instructions replace
      // the user's global setting. That is what the field is for — it is the card's own
      // final directive, sent after the user message, and the spec says frontends MUST
      // let it override the global value.
      //
      // `{{original}}` inside it expands to the global value, which is how a card can
      // extend the user's jailbreak rather than replace it.
      postHistoryInstructions: substituteTail(
        applyOriginal(card.postHistoryInstructions, settings.presetPostHistory || settings.authorsNote),
        macroContext,
      ),
      // The mode's own instruction — "write the next message", "write their next line".
      // It sat in `PromptOptions` unwired until now, so `continue` and `impersonate`
      // were sending nothing that told the model what they were asking for.
      //
      // Order in this slot IS precedence: the preset's reply-length rule first, then the
      // per-chat craft rules — length, paragraph density, dialogue frequency, each the
      // per-chat setting winning by being read later when both speak — then the mode's
      // instruction, a mode more specific about what to write still having the last word
      // over all of them, and the reader's one-shot steer dead last, the freshest thing
      // said before their own message. All per-turn state, so none of it can disturb the
      // cached prefix.
      instruction: substituteTail(
        [
          settings.responseLengthRule,
          promptListActive ? '' : renderCraftLength(setup.craft),
          promptListActive ? '' : renderCraftDensity(setup.craft),
          promptListActive ? '' : renderCraftDialogue(setup.craft),
          options.tailExtra,
          options.steer ?? '',
        ]
          .filter((part) => part.length > 0)
          .join('\n'),
        macroContext,
      ),
      userMessage: substituteTail(renderedUserContent, macroContext),
    },
    // Depth-0 injections (FF's Internal States + CoT, one message per role group) and
    // relative prompts listed after `chatHistory` (Post-History Instructions), emitted
    // after the user message exactly as SillyTavern does.
    ...(presetList
      ? {
          presetTail: [
            ...presetList.injected
              .filter((entry) => entry.depth === 0)
              .map((entry) => ({ role: entry.role, content: entry.content })),
            ...presetList.afterHistory.map((entry) => ({ role: entry.role, content: entry.content })),
          ],
        }
      : {}),
  };

  // Assistant prefill: the reply must start with this text. It is appended as a trailing
  // assistant message rather than a tail system instruction, because that is the only
  // form providers actually honour — a system message saying "start with X" is a request,
  // a trailing assistant turn is a fact the model continues from.
  const assembled = assemble(input, estimateChatTokens);

  if (settings.assistantPrefill.length > 0) {
    const prefill = substituteTail(settings.assistantPrefill, macroContext);
    assembled.messages.push({ role: 'assistant', content: prefill });
    // `tailStart` is unchanged, so the prefill sits AFTER the cacheable prefix — it is
    // per-turn state and must never enter the head.
  }

  return assembled;
}

/**
 * Tokens reserved for everything that is not history.
 *
 * The tail is assembled AFTER the window is chosen, so its size cannot be measured when
 * the window is decided — it has to be reserved. It used to be a flat 3,000, and that was
 * not a ceiling in two ways:
 *
 *  - the memory block is a SHARE of the window (6%), so it is 3,840 at a 64k context, not
 *    the 800 the old comment assumed;
 *  - the reply reserves its own `maxTokens` (the reply is part of the context the provider
 *    is asked to fit), which the preset sets to 5,000.
 *
 * Those two alone are 8,840 before a word of matched lore, the state block, the author's
 * note, or the card's post-history instructions. Measured on the live chat: a prompt of
 * 71,607 tokens against a configured 64,000 — 7.6k of overshoot, exactly the gap between
 * the old constant and what the tail actually costs.
 *
 * So it is measured: the static tail text is counted, and the dynamic maxima are added at
 * their own caps. Reserving too much costs a slightly shorter history; reserving too
 * little is what produced a prompt that ran over the configured context.
 */
function tailReserveTokens(
  settings: EffectiveSettings,
  /** The static tail text for this turn: craft tail blocks, notes, and the reader's message. */
  tailStatic: string,
  calibration: number,
): number {
  return (
    estimateTokens(tailStatic) +
    // The memory block's own cap, which `buildMemoryBlock` is given below.
    memoryBlockTokens(settings.contextBudget) +
    // `renderStateBlock` is called with `800 * calibration`.
    Math.round(800 * calibration) +
    // Matched lore is capped by the preset's budget, calibrated the same way.
    Math.round(settings.loreTokenBudget * calibration) +
    // The reply the model is about to write. Part of the context, not free.
    settings.maxTokens +
    // The cast block, which is built after the window is chosen.
    CAST_BLOCK_ALLOWANCE
  );
}

/** Room for a `Speakers in this scene:` block, which the window cannot see. */
const CAST_BLOCK_ALLOWANCE = 400;

/** Even an enormous card must leave room for a conversation. */
const MIN_HISTORY_BUDGET = 2048;

/**
 * The head, as wire messages.
 *
 * A second construction of the same text `assemble` will build, because the budget has to
 * be decided before `assemble` runs. It mirrors the head order exactly — system prompt,
 * character, mesExample, persona, lorebook — so the measurement matches what is sent.
 * The lorebook here is the always-on set only; keyword-triggered entries land in the tail
 * and are covered by the reservation.
 */
function headMessages(
  card: CharacterCardJson,
  persona: { name: string; description: string | null } | null,
  settings: EffectiveSettings,
  /** Tessera's craft settings, emitted last in the head. Empty when every block is off. */
  craftBlock?: string,
): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  const push = (content: string | undefined): void => {
    if (content) out.push({ role: 'system', content });
  };

  push(card.systemPrompt || settings.presetSystemPrompt || settings.systemPrompt);

  const lines: string[] = [];
  if (card.name.length > 0) lines.push(`Name: ${card.name}`);
  if (card.description.length > 0) lines.push(`Description: ${card.description}`);
  if (card.personality.length > 0) lines.push(`Personality: ${card.personality}`);
  if (card.scenario.length > 0) lines.push(`Scenario: ${card.scenario}`);
  push(lines.join('\n'));

  push(card.mesExample);

  if (persona) {
    const personaLines: string[] = [];
    if (persona.name.length > 0) personaLines.push(`Name: ${persona.name}`);
    if (persona.description) personaLines.push(`Description: ${persona.description}`);
    push(personaLines.join('\n'));
  }

  for (const entry of alwaysOnLore(parseLorebook(card.characterBook))) push(entry.content);

  // Last, mirroring `assemble`.
  push(craftBlock);

  return out;
}

/**
 * Tokens reserved for the memory block, taken out of the history budget.
 *
 * A SHARE of the window rather than a constant. 800 is the researched figure for a 128k
 * context (`docs/research/05-memory.md` §(e): rolling summary + retrieved memories are
 * ~5-10%, and the allocation grows with chat length "rather than staying fixed at 200"),
 * and a fixed 800 gave a 200k model the same memory as an 8k one — the long-chat case the
 * whole subsystem exists for. The share is clamped at both ends: the floor keeps a small
 * window from starving memory entirely, the ceiling keeps a huge one from handing the
 * narrator more recalled text than it can use coherently, which the same research warns
 * about ("adding tokens is not free even when they fit").
 */
const MEMORY_BLOCK_SHARE = 0.06;
const MEMORY_BLOCK_MIN = 400;
const MEMORY_BLOCK_MAX = 4000;

function memoryBlockTokens(contextBudget: number): number {
  return Math.round(
    Math.min(MEMORY_BLOCK_MAX, Math.max(MEMORY_BLOCK_MIN, contextBudget * MEMORY_BLOCK_SHARE)),
  );
}

/**
 * How many history rows a bounded walk should read for this budget.
 *
 * The budget is a token count, so it has to become a row count somehow. Rather than
 * assume an average message size — which is wrong in both directions, badly, for a scene
 * of one-word exchanges and for a scene of long paragraphs — the conversion uses the
 * floor and ceiling to bracket the answer and lets the re-anchor check in `buildPrompt`
 * correct it. A row is counted as at least 40 tokens, which is on the low side for prose
 * and therefore over-reads rather than under-reads.
 *
 * `MIN` is what keeps a short chat whole: below it, reading the tail IS reading the chat.
 * `MAX` is the ceiling that stops a chat with tiny messages from reading thousands of
 * rows to fill a budget they will never fill.
 */
const MIN_WINDOW_ROWS = 40;
const MAX_WINDOW_ROWS = 400;
const MIN_TOKENS_PER_ROW = 40;

function promptWindowLimit(contextBudget: number, calibration: number): number {
  const rows = Math.ceil((contextBudget * Math.max(calibration, 0.5)) / MIN_TOKENS_PER_ROW);
  return Math.min(MAX_WINDOW_ROWS, Math.max(MIN_WINDOW_ROWS, rows));
}

/**
 * The `Speakers in this scene:` block.
 *
 * Tells the narrator there is more than one voice and how to write them. The script form
 * is the contract `speakersIn` and `splitSpeakers` parse, so the instruction and the
 * parser are one design: a reply written any other way renders as a single speaker, which
 * is a correct degradation rather than a failure.
 *
 * Each member is listed by its SHOWN name — the CCv3 nickname, which is what the
 * transcript renders — because `loadCast` already resolved it from the card. The reader is
 * named last and marked as the reader, because the narrator must NOT write their lines: a
 * model that thinks it controls the reader writes the story for them.
 */
function renderCastBlock(cast: CastRow[], personaName: string | null): string {
  const lines = ['Speakers in this scene:'];
  for (const member of cast) {
    lines.push(
      member.is_primary === 1
        ? `- ${member.name} (the character you write)`
        : `- ${member.name} (a supporting character)`,
    );
  }
  lines.push(`- ${personaName ?? 'the reader'} (the reader)`);
  lines.push(
    "Write the reply as a script: each speaker's name on its own line, then their words " +
      'and actions. Write only the characters you control. Give each speaker a distinct ' +
      'voice and let them talk to each other, not only to the reader.',
  );
  return lines.join('\n');
}

/**
 * Prefixes a history row with who wrote it, for `includeNames`.
 *
 * The prefix has to be STABLE — the same row must render the same text on every turn or
 * the cached prefix changes and the whole cache is lost. That is why the speaker is read
 * from the row rather than inferred from the current cast: the cast grows, and inferring
 * would silently re-label old turns.
 *
 * A row with no stored speaker is the chat's own character, which is every row in a
 * single-character scene.
 */
function withSpeakerName(
  row: { role: Role; content: string; speaker: string | null },
  cardName: string,
  personaName: string | null,
): string {
  if (row.role === 'user') return `${personaName ?? 'User'}: ${row.content}`;
  if (row.role === 'system') return row.content;
  return `${row.speaker ?? cardName}: ${row.content}`;
}

/**
 * Renders the world-state document for the prompt TAIL.
 *
 * `atSeq` is the transcript point the state must describe. `null` renders nothing: a chat
 * with no recorded point has no state to state, and the empty document would render as an
 * empty block anyway. When it names a row, the state is read as of that moment
 * (`loadStateAt`) rather than as the live document, which is what stops a regenerate from
 * being told how the scene turns out.
 *
 * Returns '' when there is no state at that point, so `assemble` omits the segment entirely.
 */
async function buildStateBlock(
  env: Env,
  chatId: string,
  calibration: number,
  point: StatePoint,
  options: { bonds?: boolean; threads?: boolean; stateMode?: SceneSetup['stateMode'] },
): Promise<string> {
  if (options.stateMode === 'derived' || options.stateMode === 'off') return '';
  try {
    const state = await loadStateForTurn(env, chatId, point);
    return renderStateBlock(state, Math.round(800 * calibration), undefined, options);
  } catch (error) {
    console.warn(`[state] render failed for chat=${chatId}: ${messageOf(error)}`);
    return '';
  }
}

/**
 * Assembles the memory block for this turn. Returns '' when there is nothing to say, so
 * `assemble` omits the segment rather than emitting an empty system message.
 *
 * Failures degrade to "no memory this turn" rather than failing the turn: a missing FTS
 * index or an unconfigured summarizer must not cost the user their reply.
 */
export async function buildMemoryBlock(
  env: Env,
  chatId: string,
  query: string,
  calibration: number,
  contextBudget: number,
  beforeSeq: number | null,
  setup: SceneSetup,
): Promise<string> {
  // The memory box replaces the engine outright: no summaries, no facts, no recall. The
  // reader's own text is what the narrator remembers.
  if (setup.memoryMode === 'box') {
    return renderMemoryBox(
      setup.memoryBox,
      Math.round(memoryBlockTokens(contextBudget) * calibration),
      estimateTokens,
    );
  }

  try {
    // A broken rules row costs the boundary, not the whole memory block. Rules are checked
    // before recall so their terms can remove the rows they retired; the block itself is
    // rendered from what survives.
    const rules = await loadRules(env, chatId).catch(() => []);
    const terms = ruleTerms(rules);

    const [hits, summaries, recentReplies] = await Promise.all([
      recall(env, chatId, query, 8, beforeSeq, { suppressTerms: terms }),
      env.DB.prepare(
        // Two bounds, for two different ways a summary can be wrong here.
        //
        // `covers_to < ?2` excludes a summary of a LATER turn: a regenerate re-rolls an
        // earlier one, and a summary covering what has not happened yet describes the
        // future. This is the leak that made a re-roll of #3 aware of #9.
        //
        // The `EXISTS` excludes a summary whose range is no longer on the VISIBLE PATH.
        // Deleting the last version of a turn removes everything written after it, but the
        // summaries that covered those rows are in a side table and survive the delete.
        // Without this they keep being injected, describing a scene the reader removed.
        // `covers_to` is tested against the path rather than merely against `?2` because a
        // deleted turn's rows are still in the table with their old seqs.
        //
        // THREE, not `LIMIT 3` over every row. Taking the newest three by `covers_to` made
        // an ARC unreachable the moment three newer scenes existed — and an arc is the only
        // surviving record of the scenes it folded, because folding does not delete them
        // but the prompt never reads anything but the newest rows. Measured on a real chat:
        // 27 scenes plus one arc covering 1913-2112, and the block carried scenes 2767-2826
        // — so ~2,000 messages of story were in the database and in no prompt. An arc that
        // is still the newest thing covering its range is the compressed form of it, so the
        // two tiers are read separately and both fit in the block.
        `${VISIBLE_PATH_SEQ_CTE}
         SELECT id, tier, content, covers_date_from, covers_date_to FROM (
           SELECT id, tier, content, covers_date_from, covers_date_to, covers_to
             FROM summaries
            WHERE chat_id = ?1
              AND (?2 IS NULL OR covers_to < ?2)
              AND EXISTS (SELECT 1 FROM path WHERE path.seq = summaries.covers_to)
              AND summaries.deleted = 0
              AND tier = 'scene'
            ORDER BY covers_to DESC LIMIT 8
         )
         UNION ALL
         SELECT id, tier, content, covers_date_from, covers_date_to FROM (
           SELECT id, tier, content, covers_date_from, covers_date_to, covers_to
             FROM summaries
            WHERE chat_id = ?1
              AND (?2 IS NULL OR covers_to < ?2)
              AND EXISTS (SELECT 1 FROM path WHERE path.seq = summaries.covers_to)
              AND summaries.deleted = 0
              AND tier = 'arc'
            ORDER BY covers_to DESC LIMIT 6
         )`,
      )
        .bind(chatId, beforeSeq)
        .all<{
          id: string;
          tier: 'scene' | 'arc';
          content: string;
          covers_date_from: string | null;
          covers_date_to: string | null;
        }>(),
      env.DB.prepare(
        `${VISIBLE_PATH_SEQ_CTE}
         SELECT m.content FROM messages m JOIN path ON path.seq = m.seq
          WHERE m.chat_id = ?1 AND m.role = 'assistant' AND m.deleted = 0
            AND (?2 IS NULL OR m.seq < ?2)
          ORDER BY m.seq DESC LIMIT 8`,
      )
        .bind(chatId, beforeSeq)
        .all<{ content: string }>(),
    ]);

    const keptSummaries = summaries.results.filter(
      (row) => !isSuppressed(row.content, terms),
    );
    const visibleSummaries = [
      ...keptSummaries.filter((row) => row.tier === 'scene').slice(0, 3),
      ...keptSummaries.filter((row) => row.tier === 'arc').slice(0, 2),
    ];

    return renderMemoryBlock(
      {
        rules: rules.map((rule) => rule.text),
        avoid: [
          ...openerShapeLines(recentReplies.results.map((row) => row.content)),
          ...recentPhrases(recentReplies.results.map((row) => row.content), 8),
        ],
        summaries: visibleSummaries.map((row) => ({
          kind: 'summary' as const,
          refId: row.id,
          text: row.content,
          score: 0,
          at: summaryDateSpan(row.covers_date_from, row.covers_date_to),
        })),
        facts: hits.filter((hit) => hit.kind === 'fact'),
        events: hits.filter((hit) => hit.kind === 'event'),
        // Anything that is neither a fact nor an event is raw recalled transcript.
        recalled: hits.filter((hit) => hit.kind !== 'fact' && hit.kind !== 'event'),
      },
      Math.round(memoryBlockTokens(contextBudget) * calibration),
      estimateTokens,
    );
  } catch (error) {
    console.warn(`[memory] recall failed for chat=${chatId}: ${messageOf(error)}`);
    return '';
  }
}

export async function loadCalibration(env: Env, model: string | null): Promise<number> {
  if (!model) return 1;
  const row = await env.DB.prepare('SELECT factor FROM token_calibration WHERE model = ?')
    .bind(model)
    .first<{ factor: number }>();
  return asNumber(row?.factor, 1);
}

/**
 * Expands `{{original}}` to the user's own setting.
 *
 * The spec requires this and gives the reason: a card that does not use it silently
 * discards the reader's configured instructions, which is a surprise they cannot see or
 * debug. With it, a card can append its own directive to theirs instead of replacing it.
 */
function applyOriginal(cardValue: string, userValue: string): string {
  if (cardValue.length === 0) return userValue;
  if (!cardValue.includes('{{original}}')) return cardValue;
  return cardValue.replaceAll('{{original}}', userValue);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
