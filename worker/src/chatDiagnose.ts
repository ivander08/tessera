import { getChat, getCharacter, getPersona } from './db';
import { loadCast } from './cast';
import { loadStateForViewer } from './state/update';
import { loadPathTail, VISIBLE_PATH_SEQ_CTE } from './branch';
import { loadSceneSetup } from './scene';
import { settingsForChat } from './memory/settings';
import { loadRules } from './memory/rules';
import type { EffectiveSettings } from './effective';
import { recall } from './memory/recall';
import { buildMemoryBlock, loadCalibration } from './prompt';
import { renderStateBlock } from '../../src/lib/prompt/stateBlock';
import { estimateTokens } from '../../src/lib/tokenEstimate';
import { asArray, asRecord, asString, asStringArray } from '../../src/lib/json';
import { parseJsonReply, complete, streamCheap } from './cheap';
import { CONTENT_BLOCK, parseReply } from './forge/consult';
import { partialField } from './forge/partial';
import {
  SCENE_PATCH_FIELDS,
  type DiagnoseFinding,
  type DiagnoseFix,
  type DiagnoseTurn,
  type ScenePatchField,
} from '../../src/lib/diagnoseTypes';
import {
  DENSITY_OPTIONS,
  DIALOGUE_FREQUENCY_OPTIONS,
  MOMENTUM_OPTIONS,
  PROSE_GUARD_OPTIONS,
  RESPONSE_LENGTH_MAX,
  RESPONSE_LENGTH_MIN,
} from '../../src/lib/scene/setup';
import type { WireMessage } from './providers/types';
import type { ReasoningEffort } from '../../src/lib/reasoning';
import { characterBlock, parseCard, personaBlock } from './chatConsult';
import { renderRulesBlock } from '../../src/lib/prompt/memoryBlock';

/**
 * The exact `scene.patch` values per enum field, from the same option lists the UI
 * renders. One source for the prompt below and for `parseDiagnoseFix`: the prompt used
 * to say only "the enum value otherwise", which left the model to invent plausible
 * levels — "strict" for the prose guard, a level that does not exist — and the parser
 * accepted any non-empty string, so the invented fix reached the dock and died on Apply.
 */
const SCENE_PATCH_VALUES: Record<
  Exclude<ScenePatchField, 'responseLength'>,
  ReadonlySet<string>
> = {
  dialogueFrequency: new Set(DIALOGUE_FREQUENCY_OPTIONS.map((option) => option.value)),
  density: new Set(DENSITY_OPTIONS.map((option) => option.value)),
  momentum: new Set(MOMENTUM_OPTIONS.map((option) => option.value)),
  proseGuard: new Set(PROSE_GUARD_OPTIONS.map((option) => option.value)),
  // No exported option list: `parseSceneSetup` accepts exactly these two.
  memoryMode: new Set(['auto', 'box']),
};

export interface DiagnoseMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface DiagnoseOptions {
  chatId: string;
  messages: DiagnoseMessage[];
  model?: string;
  provider?: string;
  reasoning?: ReasoningEffort;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onPhase?: (phase: 'planning' | 'reading' | 'say') => void;
}

const DIAGNOSE_SYSTEM = [
  'You are a diagnostic consultant for one roleplay chat. The reader is not asking what to write next; they are asking why the chat is doing something they dislike, and what to change.',
  '',
  'You are given the real scene, the memory block the narrator receives for THIS question, a raw memory index (before rule suppression), the effective settings and craft, the recent transcript, and the preset text. Read them before diagnosing. When the narrator’s filtered block and the raw index disagree, that disagreement is often the answer.',
  '',
  'Rules:',
  '- Diagnose, do not rewrite the scene. The reader did not ask for prose.',
  '- Cite the evidence that supports each finding: a fact id, event id, summary id, message seq, setting name, or the rendered memory heading.',
  '- Separate causes: prompt/settings, memory selection, memory content, model limits, and craft. A model being weak is rarely the whole answer when the prompt is feeding it the same material.',
  '- Prefer the smallest fix that changes the cause. Do not propose ten changes when one removes the source.',
  '- Allowed fixes, and nothing else:',
  '  * fact.add: add a standing fact. "text" required; "pinned" optional.',
  '  * fact.delete: remove a fact or event from recall. "id" required.',
  '  * fact.supersede: retire a fact without deleting it. "id" required.',
  '  * fact.pin: pin or unpin a fact. "id" and "pinned" required.',
  '  * rule.add: add a standing reader boundary. "text" and "terms" required. Always-injected; terms suppress matching memories.',
  '  * rule.delete: remove a boundary. "id" required.',
  '  * summary.delete: remove a scene or arc from the prompt and recall. "id" required.',
  '  * summary.edit: replace a summary’s text, for a summary that teaches the wrong thing. "id" and "content" required.',
  '  * proseBan.add: add a phrase to the prose guard’s narration bans. "phrase" required. Bans match narration verbatim, so they kill one exact construction — use them for a repeated PHRASE, never as the fix for a repeated opening SHAPE.',
  '  * rule.add is the lever for an opening shape: when replies keep opening the same way ("The <noun> …" narration, or speech led by an ellipsis), propose a boundary naming the shape to rotate away from — e.g. "Never open a reply or a paragraph with \'The …\'; rotate openings: character action, dialogue, sensation." or "Start spoken lines with a word, never an ellipsis." — with "terms" naming the recurring openers. Do not propose banning each example phrase one by one; that is whack-a-mole and the shape survives.',
  `  * scene.patch: change one writing setting. "field" must be one of responseLength, dialogueFrequency, density, momentum, proseGuard, memoryMode. "value" must be exactly one of: responseLength — a paragraph ceiling 1-15, or "off"/"noLimit"; dialogueFrequency — ${[...SCENE_PATCH_VALUES.dialogueFrequency].join('|')}; density — ${[...SCENE_PATCH_VALUES.density].join('|')}; momentum — ${[...SCENE_PATCH_VALUES.momentum].join('|')}; proseGuard — ${[...SCENE_PATCH_VALUES.proseGuard].join('|')} ("button" = a Fix prose button on each reply, "auto" = a corrected swipe queued after each reply; there is no "strict" level, and auto-applying fixes is a separate toggle a scene.patch cannot set); memoryMode — auto|box. Any other value is invalid and is dropped.`,
  '- The reader approves every fix. You never apply one.',
  '',
  `# Output

Return ONLY a JSON object:
{
  "say": string,
  "findings": [{"claim": string, "evidence": string, "confidence": "high" | "medium" | "low"}],
  "fixes": [{"kind": "...", "label": string, "detail"?: string, ...kind fields}]
}

- "say" comes FIRST and is the readable diagnosis. Write it as prose with short sections: what you found, why it is happening, what you would change. It is streamed as you write it.
- "findings" are the checkable claims. Keep them short; cite exact ids/seqs.
- "fixes" are proposals, not actions. At most 8. A fix that needs an id must use one from the packet.
- No prose outside the JSON. No code fences.`,
  '',
  CONTENT_BLOCK,
].join('\n');

const PLAN_SYSTEM = [
  'You plan evidence retrieval for a roleplay-chat diagnosis. You have the reader’s question and a compact map of what is available. Do not diagnose yet.',
  '',
  'If the map is enough, return {"queries":[],"factIds":[],"summaryIds":[],"seqs":[]}.',
  'Otherwise return JSON with any of:',
  '  "queries": string[] — up to 3 search strings; each searches messages, facts and summaries.',
  '  "factIds": string[] — up to 6 fact/event ids to read in full.',
  '  "summaryIds": string[] — up to 6 summary ids to read in full.',
  '  "seqs": [[from,to], ...] — up to 2 message ranges on the visible path.',
  'Ask only for what would change the diagnosis. No prose outside the JSON.',
].join('\n');

const TRANSCRIPT_TOKENS = 8000;
const PRESET_CHARS = 6000;
const FACT_ROWS = 60;
const SUMMARY_ROWS = 80;

interface DiagnoseContext {
  system: string;
  blocks: string[];
  question: string;
  evidenceMap: string;
  settings: EffectiveSettings;
}

function cap(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function jsonBlock(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '{}';
  }
}

function likeTerm(query: string): string {
  return `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * The evidence packet.
 *
 * It is deliberately larger than the narrator's own prompt: a diagnosis needs the filtered
 * block AND the raw index, the settings that shaped the turn, and the transcript that the
 * memory was extracted from. It is still a bounded packet; the planner below can request
 * exact ids/ranges the packet only indexed.
 */
export async function buildDiagnoseContext(
  env: Env,
  chatId: string,
  question: string,
): Promise<DiagnoseContext> {
  const chat = await getChat(env, chatId);
  if (!chat) throw new Error('chat not found');

  const [character, persona, cast, setup, state, rows, settings, rules] = await Promise.all([
    chat.character_id ? getCharacter(env, chat.character_id) : Promise.resolve(null),
    chat.persona_id ? getPersona(env, chat.persona_id) : Promise.resolve(null),
    loadCast(env, chatId),
    loadSceneSetup(env, chatId),
    loadStateForViewer(env, chatId),
    loadPathTail(env, chatId, 160),
    settingsForChat(env, chatId),
    loadRules(env, chatId).catch(() => []),
  ]);

  const card = parseCard(character?.card_json);
  const cardName =
    asString(card?.nickname).trim() || asString(card?.name).trim() || cast[0]?.name || 'Assistant';
  const personaName = persona?.name ?? null;
  const calibration = await loadCalibration(env, settings.model);
  const memoryBlock = await buildMemoryBlock(
    env,
    chatId,
    question,
    calibration,
    settings.contextBudget,
    null,
    setup,
  );

  // Raw recall is the counterfactual: what the narrator would see if no rule suppressed it.
  // The rule layer's effectiveness is one of the things the diagnosis may need to explain.
  const rawHits = question.trim().length > 0
    ? await recall(env, chatId, question, 40)
    : [];
  const [counts, recentFacts, summaries, proseRows] = await Promise.all([
    env.DB.prepare(
      `SELECT
         SUM(CASE WHEN kind != 'event' AND status = 'active' AND deleted = 0 THEN 1 ELSE 0 END) AS active_facts,
         SUM(CASE WHEN kind = 'event' AND deleted = 0 THEN 1 ELSE 0 END) AS events,
         SUM(CASE WHEN status = 'superseded' AND deleted = 0 THEN 1 ELSE 0 END) AS superseded,
         SUM(CASE WHEN pinned = 1 AND deleted = 0 THEN 1 ELSE 0 END) AS pinned
       FROM facts WHERE chat_id = ?`,
    )
      .bind(chatId)
      .first<{
        active_facts: number;
        events: number;
        superseded: number;
        pinned: number;
      }>(),
    env.DB.prepare(
      `SELECT id, text, kind, status, pinned, at, learned_at_seq, superseded_at_seq, deleted
         FROM facts WHERE chat_id = ? AND deleted = 0
        ORDER BY learned_at_seq DESC, created_at DESC LIMIT ?`,
    )
      .bind(chatId, FACT_ROWS)
      .all<{
        id: string;
        text: string;
        kind: string;
        status: string;
        pinned: number;
        at: string | null;
        learned_at_seq: number;
        superseded_at_seq: number;
        deleted: number;
      }>(),
    env.DB.prepare(
      `SELECT id, tier, covers_from, covers_to, covers_date_from, covers_date_to,
              substr(content, 1, 160) AS preview, deleted
         FROM summaries WHERE chat_id = ? AND deleted = 0
        ORDER BY covers_to DESC LIMIT ?`,
    )
      .bind(chatId, SUMMARY_ROWS)
      .all<{
        id: string;
        tier: string;
        covers_from: number;
        covers_to: number;
        covers_date_from: string | null;
        covers_date_to: string | null;
        preview: string;
        deleted: number;
      }>(),
    env.DB.prepare(
      `SELECT seq, id, prose_status, prose_violations, prose_error
         FROM messages WHERE chat_id = ? AND role = 'assistant' AND prose_status IS NOT NULL
        ORDER BY seq DESC LIMIT 30`,
    )
      .bind(chatId)
      .all<{
        seq: number;
        id: string;
        prose_status: string;
        prose_violations: string | null;
        prose_error: string | null;
      }>(),
  ]);

  const blocks: string[] = [];
  const present: string[] = [];

  const characterText = card ? characterBlock(card) : '';
  if (characterText) {
    blocks.push(characterText);
    present.push('the character card');
  }
  const personaText = persona ? personaBlock(persona.name, persona.description) : '';
  if (personaText) {
    blocks.push(personaText);
    present.push("the reader's persona");
  }
  if (cast.length > 1) {
    blocks.push(`Cast in this scene: ${cast.map((member) => member.name).join(', ')}`);
    present.push('the cast');
  }

  const stateText = renderStateBlock(state, 600, estimateTokens, {
    bonds: setup.craft.bonds,
    threads: setup.craft.threads,
  });
  if (stateText) {
    blocks.push(`World state:\n${stateText}`);
    present.push('the world state');
  }

  const settingsBlock = {
    effective: {
      provider: settings.provider,
      model: settings.model,
      cheapProvider: settings.cheapProvider,
      cheapModel: settings.cheapModel,
      temperature: settings.knobs,
      contextBudget: settings.contextBudget,
      maxTokens: settings.maxTokens,
      cheapMaxTokens: settings.cheapMaxTokens,
      reasoning: !settings.disableReasoning,
      responseLengthRule: settings.responseLengthRule,
    },
    scene: {
      memoryMode: setup.memoryMode,
      proseGuard: setup.proseGuard,
      proseBans: setup.proseBans,
      proseSample: cap(setup.proseSample, 1500),
      craft: setup.craft,
    },
  };
  blocks.push(`Effective settings and scene craft:\n${jsonBlock(settingsBlock)}`);
  present.push('the effective settings');

  const rulesText = renderRulesBlock(rules);
  if (rulesText) {
    blocks.push(rulesText);
    present.push('the reader boundaries');
  }

  blocks.push(`The memory block the narrator receives for this question:\n${memoryBlock || '(empty)'}`);
  present.push("the narrator's memory block");

  // Raw recall is intentionally unfiltered: the diagnostic needs to see the memory the
  // rule layer removed, not only the block that survived. This is where a stale fact shows
  // up even when the narrator is correctly no longer being shown it.
  const rawLines = rawHits.map(
    (hit) => `- [${hit.kind} ${hit.refId}]${hit.at ? ` (${hit.at})` : ''} ${hit.text}`,
  );
  blocks.push(
    `Raw recall for the question, before rule suppression (${rawHits.length} hits):\n${
      rawLines.length ? rawLines.join('\n') : '(none)'
    }`,
  );
  present.push('the raw recall');

  const factLines = recentFacts.results.map(
    (row) =>
      `- [${row.kind} ${row.id}] status=${row.status} pinned=${row.pinned ? 'yes' : 'no'}${
        row.at ? ` at=${row.at}` : ''
      } learned_seq=${row.learned_at_seq}: ${row.text}`,
  );
  blocks.push(
    `Recent fact/event index (${recentFacts.results.length} of ${
      counts?.active_facts ?? 0
    } active facts; ${counts?.events ?? 0} events; ${counts?.superseded ?? 0} superseded; ${
      counts?.pinned ?? 0
    } pinned):\n${factLines.length ? factLines.join('\n') : '(none)'}`,
  );
  present.push('the fact index');

  const summaryLines = summaries.results.map(
    (row) =>
      `- [${row.tier} ${row.id}] seq ${row.covers_from}-${row.covers_to}${
        row.covers_date_from ? ` · ${row.covers_date_from}..${row.covers_date_to ?? row.covers_date_from}` : ''
      }: ${row.preview}`,
  );
  blocks.push(
    `Summary index (${summaries.results.length} rows; use summaryIds to read one in full):\n${
      summaryLines.length ? summaryLines.join('\n') : '(none)'
    }`,
  );
  present.push('the summary index');

  if (proseRows.results.length > 0) {
    blocks.push(
      `Prose guard status on recent assistant rows:\n${proseRows.results
        .map(
          (row) =>
            `- [message ${row.id}] seq=${row.seq} status=${row.prose_status}${
              row.prose_error ? ` error=${row.prose_error}` : ''
            }${row.prose_violations ? ` violations=${row.prose_violations}` : ''}`,
        )
        .join('\n')}`,
    );
    present.push('the prose guard status');
  }

  const transcript = transcriptWithSeq(rows, cardName, personaName);
  if (transcript) {
    blocks.push(transcript);
    present.push('the transcript with seq numbers');
  }

  if (settings.presetPreHistory.trim()) {
    blocks.push(`Preset pre-history instructions:\n${cap(settings.presetPreHistory, PRESET_CHARS)}`);
    present.push('the preset pre-history');
  }
  if (settings.presetPostHistory.trim()) {
    blocks.push(`Preset post-history instructions:\n${cap(settings.presetPostHistory, PRESET_CHARS)}`);
    present.push('the preset post-history');
  }

  const evidenceMap = [
    `Rules: ${rules.length ? rules.map((rule) => `${rule.text} [terms: ${rule.terms.join(', ')}]`).join(' | ') : '(none)'}`,
    `Counts: active facts ${counts?.active_facts ?? 0}, events ${counts?.events ?? 0}, superseded ${counts?.superseded ?? 0}, pinned ${counts?.pinned ?? 0}`,
    `Summaries indexed: ${summaries.results.length}`,
    `Question: ${question}`,
    '',
    'Top raw recall:',
    ...rawHits.slice(0, 16).map((hit) => `- ${hit.kind} ${hit.refId}: ${cap(hit.text, 180)}`),
    '',
    'Recent facts:',
    ...recentFacts.results.slice(0, 16).map((row) => `- ${row.id} ${row.kind} ${row.text}`),
    '',
    'Summary headers:',
    ...summaries.results
      .slice(0, 20)
      .map((row) => `- ${row.id} ${row.tier} ${row.covers_from}-${row.covers_to}`),
    '',
    'Last rows:',
    ...rows.slice(-20).map((row) => `- #${row.seq} ${row.role}: ${cap(row.content, 160)}`),
  ].join('\n');

  return {
    system: DIAGNOSE_SYSTEM,
    blocks,
    question,
    evidenceMap,
    settings,
  };
}

function transcriptWithSeq(
  rows: Array<{ seq: number; role: string; content: string; speaker: string | null }>,
  cardName: string,
  personaName: string | null,
): string {
  const lines = rows.map((row) => {
    const who =
      row.role === 'user'
        ? personaName ?? 'Reader'
        : row.role === 'system'
          ? 'System'
          : row.speaker ?? cardName;
    return `#${row.seq} ${who}: ${row.content}`;
  });
  if (lines.length === 0) return '';
  let start = 0;
  let text = lines.join('\n');
  while (start < lines.length - 1 && estimateTokens(text) > TRANSCRIPT_TOKENS) {
    start += 1;
    text = lines.slice(start).join('\n');
  }
  return `Transcript (oldest first; seq is stable):\n${text}`;
}

interface EvidencePlan {
  queries: string[];
  factIds: string[];
  summaryIds: string[];
  seqs: Array<[number, number]>;
}

async function planEvidence(
  env: Env,
  context: DiagnoseContext,
): Promise<EvidencePlan> {
  try {
    const reply = await complete(env, {
      settings: context.settings,
      system: PLAN_SYSTEM,
      user: context.evidenceMap,
      maxTokens: 900,
      json: true,
    });
    const record = asRecord(parseJsonReply<unknown>(reply.text));
    if (!record) return { queries: [], factIds: [], summaryIds: [], seqs: [] };
    const queries = asStringArray(record.queries)
      .map((query) => query.trim())
      .filter(Boolean)
      .slice(0, 3);
    const factIds = asStringArray(record.factIds).slice(0, 6);
    const summaryIds = asStringArray(record.summaryIds).slice(0, 6);
    const seqs: Array<[number, number]> = [];
    for (const entry of asArray(record.seqs).slice(0, 2)) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const from = Number(entry[0]);
      const to = Number(entry[1]);
      if (Number.isInteger(from) && Number.isInteger(to) && from <= to) {
        seqs.push([from, to]);
      }
    }
    return { queries, factIds, summaryIds, seqs };
  } catch {
    return { queries: [], factIds: [], summaryIds: [], seqs: [] };
  }
}

async function runEvidence(
  env: Env,
  chatId: string,
  plan: EvidencePlan,
): Promise<string> {
  const lines: string[] = [];

  for (const query of plan.queries) {
    if (!query.trim()) continue;
    const pattern = likeTerm(query);
    try {
      const [messages, facts, summaries] = await Promise.all([
        env.DB.prepare(
          `${VISIBLE_PATH_SEQ_CTE}
           SELECT m.seq, m.role, m.content
             FROM messages m JOIN path ON path.seq = m.seq
            WHERE m.chat_id = ?1 AND m.deleted = 0
              AND m.content LIKE ?2 ESCAPE '\\'
            ORDER BY m.seq DESC LIMIT 6`,
        )
          .bind(chatId, pattern)
          .all<{ seq: number; role: string; content: string }>(),
        env.DB.prepare(
          `SELECT id, kind, status, text FROM facts
            WHERE chat_id = ?1 AND deleted = 0
              AND lower(text) LIKE lower(?2) ESCAPE '\\'
            ORDER BY learned_at_seq DESC LIMIT 8`,
        )
          .bind(chatId, pattern)
          .all<{ id: string; kind: string; status: string; text: string }>(),
        env.DB.prepare(
          `SELECT id, tier, covers_from, covers_to, content FROM summaries
            WHERE chat_id = ?1 AND deleted = 0 AND content LIKE ?2 ESCAPE '\\'
            ORDER BY covers_to DESC LIMIT 4`,
        )
          .bind(chatId, pattern)
          .all<{ id: string; tier: string; covers_from: number; covers_to: number; content: string }>(),
      ]);

      if (messages.results.length) {
        lines.push(
          `Messages matching "${query}":\n${messages.results
            .map((row) => `- #${row.seq} ${row.role}: ${cap(row.content, 700)}`)
            .join('\n')}`,
        );
      }
      if (facts.results.length) {
        lines.push(
          `Facts matching "${query}":\n${facts.results
            .map((row) => `- [${row.kind} ${row.id}] status=${row.status}: ${cap(row.text, 500)}`)
            .join('\n')}`,
        );
      }
      if (summaries.results.length) {
        lines.push(
          `Summaries matching "${query}":\n${summaries.results
            .map(
              (row) =>
                `- [${row.tier} ${row.id}] ${row.covers_from}-${row.covers_to}: ${cap(row.content, 900)}`,
            )
            .join('\n')}`,
        );
      }
    } catch {
      // A failed search is a missing clue, not a failed diagnosis.
    }
  }

  if (plan.factIds.length) {
    const placeholders = plan.factIds.map(() => '?').join(', ');
    const { results } = await env.DB.prepare(
      `SELECT id, kind, status, pinned, at, learned_at_seq, text FROM facts
        WHERE chat_id = ? AND id IN (${placeholders}) AND deleted = 0`,
    )
      .bind(chatId, ...plan.factIds)
      .all<{
        id: string;
        kind: string;
        status: string;
        pinned: number;
        at: string | null;
        learned_at_seq: number;
        text: string;
      }>();
    if (results.length) {
      lines.push(
        `Requested facts:\n${results
          .map(
            (row) =>
              `- [${row.kind} ${row.id}] status=${row.status} pinned=${row.pinned ? 'yes' : 'no'}${
                row.at ? ` at=${row.at}` : ''
              } learned_seq=${row.learned_at_seq}: ${row.text}`,
          )
          .join('\n')}`,
      );
    }
  }

  if (plan.summaryIds.length) {
    const placeholders = plan.summaryIds.map(() => '?').join(', ');
    const { results } = await env.DB.prepare(
      `SELECT id, tier, covers_from, covers_to, covers_date_from, covers_date_to, content
         FROM summaries WHERE chat_id = ? AND id IN (${placeholders}) AND deleted = 0`,
    )
      .bind(chatId, ...plan.summaryIds)
      .all<{
        id: string;
        tier: string;
        covers_from: number;
        covers_to: number;
        covers_date_from: string | null;
        covers_date_to: string | null;
        content: string;
      }>();
    if (results.length) {
      lines.push(
        `Requested summaries:\n${results
          .map(
            (row) =>
              `- [${row.tier} ${row.id}] ${row.covers_from}-${row.covers_to}${
                row.covers_date_from ? ` (${row.covers_date_from}..${row.covers_date_to ?? ''})` : ''
              }:\n${row.content}`,
          )
          .join('\n\n')}`,
      );
    }
  }

  for (const [from, to] of plan.seqs) {
    const { results } = await env.DB.prepare(
      `${VISIBLE_PATH_SEQ_CTE}
       SELECT m.seq, m.role, m.content FROM messages m JOIN path ON path.seq = m.seq
        WHERE m.chat_id = ?1 AND m.seq BETWEEN ?2 AND ?3
        ORDER BY m.seq`,
    )
      .bind(chatId, from, to)
      .all<{ seq: number; role: string; content: string }>();
    if (results.length) {
      lines.push(
        `Requested rows ${from}-${to}:\n${results
          .map((row) => `- #${row.seq} ${row.role}: ${cap(row.content, 700)}`)
          .join('\n')}`,
      );
    }
  }

  return lines.join('\n\n');
}

/**
 * Run the diagnosis.
 *
 * One cheap planning call decides what else to read; one strong, streamed call writes the
 * diagnosis. The planner is allowed to be wrong — a failed or empty plan costs the extra
 * evidence, not the answer — and the final call always has the full packet.
 */
export async function chatDiagnose(
  env: Env,
  opts: DiagnoseOptions,
): Promise<DiagnoseTurn> {
  const lastUser = [...opts.messages].reverse().find((message) => message.role === 'user');
  const question = lastUser?.content.trim() ?? '';
  if (question.length === 0) throw new Error('a diagnostic question is required');

  opts.onPhase?.('planning');
  const context = await buildDiagnoseContext(env, opts.chatId, question);
  const plan = await planEvidence(env, context);

  let targeted = '';
  if (
    plan.queries.length > 0 ||
    plan.factIds.length > 0 ||
    plan.summaryIds.length > 0 ||
    plan.seqs.length > 0
  ) {
    opts.onPhase?.('reading');
    targeted = await runEvidence(env, opts.chatId, plan);
  }

  opts.onPhase?.('say');
  const wire: WireMessage[] = context.blocks.map((content) => ({ role: 'system' as const, content }));
  for (const message of opts.messages) {
    wire.push({ role: message.role, content: message.content });
  }
  if (targeted.length > 0) {
    const evidence = {
      role: 'system' as const,
      content: `Targeted evidence requested by the planner:\n${targeted}`,
    };
    // The final message must be the question. A system message after the user turn is
    // accepted by some providers and ignored by others; putting the evidence immediately
    // before the question is the one ordering both read correctly.
    if (wire.length > 0 && wire[wire.length - 1].role === 'user') {
      wire.splice(wire.length - 1, 0, evidence);
    } else {
      wire.push(evidence);
    }
  }
  if (wire.length === 0 || wire[wire.length - 1].role !== 'user') {
    wire.push({ role: 'user', content: question });
  }

  // Eight thousand is the answer budget, not the model's ceiling. The packet is the large
  // input; asking for the full configured output on top of it can exceed the model's context.
  // If the diagnosis genuinely runs out, `streamCheap` escalates toward the configured ceiling.
  const budget = context.settings.cheapMaxTokens > 0
    ? Math.min(context.settings.cheapMaxTokens, 8192)
    : 8192;

  let buffer = '';
  let emitted = '';
  const { text } = await streamCheap(
    env,
    {
      system: context.system,
      messages: wire,
      maxTokens: budget,
      json: true,
      settings: context.settings,
      model: opts.model,
      provider: opts.provider,
      reasoningEffort: opts.reasoning,
      onReasoning: opts.onReasoning,
    },
    (fragment) => {
      buffer += fragment;
      const prefix = partialField(buffer, 'say');
      if (prefix !== null && prefix.length > emitted.length) {
        emitted = prefix;
        opts.onDelta?.(prefix);
      }
    },
  );

  return parseDiagnoseTurn(text);
}

/**
 * Parse the diagnosis envelope. A reply with no recoverable envelope is still a diagnosis:
 * the words are what the reader asked for and they have already been streamed.
 */
export function parseDiagnoseTurn(text: string): DiagnoseTurn {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error('the diagnosis came back empty');

  const parsed = parseReply(trimmed);
  if (!parsed.ok) {
    const say = (partialField(trimmed, 'say') ?? trimmed).trim();
    if (say.length === 0) throw new Error('the diagnosis came back empty');
    return { say, findings: [], fixes: [] };
  }

  if (typeof parsed.value === 'string') {
    const say = parsed.value.trim();
    if (say.length === 0) throw new Error('the diagnosis came back empty');
    return { say, findings: [], fixes: [] };
  }

  const record = asRecord(parsed.value);
  if (!record) {
    return { say: trimmed, findings: [], fixes: [] };
  }

  const say = asString(record.say).trim() || trimmed;
  const findings: DiagnoseFinding[] = [];
  for (const entry of asArray(record.findings).slice(0, 12)) {
    const item = asRecord(entry);
    const claim = asString(item?.claim).trim();
    if (claim.length === 0) continue;
    const confidence = asString(item?.confidence);
    findings.push({
      claim,
      evidence: asString(item?.evidence).trim(),
      confidence:
        confidence === 'high' || confidence === 'medium' || confidence === 'low'
          ? confidence
          : undefined,
    });
  }

  const fixes: DiagnoseFix[] = [];
  const seen = new Set<string>();
  for (const entry of asArray(record.fixes).slice(0, 8)) {
    const fix = parseDiagnoseFix(entry);
    if (!fix) continue;
    const key = `${fix.kind}:${'id' in fix ? fix.id : fix.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    fixes.push(fix);
  }

  return { say, findings, fixes };
}

/** The shared validator for a proposed fix. The apply endpoint reuses it. */
export function parseDiagnoseFix(value: unknown): DiagnoseFix | null {
  const record = asRecord(value);
  if (!record) return null;
  const kind = asString(record.kind).trim();
  const label = asString(record.label).trim() || kind;
  const detail = asString(record.detail).trim() || undefined;
  const text = asString(record.text).trim();
  const id = asString(record.id).trim();
  const terms = asStringArray(record.terms).map((term) => term.trim()).filter(Boolean);

  switch (kind) {
    case 'fact.add':
      return text.length > 0
        ? { kind: 'fact.add', text, pinned: record.pinned === true, label, detail }
        : null;
    case 'fact.delete':
      return id.length > 0 ? { kind: 'fact.delete', id, label, detail } : null;
    case 'fact.supersede':
      return id.length > 0 ? { kind: 'fact.supersede', id, label, detail } : null;
    case 'fact.pin':
      return id.length > 0 && typeof record.pinned === 'boolean'
        ? { kind: 'fact.pin', id, pinned: record.pinned, label, detail }
        : null;
    case 'rule.add':
      return text.length > 0
        ? { kind: 'rule.add', text, terms, label, detail }
        : null;
    case 'rule.delete':
      return id.length > 0 ? { kind: 'rule.delete', id, label, detail } : null;
    case 'summary.delete':
      return id.length > 0 ? { kind: 'summary.delete', id, label, detail } : null;
    case 'summary.edit': {
      const content = asString(record.content).trim();
      return id.length > 0 && content.length > 0
        ? { kind: 'summary.edit', id, content, label, detail }
        : null;
    }
    case 'proseBan.add': {
      const phrase = asString(record.phrase).trim();
      return phrase.length >= 3 && phrase.length <= 80
        ? { kind: 'proseBan.add', phrase, label, detail }
        : null;
    }
    case 'scene.patch': {
      const field = asString(record.field).trim();
      if (!SCENE_PATCH_FIELDS.includes(field as (typeof SCENE_PATCH_FIELDS)[number])) return null;
      if (field === 'responseLength') {
        const raw = record.value;
        if (
          typeof raw === 'number' &&
          Number.isInteger(raw) &&
          raw >= RESPONSE_LENGTH_MIN &&
          raw <= RESPONSE_LENGTH_MAX
        ) {
          return { kind: 'scene.patch', field, value: raw, label, detail };
        }
        const named = asString(raw).trim();
        if (named === 'off' || named === 'noLimit') {
          return { kind: 'scene.patch', field, value: named, label, detail };
        }
        return null;
      }
      const value = asString(record.value).trim();
      const allowed = SCENE_PATCH_VALUES[field as Exclude<ScenePatchField, 'responseLength'>];
      if (!allowed.has(value)) return null;
      return {
        kind: 'scene.patch',
        field: field as (typeof SCENE_PATCH_FIELDS)[number],
        value,
        label,
        detail,
      };
    }
    default:
      return null;
  }
}


