import { asRecord } from '../json';
import { DEFAULT_PRESET_CONFIG } from './presetConfig';
import type { PresetConfig } from './presetConfig';
import {
  completeOrder,
  parsePromptOrder,
  parsePresetPrompts,
  parseRegexScripts,
} from './promptList';
import type {
  PresetPrompt,
  PresetPromptOrderEntry,
  PresetRegexScript,
} from './promptList';

/**
 * Importing a SillyTavern / Freaky Frankenstein preset and shaping it for GLM-5.3 Flash.
 *
 * Nothing here edits a prompt's text. The import stores each entry verbatim; the GLM
 * profile only flips `enabled` flags and sets sampler/model fields, following the FF
 * author's own instructions for non-Gemini models (the 5.6 post and the main-prompt
 * readme: turn off the Gemini jailbreak blocks, turn on Icebreaker and Post-History).
 */

export type PresetFamily = 'ff5' | 'ff6' | 'st';

export interface ImportedPreset {
  name: string;
  family: PresetFamily;
  prompts: PresetPrompt[];
  promptOrder: PresetPromptOrderEntry[];
  regexScripts: PresetRegexScript[];
  warnings: string[];
}

export const GLM_FLASH_PROFILE_ID = 'glm-5.3-flash';
export const GLM_FLASH_PROVIDER = 'opencode-go';
export const GLM_FLASH_MODEL = 'glm-5.3-flash';
export const GLM_FLASH_KNOBS: Record<string, number> = {
  temperature: 0.9,
  top_p: 0.95,
};
export const GLM_FLASH_MAX_TOKENS = 16384;
export const GLM_FLASH_CONTEXT_SIZE = 131072;

/** Defaults for any imported prompt-list preset (no profile applied). */
export const IMPORTED_MAX_TOKENS = 16384;
export const IMPORTED_CONTEXT_SIZE = 65536;

/**
 * Banned vocabulary from FF 5.6's `🚫Banned Word List📝` (37 terms) and FF 6.0's (33
 * terms). Fed to the prose guard as `PresetConfig.proseBans` when a prompt-list preset is
 * active, so the guard's second layer hunts the same stock beats FF's prompt bans.
 */
export const FF_BANNED_WORDS_56: string[] = [
  'fresh meat',
  'spine',
  'breath hitching',
  'breath catching',
  'husky',
  'catching in throat',
  'pupils blown wide',
  'predatory',
  'ozone',
  'meat',
  'asset',
  'shivers down spine',
  'pupils dilated',
  'nails biting',
  'velvet',
  'vise',
  'vice',
  'structural integrity',
  'deep curve',
  'furnace',
  'throaty',
  'calloused',
  'guttural',
  'slick',
  'unadulterated',
  'jaw clenched',
  'jaw working',
  'barely above a whisper',
  'musk',
  'breast',
  'a beat',
  'nobody has',
  'nobody just',
  'ruin you',
  "don't you dare",
  'root',
  'girl-cum',
];

export const FF_BANNED_WORDS_60: string[] = [
  'fresh meat',
  'spine',
  'breath hitching',
  'breath catching',
  'husky',
  'catching in throat',
  'pupils blown wide',
  'predatory',
  'ozone',
  'meat',
  'asset',
  'shivers down spine',
  'pupils dilated',
  'nails biting',
  'velvet',
  'vise',
  'vice',
  'structural integrity',
  'deep curve',
  'furnace',
  'throaty',
  'calloused',
  'guttural',
  'slick',
  'unadulterated',
  'jaw clenched',
  'jaw working',
  'barely above a whisper',
  'musk',
  'breast',
  'a beat',
  'mouth opens closes and opens again',
  'say it again',
];

/** Prompt identifiers whose content is Gemini-only and must not run on GLM. */
const GEMINI_ONLY_IDS: readonly string[] = [
  'aee2614f-09c9-497a-8ac6-0b10a23c6eeb', // 5.x Gemini Money Shot
  'e4f55121-0b72-4055-a15a-2f19288abe44', // 6.0 Gemini Money Shot
  '47c0e521-ec25-46fe-9d3a-ac837c4e2fe6', // 5.x Realism Gemini NSFW
  '7cc8b8f0-7d38-4906-9981-287f46292a10', // 5.x Freaky Gemini NSFW
  '985eb160-bb4d-420a-b2be-cea8708ef5a7', // 6.0 Realism Gemini NSFW
  '2a11e537-a097-4bb4-8116-843701b51751', // 6.0 Freaky Gemini NSFW
  '1eefef3f-cd33-4e7b-9300-34be5d8a3bd8', // 5.x Gemini Policy Chad Prompt
  '56555a23-14ce-4312-9a13-40ae1275ac92', // 6.0 Gemini Chad Prompt
  'dd7f8686-098c-465b-acc5-5f10bc2c2d70', // Gemini Safety Policy
];

const FREAKY_MODE_ID = '019f62e8-892f-700d-b070-4add983aeae1';
const REALISM_MODE_ID = '019f62e8-892f-700c-9795-53ecb3381d7d';
const ICEBREAKER_ID = '019f62e8-892f-701d-8f83-6d62af427132';
const POST_HISTORY_ID = 'jailbreak';
const BOLT_COT_ID = '634ecfec-1862-4ce0-821e-e31057acadfa';
const MAX_COT_ID = '019f62e8-892f-7032-b004-1869f8bc0782';
const MICRO_COT_ID = 'b5db9430-857a-408c-817c-32e975a71430';
const WORLD_SIM_ID = '019f62e8-892f-7024-a40f-b906fceb58d2';
const CHEKHOV_ID = '019f62e8-892f-7025-be65-8859e7730ee0';
const FF6_FAST_COT_ID = 'c72cc389-5ed2-4b34-aace-91fb8330c9de';
const FF6_SLOW_COT_ID = '6d3d4517-a23c-4326-b519-274651ef7959';

/** The Internal States master prompt, present in every FF 5 Internal States build. */
const INTERNAL_STATES_MASTER_ID = '019f62e8-892f-7027-93ef-159f3d55c410';

function mainPromptText(prompts: PresetPrompt[]): string {
  return prompts.find((prompt) => prompt.identifier === 'main')?.content ?? '';
}

/** Which FF family a prompt list belongs to. */
export function detectFamily(prompts: PresetPrompt[]): PresetFamily {
  const ids = new Set(prompts.map((prompt) => prompt.identifier));
  const main = mainPromptText(prompts);
  if (ids.has(FF6_FAST_COT_ID) || ids.has(FF6_SLOW_COT_ID) || /FF6|FrankenWIRE/i.test(main)) {
    return 'ff6';
  }
  if (ids.has(INTERNAL_STATES_MASTER_ID) || /Freaky Frankenstein\s+5/i.test(main)) {
    return 'ff5';
  }
  return 'st';
}

function detectName(prompts: PresetPrompt[], family: PresetFamily): string {
  const main = mainPromptText(prompts);
  const match = /Freaky Frankenstein\s+(\d+(?:\.\d+)?)/i.exec(main);
  if (match) return `Freaky Frankenstein ${match[1]}`;
  if (family === 'ff6') return 'Freaky Frankenstein 6';
  if (family === 'ff5') return 'Freaky Frankenstein 5';
  return 'Imported preset';
}

/**
 * Reads an FF / SillyTavern chat-completion preset.
 *
 * Throws a reader-facing Error when the document is not a prompt-list preset at all.
 * Warnings are returned rather than thrown for things that still import (e.g. no regex
 * suite) so the UI can say what is missing.
 */
export function importFreakyPreset(raw: unknown): ImportedPreset {
  const record = asRecord(raw);
  if (!record) throw new Error('preset file must be a JSON object');

  const prompts = parsePresetPrompts(record.prompts);
  if (prompts.length === 0) {
    throw new Error('not a SillyTavern chat-completion preset: no prompts list found');
  }

  const rawOrder = parsePromptOrder(record.prompt_order);
  const extensions = asRecord(record.extensions);
  const regexScripts = parseRegexScripts(
    extensions?.regex_scripts ?? record.regex_scripts ?? record.regexScripts,
  );
  const promptOrder = completeOrder(prompts, rawOrder);
  const family = detectFamily(prompts);
  const name =
    typeof record.name === 'string' && record.name.trim().length > 0
      ? record.name.trim()
      : detectName(prompts, family);

  const warnings: string[] = [];
  if (regexScripts.length === 0) {
    warnings.push(
      'the file carries no regex scripts; FF needs its regex suite for Internal States display and context trimming',
    );
  }
  if (rawOrder.length === 0) {
    warnings.push('the file carries no prompt_order; per-prompt enabled flags were used');
  }
  if (prompts.some((prompt) => prompt.marker === true && !prompt.identifier)) {
    warnings.push('a marker prompt has no identifier');
  }

  return { name, family, prompts, promptOrder, regexScripts, warnings };
}

/** The config a preset starts with right after import, before any profile is applied. */
export function defaultImportedConfig(imported: ImportedPreset): PresetConfig {
  return {
    ...DEFAULT_PRESET_CONFIG,
    prompts: imported.prompts,
    promptOrder: imported.promptOrder,
    regexScripts: imported.regexScripts,
    maxTokens: IMPORTED_MAX_TOKENS,
    contextSize: IMPORTED_CONTEXT_SIZE,
    stopStrings: [],
    proseBans: [],
  };
}

/**
 * The "Total Output Length" toggle, by the identifier every FF family ships it under
 * (5.4, 5.6, 5.8, 6.0 and 6 Micro+ all reuse it). The name is the fallback for a file
 * whose author re-exported the stack fresh.
 */
export const OUTPUT_LENGTH_PROMPT_ID = '019f62e8-892f-7012-98b4-8de29f11aa1d';

/** The reply-length target FF's Total Output Length prompt states. */
export interface OutputLengthRange {
  minParagraphs: number;
  maxParagraphs: number;
  minWords: number;
  maxWords: number;
}

/**
 * The two number-range shapes FF prints, in one pattern: 5.x writes
 * "4 to 8 paragraphs, 400 to 600 words", 6.x writes "approx 4-8 paragraphs 400-600 words".
 */
const OUTPUT_LENGTH_RE =
  /(\d+)(\s*(?:to|-)\s*)(\d+)(\s+paragraphs[,\s]+)(\d+)(\s*(?:to|-)\s*)(\d+)(\s+words)/i;

export function findOutputLengthPrompt(
  prompts: PresetPrompt[],
): PresetPrompt | undefined {
  return (
    prompts.find((prompt) => prompt.identifier === OUTPUT_LENGTH_PROMPT_ID) ??
    prompts.find((prompt) => prompt.name.includes('Total Output Length'))
  );
}

/** The range a Total Output Length prompt currently states, or null when it states none. */
export function parseOutputLength(content: string): OutputLengthRange | null {
  const match = OUTPUT_LENGTH_RE.exec(content);
  if (!match) return null;
  return {
    minParagraphs: Number(match[1]),
    maxParagraphs: Number(match[3]),
    minWords: Number(match[5]),
    maxWords: Number(match[7]),
  };
}

/**
 * The same prompt text with the four numbers replaced — separators, wording and every
 * other character preserved. This is the write-back the preset editor's length fields
 * perform on the STORED prompt: the fields are a lens on the text, not a second source
 * of truth beside it. Returns null when the text states no range to rewrite.
 */
export function rewriteOutputLength(
  content: string,
  range: OutputLengthRange,
): string | null {
  if (!OUTPUT_LENGTH_RE.test(content)) return null;
  return content.replace(
    OUTPUT_LENGTH_RE,
    `${range.minParagraphs}$2${range.maxParagraphs}$4${range.minWords}$6${range.maxWords}$8`,
  );
}

/**
 * Applies the GLM-5.3 Flash profile to an imported preset.
 *
 * Changes only configuration and `enabled` flags:
 *  - Model: opencode-go / glm-5.3-flash
 *  - Samplers: temperature 0.9, top_p 0.95 (Z.AI default is 1.0/0.95; FF suggests
 *    0.80–1.0 / 0.95–0.98; 0.9 sits in both ranges and slightly tightens prose)
 *  - Reasoning: on, effort `high` (the model's ladder is low/high/max; thinking cannot
 *    be disabled; FF suggests medium–high)
 *  - maxTokens 16384 (reasoning tokens count as output; FF replies + states are long)
 *  - contextSize 131072 (model supports 1M; 128k keeps history generous without huge cost)
 *  - Gemini-only blocks off, Freaky Mode + Icebreaker + Post-History on; BOLT + all
 *    Internal States on (FF 5.x) or Micro CoT FAST on / Slow off (FF 6.0)
 *  - proseBans = the family's FF banned word list
 */
export function applyGlmFlashProfile(config: PresetConfig): {
  config: PresetConfig;
  knobs: Record<string, number>;
} {
  const prompts = config.prompts ?? [];
  const family = detectFamily(prompts);

  const forceOn = new Set<string>([FREAKY_MODE_ID, ICEBREAKER_ID, POST_HISTORY_ID]);
  const forceOff = new Set<string>([REALISM_MODE_ID, ...GEMINI_ONLY_IDS]);

  if (family === 'ff6') {
    forceOn.add(FF6_FAST_COT_ID);
    forceOff.add(FF6_SLOW_COT_ID);
  } else {
    forceOn.add(BOLT_COT_ID);
    forceOn.add(WORLD_SIM_ID);
    forceOn.add(CHEKHOV_ID);
    forceOff.add(MAX_COT_ID);
    forceOff.add(MICRO_COT_ID);
  }

  const baseOrder =
    config.promptOrder && config.promptOrder.length > 0
      ? config.promptOrder
      : completeOrder(prompts, []);
  const promptOrder = baseOrder.map((entry) => ({
    identifier: entry.identifier,
    enabled: forceOn.has(entry.identifier)
      ? true
      : forceOff.has(entry.identifier)
        ? false
        : entry.enabled,
  }));

  return {
    config: {
      ...config,
      provider: GLM_FLASH_PROVIDER,
      model: GLM_FLASH_MODEL,
      // Explicit, not blank-with-fallback: the side-channel pair is part of the profile's
      // intent, and a later narrator-model edit in the preset editor must not silently
      // move state/memory work onto whatever replaced it.
      cheapProvider: GLM_FLASH_PROVIDER,
      cheapModel: GLM_FLASH_MODEL,
      reasoning: true,
      reasoningEffort: 'high',
      maxTokens: GLM_FLASH_MAX_TOKENS,
      contextSize: GLM_FLASH_CONTEXT_SIZE,
      systemPrompt: '',
      preHistoryInstructions: '',
      postHistoryInstructions: '',
      prompts,
      promptOrder,
      proseBans: family === 'ff6' ? [...FF_BANNED_WORDS_60] : [...FF_BANNED_WORDS_56],
    },
    knobs: { ...GLM_FLASH_KNOBS },
  };
}
