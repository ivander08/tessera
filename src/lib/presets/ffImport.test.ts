import { describe, expect, test } from 'bun:test';
import {
  FF_BANNED_WORDS_56,
  FF_BANNED_WORDS_60,
  GLM_FLASH_KNOBS,
  applyGlmFlashProfile,
  defaultImportedConfig,
  detectFamily,
  findOutputLengthPrompt,
  importFreakyPreset,
  parseOutputLength,
  rewriteOutputLength,
} from './ffImport';
import type { PresetPrompt } from './promptList';

const ID = {
  main: 'main',
  geminiMoney: 'aee2614f-09c9-497a-8ac6-0b10a23c6eeb',
  geminiMoney6: 'e4f55121-0b72-4055-a15a-2f19288abe44',
  realismMode: '019f62e8-892f-700c-9795-53ecb3381d7d',
  freakyMode: '019f62e8-892f-700d-b070-4add983aeae1',
  realismGemini: '47c0e521-ec25-46fe-9d3a-ac837c4e2fe6',
  realismGemini6: '985eb160-bb4d-420a-b2be-cea8708ef5a7',
  freakyGemini: '7cc8b8f0-7d38-4906-9981-287f46292a10',
  icebreaker: '019f62e8-892f-701d-8f83-6d62af427132',
  bolt: '634ecfec-1862-4ce0-821e-e31057acadfa',
  maxCot: '019f62e8-892f-7032-b004-1869f8bc0782',
  microCot: 'b5db9430-857a-408c-817c-32e975a71430',
  worldSim: '019f62e8-892f-7024-a40f-b906fceb58d2',
  chekhov: '019f62e8-892f-7025-be65-8859e7730ee0',
  statesMaster: '019f62e8-892f-7027-93ef-159f3d55c410',
  geminiChad: '1eefef3f-cd33-4e7b-9300-34be5d8a3bd8',
  postHistory: 'jailbreak',
  microFast6: 'c72cc389-5ed2-4b34-aace-91fb8330c9de',
  microSlow6: '6d3d4517-a23c-4326-b519-274651ef7959',
};

const main56 =
  '{{// Welcome to Freaky Frankenstein 5.6: Internal States Argon Edition. Get refusals on LLMs? Turn on icebreaker and post history.}}{{trim}}\n\n<sys>GM rules</sys>';
const main60 =
  '{{// Welcome to Freaky Frankenstein 6: Micro FrankenWIRE Edition. FF6 Micro is a lightweight preset which utilizes FrankenWIRE aka Telewire TRP prompting.}}{{trim}}\n\n<sys>GM rules</sys>';

function p(
  identifier: string,
  name: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    identifier,
    name,
    role: 'system',
    content: `<${identifier}>rule</${identifier}>`,
    injection_position: 0,
    injection_depth: 4,
    injection_order: 100,
    ...over,
  };
}

function preset56(): Record<string, unknown> {
  const prompts = [
    p(ID.main, '⚡️Main Prompt 🤖', { content: main56, system_prompt: true }),
    p(ID.geminiMoney, '🤑💸 Gemini Money Shot'),
    p(ID.realismMode, '🔞Realism Mode / Jailbreak ❤️💋'),
    p(ID.freakyMode, '🔞Freaky Mode / Jailbreak ❤️💋'),
    p(ID.realismGemini, '💋Realism Gemini NSFW ❤️'),
    p(ID.freakyGemini, '💋Freaky Gemini NSFW  ❤️'),
    p(ID.icebreaker, '⛓️‍💥 Icebreaker Test ⛓️', { role: 'assistant' }),
    p(ID.statesMaster, '👾Internal States 💾🎮', {
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
      content: '{{// readme}}{{trim}}\n\n<is>{{getvar::bond}}</is>',
    }),
    p(ID.worldSim, '🌎World Sim 🎲', {
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
    }),
    p(ID.chekhov, "🔫Chekhov's Gun: Secrets / Lies / Plants", {
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
    }),
    p(ID.maxCot, '🪺MAX Chain of Thought (Nested Gates) 🔬', {
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
    }),
    p(ID.bolt, '⚡️BOLT Chain of Thought 🧠', {
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
    }),
    p(ID.microCot, '🏎️Micro Chain of Thought💨', {
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
    }),
    p(ID.geminiChad, 'Gemini Policy Chad Prompt', {
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
    }),
    p(ID.postHistory, 'Post-History Instructions'),
    { identifier: 'charDescription', name: 'Char Description', role: null, content: '', marker: true },
    { identifier: 'chatHistory', name: 'Chat History', role: null, content: '', marker: true },
    // Outside the order, with a stale enabled:true like FF 5.4's duplicate NPC voice.
    p('unlisted', '🎤NPC Voice + Dialogue Output🗣️ 1', { enabled: true }),
  ];
  const order = prompts
    .filter((prompt) => prompt.identifier !== 'unlisted')
    .map((prompt) => ({ identifier: prompt.identifier as string, enabled: true }));
  return {
    prompts,
    prompt_order: [{ character_id: 100001, order }],
    extensions: {
      regex_scripts: [
        {
          scriptName: 'FF5 - Context Saver (Universal)',
          findRegex: '/(?:<!--\\s*GFX_START[\\s\\S]*?<!--\\s*GFX_END\\s*-->)/gi',
          replaceString: '',
          placement: [2],
          markdownOnly: false,
          promptOnly: true,
          minDepth: 2,
          maxDepth: null,
        },
        {
          scriptName: 'FF5 - Universal Dialogue Colorizer',
          findRegex: '/<(gold)>([\\s\\S]*?)<\\/\\1>/gi',
          replaceString: '<span style="color:$1;">$2</span>',
          placement: [2],
          markdownOnly: true,
          promptOnly: false,
          minDepth: null,
          maxDepth: null,
        },
      ],
    },
  };
}

function preset60(): Record<string, unknown> {
  const prompts = [
    p(ID.main, '⚡️Main Prompt 🤖', { content: main60, system_prompt: true }),
    p(ID.geminiMoney6, 'Gemini Money Shot'),
    p(ID.freakyMode, '🔞Freaky Mode / Jailbreak ❤️💋'),
    p(ID.realismGemini6, '💋Realism Gemini NSFW ❤️'),
    p(ID.icebreaker, '⛓️‍💥 Icebreaker Test ⛓️', { role: 'assistant' }),
    p('bc31ad57-0e73-4814-bf83-6918f068c6d6', '🧠 Internal Thoughts and Position 💭'),
    p(ID.microSlow6, '🏎️🧠MICRO Chain of Thought Slow / Smart', {
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
    }),
    p(ID.microFast6, '🏎️💨MICRO Chain of Thought FAST', {
      role: 'user',
      injection_position: 1,
      injection_depth: 0,
    }),
    p(ID.postHistory, 'Post-History Instructions'),
    { identifier: 'chatHistory', name: 'Chat History', role: null, content: '', marker: true },
  ];
  return {
    prompts,
    prompt_order: [
      { character_id: 100000, order: [{ identifier: ID.main, enabled: true }] },
      {
        character_id: 100001,
        order: prompts.map((prompt) => ({ identifier: prompt.identifier as string, enabled: true })),
      },
    ],
    extensions: { regex_scripts: [] },
  };
}

describe('importFreakyPreset', () => {
  test('imports FF 5.6: prompts verbatim, complete order, unlisted prompt disabled, regex kept', () => {
    const imported = importFreakyPreset(preset56());
    expect(imported.family).toBe('ff5');
    expect(imported.name).toBe('Freaky Frankenstein 5.6');
    expect(imported.prompts.length).toBe(18);
    expect(imported.regexScripts.length).toBe(2);
    expect(imported.promptOrder.length).toBe(18);
    expect(imported.promptOrder.find((row) => row.identifier === 'unlisted')).toEqual({
      identifier: 'unlisted',
      enabled: false,
    });

    const main = imported.prompts.find((prompt) => prompt.identifier === 'main')!;
    expect(main.content).toBe(main56);
    expect(main.systemPrompt).toBe(true);

    const states = imported.prompts.find((prompt) => prompt.identifier === ID.statesMaster)!;
    expect(states.content).toBe('{{// readme}}{{trim}}\n\n<is>{{getvar::bond}}</is>');
    expect(states.role).toBe('user');
    expect(states.injectionPosition).toBe(1);
    expect(states.injectionDepth).toBe(0);
  });

  test('imports FF 6.0 and detects its family and name', () => {
    const imported = importFreakyPreset(preset60());
    expect(imported.family).toBe('ff6');
    expect(imported.name).toBe('Freaky Frankenstein 6');
    expect(imported.prompts.length).toBe(10);
    expect(imported.warnings.length).toBe(1);
    expect(imported.warnings[0]).toContain('no regex scripts');
  });

  test('throws a useful error for non-preset documents', () => {
    expect(() => importFreakyPreset(null)).toThrow('JSON object');
    expect(() => importFreakyPreset({ hello: 'world' })).toThrow('no prompts list');
    expect(() => importFreakyPreset({ prompts: [] })).toThrow('no prompts list');
  });

  test('defaultImportedConfig sizes the budget for FF without changing the prompt list', () => {
    const imported = importFreakyPreset(preset56());
    const config = defaultImportedConfig(imported);
    expect(config.maxTokens).toBe(16384);
    expect(config.contextSize).toBe(65536);
    expect(config.prompts).toEqual(imported.prompts);
    expect(config.promptOrder).toEqual(imported.promptOrder);
    expect(config.regexScripts).toEqual(imported.regexScripts);
  });
});

describe('applyGlmFlashProfile', () => {
  test('FF 5.6: sets model/samplers/reasoning and swaps Gemini blocks for Freaky + Icebreaker + Post-History', () => {
    const imported = importFreakyPreset(preset56());
    const config = defaultImportedConfig(imported);
    const { config: next, knobs } = applyGlmFlashProfile(config);

    expect(knobs).toEqual(GLM_FLASH_KNOBS);
    expect(knobs).toEqual({ temperature: 0.9, top_p: 0.95 });
    expect(next.provider).toBe('opencode-go');
    expect(next.model).toBe('glm-5.3-flash');
    // Explicit cheap pair: side-channel work must not drift onto another model when the
    // narrator pair is edited later.
    expect(next.cheapProvider).toBe('opencode-go');
    expect(next.cheapModel).toBe('glm-5.3-flash');
    expect(next.reasoning).toBe(true);
    expect(next.reasoningEffort).toBe('high');
    expect(next.maxTokens).toBe(16384);
    expect(next.contextSize).toBe(131072);
    expect(next.systemPrompt).toBe('');
    expect(next.preHistoryInstructions).toBe('');
    expect(next.postHistoryInstructions).toBe('');

    const on = (identifier: string) =>
      next.promptOrder?.find((row) => row.identifier === identifier)?.enabled;
    expect(on(ID.geminiMoney)).toBe(false);
    expect(on(ID.realismGemini)).toBe(false);
    expect(on(ID.freakyGemini)).toBe(false);
    expect(on(ID.geminiChad)).toBe(false);
    expect(on(ID.realismMode)).toBe(false);
    expect(on(ID.freakyMode)).toBe(true);
    expect(on(ID.icebreaker)).toBe(true);
    expect(on(ID.postHistory)).toBe(true);
    expect(on(ID.bolt)).toBe(true);
    expect(on(ID.maxCot)).toBe(false);
    expect(on(ID.microCot)).toBe(false);
    expect(on(ID.worldSim)).toBe(true);
    expect(on(ID.chekhov)).toBe(true);
    expect(on(ID.statesMaster)).toBe(true);

    // Prompt text and order are untouched.
    expect(next.prompts).toEqual(config.prompts);
    expect(next.promptOrder?.map((row) => row.identifier)).toEqual(
      config.promptOrder?.map((row) => row.identifier),
    );
    expect(next.proseBans).toEqual([...FF_BANNED_WORDS_56]);
    expect(next.proseBans?.length).toBe(37);
  });

  test('FF 6.0: enables Icebreaker + Post-History, keeps Micro FAST, disables Micro Slow and Gemini blocks', () => {
    const imported = importFreakyPreset(preset60());
    const config = defaultImportedConfig(imported);
    const { config: next } = applyGlmFlashProfile(config);
    const on = (identifier: string) =>
      next.promptOrder?.find((row) => row.identifier === identifier)?.enabled;
    expect(on(ID.freakyMode)).toBe(true);
    expect(on(ID.icebreaker)).toBe(true);
    expect(on(ID.postHistory)).toBe(true);
    expect(on(ID.microFast6)).toBe(true);
    expect(on(ID.microSlow6)).toBe(false);
    expect(on(ID.geminiMoney6)).toBe(false);
    expect(on(ID.realismGemini6)).toBe(false);
    expect(next.prompts).toEqual(config.prompts);
    expect(next.proseBans).toEqual([...FF_BANNED_WORDS_60]);
    expect(next.proseBans?.length).toBe(33);
  });
});

describe('output length parse/rewrite', () => {
  const ff5 =
    '-AI Response Length: 4 to 8 paragraphs, 400 to 600 words (excluding headers, rpg, and internal states blocks- prose only). Does not have to be exact but close enough.';
  const ff6 =
    'response length: approx 4-8 paragraphs 400-600 words, header and state blocks excluded\noverride: ignore prior chat response lengths';

  test('parses both the FF5 "to" shape and the FF6 hyphen shape', () => {
    expect(parseOutputLength(ff5)).toEqual({
      minParagraphs: 4,
      maxParagraphs: 8,
      minWords: 400,
      maxWords: 600,
    });
    expect(parseOutputLength(ff6)).toEqual({
      minParagraphs: 4,
      maxParagraphs: 8,
      minWords: 400,
      maxWords: 600,
    });
    expect(parseOutputLength('no range stated here')).toBeNull();
  });

  test('rewrite replaces only the four numbers, preserving separators and wording', () => {
    const range = { minParagraphs: 6, maxParagraphs: 10, minWords: 500, maxWords: 800 };
    expect(rewriteOutputLength(ff5, range)).toBe(
      '-AI Response Length: 6 to 10 paragraphs, 500 to 800 words (excluding headers, rpg, and internal states blocks- prose only). Does not have to be exact but close enough.',
    );
    expect(rewriteOutputLength(ff6, range)).toBe(
      'response length: approx 6-10 paragraphs 500-800 words, header and state blocks excluded\noverride: ignore prior chat response lengths',
    );
    expect(rewriteOutputLength('no range', range)).toBeNull();
  });

  test('finds the prompt by its stable identifier, then by name', () => {
    const byId = {
      identifier: '019f62e8-892f-7012-98b4-8de29f11aa1d',
      name: 'Anything',
      role: 'system' as const,
      content: ff5,
    };
    const byName = {
      identifier: 'fresh-id',
      name: '📝Total Output Length🚦',
      role: 'system' as const,
      content: ff5,
    };
    expect(findOutputLengthPrompt([byId])?.identifier).toBe(byId.identifier);
    expect(findOutputLengthPrompt([byName])?.identifier).toBe('fresh-id');
    expect(findOutputLengthPrompt([])).toBeUndefined();
  });
});

describe('detectFamily', () => {
  const entry = (identifier: string, content = ''): PresetPrompt => ({
    identifier,
    name: identifier,
    role: 'system',
    content,
  });

  test('recognises FF6 from its CoT id, FF5 from the Internal States master, else st', () => {
    expect(detectFamily([entry(ID.microFast6)])).toBe('ff6');
    expect(detectFamily([entry(ID.statesMaster)])).toBe('ff5');
    expect(detectFamily([entry('main', 'Welcome to Freaky Frankenstein 5.4')])).toBe('ff5');
    expect(detectFamily([entry('main', 'just a preset')])).toBe('st');
  });
});
