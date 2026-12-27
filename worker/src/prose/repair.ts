import { complete } from '../cheap';
import { loadEffectiveSettings } from '../effective';
import { loadSceneSetup } from '../scene';
import { addProseAlternative } from '../messages';
import {
  detectViolations,
  dialogueDiff,
  hasMessageLine,
  openerShapeLines,
  preservesDialogue,
  stripMachineBlocks,
  type GuardViolation,
} from '../../../src/lib/prose/guard';
import type { Craft, SceneSetup } from '../../../src/lib/scene/setup';
import { claimProse, clearProseStatus, setProseStatus } from './state';
import { learnProseBans } from './learn';

/**
 * The prose guard's repair pass.
 *
 * The prompt is assembled against the reply, not against the preset's whole instruction
 * stack. The model already read the rules when it wrote the reply; repeating them here
 * gives it a second document to average with the first, which is the failure the tail
 * blocks exist to avoid. What it gets instead is the voice block, the specific violations
 * on THIS reply, and one hard contract: narration changes, dialogue does not.
 */

/**
 * The paragraph ceiling is the setting itself: a number means "at most N", and the two
 * named values carry no count. Prompt and guard agree by construction — there is no
 * table left to drift from what the craft block sends.
 */
function paragraphCeiling(value: Craft['responseLength']): number | null {
  return typeof value === 'number' ? value : null;
}

/**
 * Dialogue share ceilings by frequency setting, as fractions of the reply's words.
 *
 * Each sits just above its setting's stated aim — silent aims at 0-10% and fires past
 * 15% — so a borderline reply does not badge. `balanced` aims at roughly half and only
 * fires on a clear overshoot; `off` leaves the share to the card.
 */
const DIALOGUE_SHARE_CEILING: Record<Craft['dialogueFrequency'], number | null> = {
  off: null,
  // The quiet frequencies are governed by spoken-line count instead: a share
  // ceiling lets long narration dilute three speeches into a "silent" reply.
  silent: null,
  sparse: null,
  balanced: 0.65,
  often: 0.85,
  talkative: 0.95,
};

/**
 * Whole-response spoken-line ceilings for the quiet frequencies: silent allows
 * one quoted line in the entire reply, sparse three. Phone-text lines never
 * count — they are transcript format, not speech (see `DialogueSplit.speech`).
 */
const DIALOGUE_LINE_CEILING: Record<Craft['dialogueFrequency'], number | null> = {
  off: null,
  silent: 1,
  sparse: 3,
  balanced: null,
  often: null,
  talkative: null,
};

/**
 * Fragment-share ceilings by rhythm setting. `percussive` permits fragments by
 * design and `off` leaves sentence shape to the card — the same null-means-the-card
 * shape as the dialogue ceilings above. `dynamic` allows short sentences for action
 * beats but not a reply that has stopped writing complete sentences.
 */
const FRAGMENT_CEILING: Record<Craft['rhythm'], number | null> = {
  off: null,
  uniform: 0.2,
  sprawling: 0.15,
  percussive: null,
  dynamic: 0.35,
};

/**
 * Whether a rewrite may touch a finding. Dialogue findings are flagged, never
 * rewritten: the repair contract preserves every quoted line exactly, so they
 * persist through every rewrite by design — and must never be counted as
 * problems the repair failed to fix.
 */
function isRewritable(violation: GuardViolation): boolean {
  return (
    violation.kind !== 'dialogueShare' &&
    violation.kind !== 'dialogueOpener' &&
    violation.kind !== 'dialogueLines'
  );
}

export interface RepairOptions {
  /** The button asks for the corrected version, so it becomes the visible one. */
  activate: boolean;
  /**
   * A manual rewrite of a reply the detector found nothing wrong with. The reader marked
   * it flat; the repair aims at the voice instead of at a violation list.
   */
  polish?: boolean;
}

export interface RepairResult {
  violations: GuardViolation[];
  /** The new swipe row, when one was written. */
  id?: string;
  repaired?: string;
  /**
   * The reply changed while the repair was running, so the result was thrown away. Not a
   * failure of the reader's text and not a fixed version: the status is cleared instead.
   */
  discarded?: boolean;
  /**
   * The findings are real but nothing a rewrite may touch — dialogue balance, which the
   * repair's preserve-every-line contract forbids cutting. The caller records `issues`
   * instead of spending a model call that can only fail.
   */
  noFixable?: boolean;
}

interface TargetRow {
  id: string;
  seq: number;
  role: string;
  content: string;
}

/**
 * Everything the repair needs to know about the reply before it writes a prompt.
 *
 * Split out of `repairReply` so the turn can inspect a reply ONCE — before `done`, to
 * persist `clean`/`issues`/`queued` — and hand the same answer to the repair. Re-running
 * detection inside the repair would read the same rows twice and could disagree with the
 * status the reader was just shown.
 */
export interface Inspection {
  setup: SceneSetup;
  target: TargetRow;
  previous: string[];
  /** Up to eight preceding replies for opening-shape rates; `previous` is the first three. */
  shapeHistory: string[];
  violations: GuardViolation[];
}

export async function inspectReply(
  env: Env,
  chatId: string,
  messageId: string,
): Promise<Inspection> {
  const setup = await loadSceneSetup(env, chatId);

  const target = await env.DB.prepare(
    `SELECT id, seq, role, content FROM messages
      WHERE id = ? AND chat_id = ? AND deleted = 0`,
  )
    .bind(messageId, chatId)
    .first<TargetRow>();
  if (!target) throw new Error('message not found');
  if (target.role !== 'assistant') throw new Error('only an assistant reply can be corrected');
  if (target.content.trim().length === 0) throw new Error('the reply is empty');

  const { results: previousRows } = await env.DB.prepare(
    `SELECT content FROM messages
      WHERE chat_id = ? AND role = 'assistant' AND deleted = 0 AND active = 1 AND seq < ?
      ORDER BY seq DESC LIMIT 8`,
  )
    .bind(chatId, target.seq)
    .all<{ content: string }>();
  const shapeHistory = previousRows.map((row) => row.content);
  const previous = shapeHistory.slice(0, 3);

  // A prompt-list preset (Freaky Frankenstein) owns length, dialogue balance and its own
  // banned vocabulary. Its bans are merged with the reader's; its presence turns off the
  // craft-derived ceilings, which describe Tessera's own craft controls and would flag an
  // FF reply for obeying FF's paragraph and dialogue rules instead.
  const chat = await env.DB.prepare('SELECT preset_id FROM chats WHERE id = ?')
    .bind(chatId)
    .first<{ preset_id: string | null }>();
  const settings = await loadEffectiveSettings(env, chat?.preset_id ?? null);
  const promptListActive = settings.presetPrompts.length > 0;
  const bans = [...setup.proseBans, ...settings.presetProseBans];

  const violations = detectViolations(target.content, {
    bans,
    previous,
    shapeHistory,
    maxParagraphs: promptListActive ? null : paragraphCeiling(setup.craft.responseLength),
    dialogueMax: promptListActive
      ? null
      : DIALOGUE_SHARE_CEILING[setup.craft.dialogueFrequency],
    dialogueLinesMax: promptListActive
      ? null
      : DIALOGUE_LINE_CEILING[setup.craft.dialogueFrequency],
    fragmentMax: promptListActive ? null : FRAGMENT_CEILING[setup.craft.rhythm],
  });

  return { setup, target, previous, shapeHistory, violations };
}

/**
 * One steering line for the NEXT turn, naming what the last reply was flagged for.
 *
 * The conversation history is the strongest prose instruction the model gets — it
 * copies its own recent replies — so a rule the last reply broke is worth restating
 * at the tail, in the freshest slot, with the actual findings attached. Detection
 * is local and deterministic; this never spends a model call, and any failure
 * degrades to no steer rather than a failed turn.
 */
export async function lastViolationSteer(env: Env, chatId: string): Promise<string> {
  try {
    const setup = await loadSceneSetup(env, chatId);
    if (setup.proseGuard === 'off') return '';
    const row = await env.DB.prepare(
      `SELECT id FROM messages
        WHERE chat_id = ? AND role = 'assistant' AND deleted = 0 AND active = 1
        ORDER BY seq DESC LIMIT 1`,
    )
      .bind(chatId)
      .first<{ id: string }>();
    if (!row) return '';
    const inspection = await inspectReply(env, chatId, row.id);
    if (inspection.violations.length === 0) return '';
    const findings = inspection.violations
      .slice(0, 3)
      .map((violation) => violation.detail)
      .join('; ');
    return `[Prose note: your last reply was flagged — ${findings}. Do not repeat those shapes in this reply. Stay in character; do not acknowledge this note.]`;
  } catch {
    return '';
  }
}

/** Whether the reply still holds the text the inspection was made against. */
async function stillHasContent(
  env: Env,
  chatId: string,
  messageId: string,
  content: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT content FROM messages WHERE id = ? AND chat_id = ? AND deleted = 0`,
  )
    .bind(messageId, chatId)
    .first<{ content: string }>();
  return row !== null && row.content.trim() === content.trim();
}

/**
 * The voice the repair is aiming at.
 *
 * The preset's `### NARRATION VOICE` section is the contract, and its `### VOICE SAMPLE`
 * is the shape. If the reader has written a sample for this chat, that one wins: it is the
 * most specific statement of what they want, and it is the only part of the prompt they
 * can change without editing a preset that other chats share.
 */
function voiceOf(postHistory: string, sample: string): string {
  const marker = '### NARRATION VOICE';
  const at = postHistory.indexOf(marker);
  const block = at >= 0 ? postHistory.slice(at) : postHistory;
  const trimmed =
    block.trim().slice(0, 6000) ||
    'A third-person narrator with a distinct voice: concrete, specific, and never a camera.';
  const readerSample = sample.trim().slice(0, 2400);
  if (readerSample.length === 0) return trimmed;
  return `${trimmed}\n\n<reader_sample>\n${readerSample}\n</reader_sample>`;
}

function systemPrompt(voice: string, violations: GuardViolation[], polish: boolean): string {
  // Flag-only kinds are never listed: the contract below forbids editing quoted lines,
  // and handing the model a dialogue finding next to that rule only teaches it to break
  // one of the two. The verifier still counts them; they simply persist as flagged.
  const list = violations
    .filter(isRewritable)
    .map((violation) =>
      violation.snippet
        ? `- ${violation.detail} — in: "${violation.snippet.slice(0, 160)}"`
        : `- ${violation.detail}`,
    )
    .join('\n');
  const problem = polish
    ? `The reader marked this reply as flat. No specific tic was named: make the narration more concrete, more specific, and more clearly in this voice without changing what happens.`
    : `The detector found these problems in the reply:\n${list}`;
  const kinds = new Set(violations.map((violation) => violation.kind));
  const fixes = [
    kinds.has('fragments')
      ? '- Join fragments into complete sentences of natural length, one idea per sentence.'
      : '',
    kinds.has('contrastFoil')
      ? '- Rewrite manufactured contrasts as the direct assertion alone, followed by one concrete specific.'
      : '',
    kinds.has('deliveryReport')
      ? '- Delete delivery reports ("the words came out…"); let the spoken line carry itself.'
      : '',
    kinds.has('scaffold')
      ? '- Replace scaffold comparisons with direct physical or behavioural description.'
      : '',
  ]
    .filter((line) => line.length > 0)
    .join('\n');
  const fixBlock = fixes ? '\n' + fixes + '\n' : '';
  return `You are correcting the prose of one roleplay reply. Rewrite ONLY the narration.

The voice this chat is written in:
${voice}

${problem}
${fixBlock}
Rules:
- Preserve every quoted line of dialogue exactly, in the same order. Preserve every phone message and every backticked line. They are not yours to edit.
- Preserve every event, action, and fact. Do not add plot, do not remove plot, do not invent a new beat.
- Change only the narration: the sentences between and around the dialogue.
- ${
    polish
      ? 'Do not add new events or description for its own sake. Replace generic summary and camera-report sentences with observed, specific detail.'
      : 'Fix the listed problems. Do not replace one stock beat with another from the same family.'
  }
- Preserve every markdown emphasis span and every paragraph break. Do not flatten a styled paragraph into plain text.
- Do not open on the previous reply's opening. Vary the first sentence.
- When a finding names an opening shape, change the shape itself — open on the character acting, on dialogue, on a sensation, on a consequence mid-sentence — not different words in the same shape. The same goes inside the reply: do not re-open paragraph after paragraph with "The …".
- Keep the paragraph count within one of the original unless a violation is the paragraph count itself.
- Output only the corrected reply. No preamble, no notes, no code fence, no explanation.`;
}

/** A merged paragraph beyond this is a wall of text, not a correction. */
const MERGED_PARAGRAPH_CAP = 700;

/**
 * Drops excess paragraph breaks until the text has at most `max` paragraphs.
 *
 * Paragraph count is the one setting that can be satisfied without a model: joining two
 * paragraphs with a space changes no word, no line of dialogue, and no event — only the
 * break. Returns null when the text already fits, when no safe join exists, or when every
 * join would build a wall past `MERGED_PARAGRAPH_CAP`; the model rewrite below handles
 * all three, because shortening is something only it can do.
 *
 * Two measured rules from the 2026-11-29 audit (16 failed repairs on one chat in two
 * days):
 *
 * - A join must never touch a paragraph containing a `**name**:` phone-message line.
 *   Joining moves that line off its line start, `splitDialogue` stops recognizing it, and
 *   `preservesDialogue` reads the result as changed dialogue — the merge is rejected and
 *   the model fallback fails on the same shape. The detector now exempts message blocks
 *   from the ceiling anyway, so these refusals are rare.
 * - Join the SMALLEST adjacent pair, not the last pair. Appending the last paragraph
 *   onto the previous one welded two monologues into one 1200-character wall — the
 *   reader's own complaint. Smallest-first distributes, and the cap compares against the
 *   longest paragraph the text already had: a join that lands under it never made
 *   anything worse than the model wrote.
 */
function mergeToCeiling(content: string, max: number): string | null {
  const paragraphs = content
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
  if (paragraphs.length <= max) return null;

  const longest = Math.max(...paragraphs.map((paragraph) => paragraph.length));

  while (paragraphs.length > max) {
    let best = -1;
    let bestLength = Number.POSITIVE_INFINITY;
    for (let index = 0; index < paragraphs.length - 1; index += 1) {
      // A join moves the right paragraph's first line (and the left one's last line) off
      // their line starts. Any `**name**:` line in either half would be corrupted.
      if (hasMessageLine(paragraphs[index]) || hasMessageLine(paragraphs[index + 1])) continue;
      const joined = paragraphs[index].length + paragraphs[index + 1].length + 1;
      if (joined < bestLength) {
        bestLength = joined;
        best = index;
      }
    }
    if (best === -1) return null;
    paragraphs[best] = `${paragraphs[best]} ${paragraphs[best + 1]}`;
    paragraphs.splice(best + 1, 1);
  }

  if (paragraphs.some((paragraph) => paragraph.length > Math.max(MERGED_PARAGRAPH_CAP, longest))) {
    return null;
  }
  return paragraphs.join('\n\n');
}

/**
 * Repairs one assistant reply.
 *
 * Returns the violations even when no repair was written, so the button can say "nothing
 * found" instead of failing silently. A repair that would change the dialogue, come back
 * empty, or fix nothing is rejected and reported as an error — the original is the only
 * thing on screen, and a second bad version is worse than the first.
 *
 * `inspection` is the caller's answer from `inspectReply`, when it has one. Passing it in
 * is what lets a turn detect once, persist the status, and hand the same violations to the
 * repair instead of reading the same rows twice.
 */
export async function repairReply(
  env: Env,
  chatId: string,
  messageId: string,
  options: RepairOptions,
  inspection?: Inspection,
): Promise<RepairResult> {
  const inspected = inspection ?? (await inspectReply(env, chatId, messageId));
  const { setup, target, previous, violations } = inspected;
  const polish = options.polish === true;

  if (setup.proseGuard === 'off') {
    throw new Error('prose guard is off for this chat');
  }
  if (violations.length === 0 && !polish) return { violations: [] };

  // The reply may have been edited, regenerated, or swiped while this was queued. A
  // correction of text that is no longer there belongs to no position on screen.
  if (!(await stillHasContent(env, chatId, messageId, target.content))) {
    await clearProseStatus(env, messageId);
    return { violations, discarded: true };
  }

  const fixable = violations.filter(isRewritable);
  if (fixable.length === 0 && !polish) return { violations, noFixable: true };

  const chat = await env.DB.prepare('SELECT preset_id FROM chats WHERE id = ?')
    .bind(chatId)
    .first<{ preset_id: string | null }>();
  const settings = await loadEffectiveSettings(env, chat?.preset_id ?? null);
  const promptListActive = settings.presetPrompts.length > 0;
  const bans = [...setup.proseBans, ...settings.presetProseBans];
  const ceiling = promptListActive ? null : paragraphCeiling(setup.craft.responseLength);
  const lengthOnly =
    violations.length > 0 && violations.every((violation) => violation.kind === 'length');

  // Freaky Frankenstein's Internal States block is machine markup appended to the
  // reply. The repair contract covers prose only, so the block is split off, never sent
  // to the repair model, and re-attached verbatim afterwards.
  const machineStart = /(<!--\s*GFX_START\s*-->|<internal_states\b[^>]*>)/i.exec(
    target.content,
  );
  const machine = machineStart ? target.content.slice(machineStart.index) : '';
  const targetProse = machineStart ? target.content.slice(0, machineStart.index) : target.content;

  let repaired: string | null = null;
  if (lengthOnly && ceiling != null) {
    // The count is formatting, not prose. No model call when a plain join can do it:
    // joining the surplus paragraphs preserves every word and always lands on the
    // ceiling, where the cheap model kept coming back with the same number of paragraphs
    // it was asked to remove. When the join would weld two long paragraphs into one
    // wall, `mergeToCeiling` refuses and the model rewrite below handles it — shortening
    // is something only it can do.
    repaired = mergeToCeiling(targetProse, ceiling);
  }
  if (repaired === null) {
    const voice = voiceOf(settings.presetPostHistory, setup.proseSample);
    const shapeLines = openerShapeLines(inspected.shapeHistory);
    const user = `Previous reply, for voice and to avoid its opening:\n${
      previous[0]?.trim().slice(0, 1600) ?? '(none)'
    }${
      shapeLines.length > 0 ? `\n\nRecent opening shapes:\n${shapeLines.join('\n')}` : ''
    }\n\nReply to correct:\n${targetProse}`;

    const result = await complete(env, {
      system: systemPrompt(voice, violations, polish),
      user,
      // A reply is ~300-900 tokens; 3500 leaves room for the correction plus the
      // side-channel's own thinking without inviting a rewrite of the whole scene.
      maxTokens: 3500,
      settings,
    });

    repaired = result.text
      .trim()
      .replace(/^```[a-z]*\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();

    if (machine.length > 0) {
      // Restored after the model's prose, exactly as it was stored. The repair model
      // never saw it and cannot rewrite, reorder or drop it.
      repaired = `${stripMachineBlocks(repaired).trimEnd()}\n\n${machine}`.trim();
    }

    // A rewrite that fixed everything except the count still gets the deterministic
    // merge; its other fixes survive, and the count is guaranteed instead of rejected.
    if (ceiling != null) {
      const merged = mergeToCeiling(repaired, ceiling);
      if (merged) repaired = merged;
    }
  }

  if (repaired.length === 0) throw new Error('the repair came back empty');
  if (repaired === target.content.trim()) throw new Error('the repair did not change anything');
  // A floor, not only a ratio. A short reply (a line and a beat) legitimately corrects
  // into a paragraph, and a bare 2.5x rule rejected that as expansion. The ratio still
  // catches a model that turns one reply into a scene.
  if (repaired.length > Math.max(target.content.length * 2.5, 600)) {
    throw new Error('the repair expanded the reply too far to be a correction');
  }
  if (!preservesDialogue(target.content, repaired)) {
    const diff = dialogueDiff(target.content, repaired);
    throw new Error(
      `the repair changed the dialogue${diff ? ` ${diff}` : ''}; it was not applied`,
    );
  }

  const after = detectViolations(repaired, {
    bans,
    previous,
    shapeHistory: inspected.shapeHistory,
    maxParagraphs: ceiling,
    dialogueMax: promptListActive
      ? null
      : DIALOGUE_SHARE_CEILING[setup.craft.dialogueFrequency],
    dialogueLinesMax: promptListActive
      ? null
      : DIALOGUE_LINE_CEILING[setup.craft.dialogueFrequency],
    fragmentMax: promptListActive ? null : FRAGMENT_CEILING[setup.craft.rhythm],
  });
  if (polish) {
    // There was nothing to fix, so there is no violation count to improve. The only
    // failure mode a polish can introduce is a new tic of its own.
    if (after.length > 0) {
      throw new Error(
        `the rewrite introduced ${after.length} problem${after.length === 1 ? '' : 's'}; it was not applied`,
      );
    }
  } else if (after.length >= violations.length) {
    // The flagged kinds persist through every rewrite by design (see `isRewritable`),
    // so a raw count reads as failure even when the rewrite did its whole job — or,
    // as here, reports "3 of 3" when only one problem was ever rewritable. Count
    // what the rewrite could touch; name the rest as flagged, not failed.
    const flagged = violations.length - fixable.length;
    if (flagged > 0) {
      const left = after.filter(isRewritable).length;
      throw new Error(
        `the repair left ${left} of ${fixable.length} rewritable problem${fixable.length === 1 ? '' : 's'} (${flagged} flagged, not rewritten); it was not applied`,
      );
    }
    throw new Error(
      `the repair left ${after.length} of ${violations.length} problems; it was not applied`,
    );
  }

  // Re-read immediately before writing. The model call above is the long part; an edit
  // that landed during it must win, not the correction of the old text.
  if (!(await stillHasContent(env, chatId, messageId, target.content))) {
    await clearProseStatus(env, messageId);
    return { violations, discarded: true };
  }

  const id = await addProseAlternative(env, chatId, messageId, repaired, options.activate);

  // An activated repair is an accepted fix: what it removed from the narration is
  // the reader's taste stated as a diff. Learn it the same conservative way hand
  // edits are learned (stock beats and repeated phrases only). A failed learn must
  // never surface as a failed repair — the version is already stored.
  if (options.activate) {
    try {
      await learnProseBans(env, chatId, target.content, repaired);
    } catch (error) {
      console.warn(
        `[prose] learning from repair failed for chat=${chatId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  return { violations, id, repaired };
}

/**
 * The auto pass. Runs after a turn, behind `waitUntil`.
 *
 * A correction that arrives after the reader has started replying is a version they did
 * not ask for; it is added inactive, so the transcript's swipe count changes and the text
 * on screen does not. The client polls the status endpoint while the row is on screen and
 * reloads once when the claim settles, which is how it learns that `queued` became
 * `done` or `failed` without a blind fixed delay.
 */
export async function maybeGuardProse(
  env: Env,
  chatId: string,
  messageId: string,
  inspection?: Inspection,
): Promise<void> {
  const inspected = inspection ?? (await inspectReply(env, chatId, messageId));
  if (inspected.setup.proseGuard !== 'auto') return;
  if (inspected.violations.length === 0) return;

  // The claim is the lock. Auto and a Fix click can both arrive for the same reply; only
  // the one that moves the row out of `queued` gets to spend a model call.
  if (!(await claimProse(env, messageId, ['queued']))) return;

  // A regenerate between the turn and this job swaps the row off the visible path. A
  // correction of a hidden swipe is a version nobody will read and a status nobody
  // polls for — forget it instead of spending the call. (`repairReply` re-checks the
  // content before writing, but only after the model call; this check is before it.)
  const live = await env.DB.prepare(
    'SELECT active, deleted, content FROM messages WHERE id = ? AND chat_id = ?',
  )
    .bind(messageId, chatId)
    .first<{ active: number; deleted: number; content: string }>();
  if (
    !live ||
    live.deleted !== 0 ||
    live.active !== 1 ||
    live.content.trim() !== inspected.target.content.trim()
  ) {
    await clearProseStatus(env, messageId);
    return;
  }

  // A length-only repair removes paragraph breaks and changes no word. Showing it
  // immediately is the point: the reader set a paragraph count and the reply broke it.
  // Any prose rewrite stays inactive so the original can be compared — unless the
  // reader opted into applying fixes, in which case the repaired version becomes
  // active and the original is one swipe back.
  const lengthOnly = inspected.violations.every((violation) => violation.kind === 'length');

  try {
    const result = await repairReply(
      env,
      chatId,
      messageId,
      { activate: lengthOnly || inspected.setup.proseGuardApply },
      inspected,
    );
    if (result.discarded) {
      await clearProseStatus(env, messageId);
    } else if (result.noFixable) {
      await setProseStatus(env, messageId, 'issues', result.violations);
    } else {
      await setProseStatus(env, messageId, 'done', result.violations);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // The status is the reader's only evidence that a repair was attempted, so a write
    // failure here must not mask the repair's own failure.
    await setProseStatus(env, messageId, 'failed', inspected.violations, reason).catch(() => {});
    console.warn(`[prose] auto repair failed for chat=${chatId}: ${reason}`);
  }
}
