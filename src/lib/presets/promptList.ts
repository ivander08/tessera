import { asRecord } from '../json';
import { evaluatePresetMacros } from '../prompt/presetMacros';

/**
 * A SillyTavern / Freaky Frankenstein prompt list, carried inside a preset's config.
 *
 * Freaky Frankenstein 5.x ("Internal States") and 6.0 ("Micro FrankenWIRE") are not a
 * single system prompt: they are 47–65 prompt entries, half of them independently
 * toggleable, with markers that name where the character card and chat history go and
 * with a second set of entries injected into the chat itself at a depth.
 *
 * The text of those entries is the preset, and nothing here rewrites it: this module
 * only reads the list, decides which entries are on, resolves FF's own macros and trims
 * FF's own readme comments the way SillyTavern does, and describes where each entry
 * lands. Shapes follow SillyTavern's Prompt Manager (`prompts[]`, `prompt_order[].order`
 * for character_id 100001, `extensions.regex_scripts`), with every field optional and
 * bounded so a hand-edited or hostile file cannot make the preset unloadable or unbounded.
 */

export type PromptRole = 'system' | 'user' | 'assistant';

export interface PresetPrompt {
  identifier: string;
  name: string;
  role: PromptRole;
  /** The prompt text, stored verbatim. `{{// ...}}` readmes and macros included. */
  content: string;
  /** ST's `system_prompt` flag: the main prompt of the stack. */
  systemPrompt?: boolean;
  /**
   * ST's `injection_position`: 0 (default) = relative, emitted where it sits in the
   * list; 1 = absolute, spliced into the chat at `injectionDepth`.
   */
  injectionPosition?: 0 | 1;
  /** ST's `injection_depth`: messages back from the newest. 0 = after the last message. */
  injectionDepth?: number;
  /** ST's `injection_order`: order group for same-depth injections. Default 100. */
  injectionOrder?: number;
  /** A marker naming a slot Tessera fills (charDescription, chatHistory, ...). */
  marker?: boolean;
  /** Only consulted when the preset carries no usable prompt order. */
  enabled?: boolean;
}

export interface PresetPromptOrderEntry {
  identifier: string;
  enabled: boolean;
}

export interface PresetRegexScript {
  id?: string;
  scriptName: string;
  findRegex: string;
  replaceString: string;
  trimStrings?: string[];
  placement?: number[];
  disabled?: boolean;
  markdownOnly?: boolean;
  promptOnly?: boolean;
  runOnEdit?: boolean;
  minDepth?: number | null;
  maxDepth?: number | null;
}

/** The prompt markers Tessera knows how to fill. */
export const MARKER_IDS = [
  'worldInfoBefore',
  'personaDescription',
  'charDescription',
  'charPersonality',
  'scenario',
  'worldInfoAfter',
  'dialogueExamples',
  'chatHistory',
] as const;

export type MarkerId = (typeof MARKER_IDS)[number];

/** ST's Prompt Manager defaults. */
export const DEFAULT_INJECTION_DEPTH = 4;
export const DEFAULT_INJECTION_ORDER = 100;

/** Hard caps. A real FF preset is 65 prompts / 26 regex scripts, well inside these. */
export const MAX_PRESET_PROMPTS = 256;
export const MAX_PROMPT_CONTENT = 200_000;
export const MAX_PROMPT_TOTAL = 1_500_000;
export const MAX_PRESET_REGEX = 256;
export const MAX_REGEX_TEXT = 200_000;
export const MAX_PRESET_BANS = 128;
export const MAX_BAN_LENGTH = 200;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clippedString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function parseRole(value: unknown): PromptRole {
  return value === 'user' || value === 'assistant' ? value : 'system';
}

export function isMarkerId(identifier: string): identifier is MarkerId {
  return (MARKER_IDS as readonly string[]).includes(identifier);
}

/**
 * Reads a prompt list.
 *
 * Content is kept verbatim — never trimmed or normalised — because a preset author's
 * spacing and readme comments are part of the file and are processed (or removed) later
 * by the macro pass, not here.
 */
export function parsePresetPrompts(raw: unknown): PresetPrompt[] {
  if (!Array.isArray(raw)) return [];
  const out: PresetPrompt[] = [];
  const seen = new Set<string>();
  let total = 0;

  for (let index = 0; index < raw.length && out.length < MAX_PRESET_PROMPTS; index += 1) {
    const record = asRecord(raw[index]);
    if (!record) continue;

    const identifier =
      typeof record.identifier === 'string' && record.identifier.trim().length > 0
        ? record.identifier.trim()
        : `prompt-${index}`;
    if (seen.has(identifier)) continue;
    seen.add(identifier);

    const content = clippedString(record.content, MAX_PROMPT_CONTENT);
    total += content.length;
    if (total > MAX_PROMPT_TOTAL) break;

    const marker =
      record.marker === true || (content.length === 0 && isMarkerId(identifier));
    // Read both the raw SillyTavern shape (snake_case, what an import receives) and the
    // stored shape (camelCase, what `parsePresetConfig` writes back) so parsing is
    // idempotent and a round trip through the database preserves every field.
    const positionRaw = record.injection_position ?? record.injectionPosition;
    const injectionPosition: 0 | 1 = positionRaw === 1 ? 1 : 0;

    out.push({
      identifier,
      name:
        typeof record.name === 'string' && record.name.length > 0
          ? record.name
          : identifier,
      role: parseRole(record.role),
      content,
      systemPrompt: record.system_prompt === true || record.systemPrompt === true,
      injectionPosition,
      injectionDepth: clampInt(
        record.injection_depth ?? record.injectionDepth,
        0,
        1000,
        DEFAULT_INJECTION_DEPTH,
      ),
      injectionOrder: clampInt(
        record.injection_order ?? record.injectionOrder,
        0,
        10_000,
        DEFAULT_INJECTION_ORDER,
      ),
      marker,
      ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
    });
  }

  return out;
}

/**
 * Reads the prompt order.
 *
 * ST stores one order per character id. Chat Completion's Prompt Manager uses
 * `character_id: 100001` for the global order (100000 appears in solo exports), so
 * 100001 wins, then 100000, then the first usable list. A flat `[{identifier, enabled}]`
 * array is accepted too, because that is the shape this app stores.
 */
export function parsePromptOrder(raw: unknown): PresetPromptOrderEntry[] {
  let rows: unknown = raw;

  if (Array.isArray(raw) && raw.length > 0) {
    const first = asRecord(raw[0]);
    if (first && Array.isArray(first.order)) {
      const lists = raw
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null);
      const chosen =
        lists.find((entry) => String(entry.character_id) === '100001') ??
        lists.find((entry) => String(entry.character_id) === '100000') ??
        lists.find((entry) => Array.isArray(entry.order));
      rows = chosen?.order ?? [];
    }
  }

  if (!Array.isArray(rows)) return [];
  const out: PresetPromptOrderEntry[] = [];
  const seen = new Set<string>();
  for (const entry of rows) {
    if (out.length >= MAX_PRESET_PROMPTS) break;
    const record = asRecord(entry);
    if (!record || typeof record.identifier !== 'string' || record.identifier.length === 0) {
      continue;
    }
    if (seen.has(record.identifier)) continue;
    seen.add(record.identifier);
    out.push({ identifier: record.identifier, enabled: record.enabled === true });
  }
  return out;
}

/** Reads the regex scripts, from an array or an `{ regex_scripts }` wrapper. */
export function parseRegexScripts(raw: unknown): PresetRegexScript[] {
  const wrapper = asRecord(raw);
  const list = Array.isArray(raw)
    ? raw
    : wrapper && Array.isArray(wrapper.regex_scripts)
      ? wrapper.regex_scripts
      : [];

  const out: PresetRegexScript[] = [];
  for (const entry of list) {
    if (out.length >= MAX_PRESET_REGEX) break;
    const record = asRecord(entry);
    if (!record) continue;
    const findRegex = clippedString(record.findRegex, MAX_REGEX_TEXT);
    if (findRegex.length === 0) continue;
    const trimStrings = Array.isArray(record.trimStrings)
      ? record.trimStrings
          .filter((item): item is string => typeof item === 'string' && item.length > 0)
          .slice(0, 64)
          .map((item) => item.slice(0, 10_000))
      : [];
    const placement = Array.isArray(record.placement)
      ? record.placement
          .filter(
            (item): item is number =>
              typeof item === 'number' && Number.isFinite(item) && item >= 0,
          )
          .slice(0, 16)
      : undefined;
    out.push({
      ...(typeof record.id === 'string' ? { id: record.id } : {}),
      scriptName:
        typeof record.scriptName === 'string' && record.scriptName.length > 0
          ? record.scriptName
          : 'Unnamed regex',
      findRegex,
      replaceString: clippedString(record.replaceString, MAX_REGEX_TEXT),
      ...(trimStrings.length > 0 ? { trimStrings } : {}),
      ...(placement && placement.length > 0 ? { placement } : {}),
      disabled: record.disabled === true,
      markdownOnly: record.markdownOnly === true,
      promptOnly: record.promptOnly === true,
      runOnEdit: record.runOnEdit === true,
      minDepth:
        typeof record.minDepth === 'number' && Number.isFinite(record.minDepth)
          ? Math.max(0, Math.round(record.minDepth))
          : null,
      maxDepth:
        typeof record.maxDepth === 'number' && Number.isFinite(record.maxDepth)
          ? Math.max(0, Math.round(record.maxDepth))
          : null,
    });
  }
  return out;
}

/** Reads the preset's prose bans: short literal phrases the guard should flag too. */
export function parseProseBans(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_PRESET_BANS) break;
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, MAX_BAN_LENGTH);
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export interface ResolvedPromptRow {
  prompt: PresetPrompt;
  enabled: boolean;
}

/**
 * Which prompts are on, in list order.
 *
 * The prompt order is the authority: ST's Prompt Manager only emits prompts named in
 * `prompt_order` (`getPromptCollection`), and a preset file's per-prompt `enabled` flag is
 * stale metadata that disagrees with the order. Entries the order does not name are still
 * returned so the editor can show them, but they are OFF by default — FF 5.4 ships a
 * second, identically-named NPC Voice prompt outside its order that must not be sent
 * alongside the one inside it.
 */
export function resolveOrder(
  prompts: PresetPrompt[],
  order: PresetPromptOrderEntry[],
): ResolvedPromptRow[] {
  const byIdentifier = new Map(prompts.map((prompt) => [prompt.identifier, prompt]));

  if (order.length > 0) {
    const out: ResolvedPromptRow[] = [];
    const seen = new Set<string>();
    for (const row of order) {
      const prompt = byIdentifier.get(row.identifier);
      if (!prompt) continue;
      seen.add(row.identifier);
      out.push({ prompt, enabled: row.enabled });
    }
    for (const prompt of prompts) {
      if (seen.has(prompt.identifier)) continue;
      out.push({ prompt, enabled: false });
    }
    return out;
  }

  return prompts.map((prompt) => ({ prompt, enabled: prompt.enabled === true }));
}

/**
 * The complete order for a list: every prompt named explicitly, missing ones disabled.
 * Used on import so toggling any row in the UI is recorded rather than re-derived.
 */
export function completeOrder(
  prompts: PresetPrompt[],
  order: PresetPromptOrderEntry[],
): PresetPromptOrderEntry[] {
  return resolveOrder(prompts, order).map((row) => ({
    identifier: row.prompt.identifier,
    enabled: row.enabled,
  }));
}

/** The label an editor row uses. */
export function promptLabel(prompt: PresetPrompt): string {
  return prompt.name || prompt.identifier;
}

/** Where an enabled prompt lands in the assembled request. */
export type PromptPlacement = 'marker' | 'injected' | 'head' | 'afterHistory';

/** One enabled prompt entry, without its text. */
export interface PromptListEntrySummary {
  identifier: string;
  name: string;
  role: PromptRole;
  injectionPosition: 0 | 1;
  injectionDepth: number;
  placement: PromptPlacement;
}

/**
 * The active prompt list in condensed form, for UI that has to say which preset owns the
 * prompt. Text is omitted: a full Freaky Frankenstein list is over a hundred kilobytes.
 */
export interface PromptListSummary {
  presetId: string;
  presetName: string;
  /** Every entry the preset carries, enabled or not. */
  promptCount: number;
  /** Enabled entries, in list order. */
  entries: PromptListEntrySummary[];
}

/**
 * Summarises the enabled entries of a prompt list.
 *
 * Placement mirrors `resolvePromptList`: a marker is a slot the app fills, an absolute
 * injection (`injectionPosition: 1`) is spliced into the chat at its depth, and relative
 * entries before the `chatHistory` marker sit in the head while those after it sit after
 * the history.
 */
export function summarizePromptList(
  prompts: PresetPrompt[],
  order: PresetPromptOrderEntry[],
): PromptListEntrySummary[] {
  const entries: PromptListEntrySummary[] = [];
  let sawChatHistory = false;

  for (const row of resolveOrder(prompts, order)) {
    if (!row.enabled) continue;
    const prompt = row.prompt;
    const marker =
      prompt.marker === true || (prompt.content.length === 0 && isMarkerId(prompt.identifier));
    const injectionPosition: 0 | 1 = prompt.injectionPosition === 1 ? 1 : 0;
    const injectionDepth = prompt.injectionDepth ?? DEFAULT_INJECTION_DEPTH;

    let placement: PromptPlacement;
    if (marker) placement = 'marker';
    else if (injectionPosition === 1) placement = 'injected';
    else if (sawChatHistory) placement = 'afterHistory';
    else placement = 'head';

    entries.push({
      identifier: prompt.identifier,
      name: prompt.name || prompt.identifier,
      role: prompt.role,
      injectionPosition,
      injectionDepth,
      placement,
    });
    if (marker && prompt.identifier === 'chatHistory') sawChatHistory = true;
  }

  return entries;
}

/** The card/persona/lorebook blocks FF's marker prompts name. */
export interface PresetMarkerBlocks {
  worldInfoBefore?: string;
  personaDescription?: string;
  charDescription?: string;
  charPersonality?: string;
  scenario?: string;
  worldInfoAfter?: string;
  dialogueExamples?: string;
}

export interface ResolvedPromptList {
  /** Messages emitted before the chat history, in ST list order. */
  head: Array<{ role: PromptRole; content: string }>;
  /** Absolute injections, grouped by depth and ordered like ST (`injection_order` desc, roles system→user→assistant). */
  injected: Array<{ depth: number; role: PromptRole; content: string }>;
  /** Relative prompts that sit after the `chatHistory` marker. */
  afterHistory: Array<{ role: PromptRole; content: string }>;
  /** Human-readable notes about entries that could not be placed. */
  warnings: string[];
}

const ROLE_ORDER: PromptRole[] = ['system', 'user', 'assistant'];

/**
 * Resolves an FF/SillyTavern prompt list into messages.
 *
 * Ordering rules (verified against SillyTavern's `PromptManager.js` and `openai.js`
 * `populationInjectionPrompts`, lines 814–880):
 *  - `injection_position: 0` (RELATIVE) is emitted where it sits in the list; if it is
 *    after the `chatHistory` marker it becomes an after-history message.
 *  - `injection_position: 1` (ABSOLUTE) is grouped by `injection_depth` ascending, then
 *    `injection_order` descending, then role in the order system, user, assistant.
 *    Prompts in the same group are joined with `"\n"` and trimmed.
 *  - Depth 0 means after the newest message; depth 1 before it; etc. The caller places
 *    the grouped messages into the chat accordingly.
 *
 * FF prompts are macro-evaluated in list order with one shared variable map, mirroring
 * SillyTavern's substitution pass over the assembled prompt. `{{roll}}` and `{{random}}`
 * are only evaluated in entries that land in the volatile tail (absolute injections and
 * relative after-history prompts); in the cached head they stay literal so the prefix
 * cannot change per turn.
 */
export function resolvePromptList(options: {
  prompts: PresetPrompt[];
  order: PresetPromptOrderEntry[];
  markers: PresetMarkerBlocks;
  context: { char: string; user: string | null; persona?: string | null };
  random?: () => number;
}): ResolvedPromptList {
  const variables = new Map<string, string>();
  const head: Array<{ role: PromptRole; content: string }> = [];
  const injectedRaw: Array<{
    depth: number;
    order: number;
    role: PromptRole;
    content: string;
  }> = [];
  const afterHistory: Array<{ role: PromptRole; content: string }> = [];
  const warnings: string[] = [];
  let sawChatHistory = false;

  for (const row of resolveOrder(options.prompts, options.order)) {
    if (!row.enabled) continue;
    const prompt = row.prompt;

    if (prompt.marker === true || (isMarkerId(prompt.identifier) && prompt.content.length === 0)) {
      if (prompt.identifier === 'chatHistory') {
        sawChatHistory = true;
        continue;
      }
      if (!isMarkerId(prompt.identifier)) {
        warnings.push(`unknown marker prompt "${prompt.identifier}" ignored`);
        continue;
      }
      const content = options.markers[prompt.identifier as keyof PresetMarkerBlocks] ?? '';
      const trimmed = content.trim();
      if (trimmed.length === 0) continue;
      (sawChatHistory ? afterHistory : head).push({ role: 'system', content: trimmed });
      continue;
    }

    const isAbsolute = prompt.injectionPosition === 1;
    const allowRandom = isAbsolute || sawChatHistory;
    const content = evaluatePresetMacros(prompt.content, {
      char: options.context.char,
      user: options.context.user,
      persona: options.context.persona,
      variables,
      allowRandom,
      random: options.random,
    }).trim();
    if (content.length === 0) continue;

    if (isAbsolute) {
      injectedRaw.push({
        depth: prompt.injectionDepth ?? DEFAULT_INJECTION_DEPTH,
        order: prompt.injectionOrder ?? DEFAULT_INJECTION_ORDER,
        role: prompt.role,
        content,
      });
    } else {
      (sawChatHistory ? afterHistory : head).push({ role: prompt.role, content });
    }
  }

  // Group absolute injections exactly as ST's `populationInjectionPrompts` does.
  const byDepth = new Map<
    number,
    Map<number, Map<PromptRole, string[]>>
  >();
  for (const entry of injectedRaw) {
    const orders = byDepth.get(entry.depth) ?? new Map<number, Map<PromptRole, string[]>>();
    byDepth.set(entry.depth, orders);
    const roles = orders.get(entry.order) ?? new Map<PromptRole, string[]>();
    orders.set(entry.order, roles);
    const parts = roles.get(entry.role) ?? [];
    parts.push(entry.content);
    roles.set(entry.role, parts);
  }

  const injected: ResolvedPromptList['injected'] = [];
  for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
    const orders = byDepth.get(depth)!;
    for (const order of [...orders.keys()].sort((a, b) => b - a)) {
      const roles = orders.get(order)!;
      for (const role of ROLE_ORDER) {
        const parts = roles.get(role);
        if (!parts) continue;
        const content = parts
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
          .join('\n')
          .trim();
        if (content.length > 0) injected.push({ depth, role, content });
      }
    }
  }

  return { head, injected, afterHistory, warnings };
}
