import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import { buildPrompt } from './prompt';
import type { EffectiveSettings } from './effective';
import type { ChatRow } from './db';
import { exec, makeTestEnv } from './test/harness';
import type {
  PresetPrompt,
  PresetPromptOrderEntry,
  PresetRegexScript,
} from '../../src/lib/presets/promptList';

/**
 * A prompt-list preset (Freaky Frankenstein / SillyTavern shape) running through
 * `buildPrompt`.
 *
 * Pins the integration contract: the preset list owns the head (markers place the card),
 * relative prompts stay in order, absolute depth-0 prompts land AFTER the user message as
 * one coalesced message, macros resolve inside prompts, prompt-only regex trims old
 * machine blocks while keeping the newest ones, and the cacheable prefix stays stable
 * across turns even though depth-0 prompts contain a dice roll.
 */

const CHAT_ID = 'chat-1';
const CHARACTER_ID = 'char-1';

const prompts: PresetPrompt[] = [
  {
    identifier: 'main',
    name: 'Main Prompt',
    role: 'system',
    content: '{{// readme}}{{trim}}\n\n<sys>{{setvar::flag::ready}} {{char}}</sys>',
    systemPrompt: true,
    injectionPosition: 0,
    injectionDepth: 4,
    injectionOrder: 100,
    marker: false,
  },
  {
    identifier: 'charDescription',
    name: 'Char Description',
    role: 'system',
    content: '',
    injectionPosition: 0,
    injectionDepth: 4,
    injectionOrder: 100,
    marker: true,
  },
  {
    identifier: 'chatHistory',
    name: 'Chat History',
    role: 'system',
    content: '',
    injectionPosition: 0,
    injectionDepth: 4,
    injectionOrder: 100,
    marker: true,
  },
  {
    identifier: 'is',
    name: 'Internal States',
    role: 'user',
    content: '{{// readme}}{{trim}}\n\n<is>{{getvar::flag}} {{roll::1d20}}</is>',
    injectionPosition: 1,
    injectionDepth: 0,
    injectionOrder: 100,
    marker: false,
  },
  {
    identifier: 'jailbreak',
    name: 'Post-History Instructions',
    role: 'system',
    content: '<post>after history</post>',
    injectionPosition: 0,
    injectionDepth: 4,
    injectionOrder: 100,
    marker: false,
  },
  {
    identifier: 'unlisted',
    name: 'Unlisted',
    role: 'system',
    content: '<unlisted>never sent</unlisted>',
    injectionPosition: 0,
    injectionDepth: 4,
    injectionOrder: 100,
    marker: false,
    enabled: true,
  },
];

const order: PresetPromptOrderEntry[] = [
  { identifier: 'main', enabled: true },
  { identifier: 'charDescription', enabled: true },
  { identifier: 'chatHistory', enabled: true },
  { identifier: 'is', enabled: true },
  { identifier: 'jailbreak', enabled: true },
];

const regexScripts: PresetRegexScript[] = [
  {
    scriptName: 'FF5 - Context Saver (Universal)',
    findRegex: '/(?:<!--\\s*GFX_START\\s*-->[\\s\\S]*?<!--\\s*GFX_END\\s*-->)/gi',
    replaceString: '',
    placement: [2],
    markdownOnly: false,
    promptOnly: true,
    minDepth: 2,
    maxDepth: null,
  },
  {
    scriptName: 'FF5 - Display Only',
    findRegex: '/Third\\./g',
    replaceString: 'STYLED',
    placement: [2],
    markdownOnly: true,
    promptOnly: false,
    minDepth: null,
    maxDepth: null,
  },
];

function settings(over: Partial<EffectiveSettings> = {}): EffectiveSettings {
  return {
    provider: 'opencode-go',
    model: 'glm-5.3-flash',
    cheapProvider: null,
    cheapModel: null,
    systemPrompt: 'You are a narrator.',
    authorsNote: '',
    maxTokens: 1024,
    contextBudget: 16384,
    cheapContextBudget: 0,
    cheapMaxTokens: 0,
    knobs: {},
    idrPerUsd: null,
    loreScanDepth: 4,
    loreTokenBudget: 1024,
    loreRecursive: false,
    disableReasoning: false,
    stopStrings: [],
    assistantPrefill: '',
    includeNames: false,
    responseLengthRule: '',
    presetPostHistory: '',
    presetSystemPrompt: '',
    presetImpersonation: '',
    presetPreHistory: '',
    presetPrompts: prompts,
    presetPromptOrder: order,
    presetRegexScripts: regexScripts,
    presetReasoningEffort: 'high',
    presetProseBans: [],
    ...over,
  };
}

function seed(): { env: Env; db: Database; chat: ChatRow } {
  const { env, db } = makeTestEnv();
  const now = Date.now();
  exec(
    db,
    `INSERT INTO characters (id, name, avatar, card_json, source_format, tokens, created_at)
     VALUES (?, 'Quill', NULL, ?, 'ccv3', 10, ?)`,
    CHARACTER_ID,
    JSON.stringify({
      name: 'Quill',
      description: 'A scribe.',
      personality: 'Dry.',
      scenario: 'A lantern room.',
      firstMes: '',
      mesExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      alternateGreetings: [],
      characterBook: null,
    }),
    now,
  );
  exec(
    db,
    `INSERT INTO chats (id, character_id, persona_id, title, preset_id, window_start_seq,
                        session_id, created_at, updated_at)
     VALUES (?, ?, NULL, 't', NULL, 0, 'session-1', ?, ?)`,
    CHAT_ID,
    CHARACTER_ID,
    now,
    now,
  );

  const rows: Array<[string, string]> = [
    ['assistant', 'First.\n<!-- GFX_START --><internal_states>OLD0</internal_states><!-- GFX_END -->'],
    ['user', 'Ask two.'],
    ['assistant', 'Second.\n<!-- GFX_START --><internal_states>OLD2</internal_states><!-- GFX_END -->'],
    ['user', 'Ask three.'],
    ['assistant', 'Third.\n<!-- GFX_START --><internal_states>RECENT</internal_states><!-- GFX_END -->'],
  ];
  let parent: string | null = null;
  rows.forEach(([role, content], index) => {
    const id = `m${index}`;
    exec(
      db,
      `INSERT INTO messages (id, chat_id, parent_id, role, content, content_tokens, active, created_at)
       VALUES (?, ?, ?, ?, ?, 20, 1, ?)`,
      id,
      CHAT_ID,
      parent,
      role,
      content,
      now,
    );
    parent = id;
  });

  const chat: ChatRow = {
    id: CHAT_ID,
    character_id: CHARACTER_ID,
    persona_id: null,
    title: 't',
    preset_id: null,
    window_start_seq: 0,
    session_id: 'session-1',
    last_prefix_hash: null,
    last_prefix_head: null,
    created_at: now,
    updated_at: now,
  };
  return { env, db, chat };
}

async function build(over: Partial<EffectiveSettings> = {}) {
  const { env, chat } = seed();
  return buildPrompt(env, chat, settings(over), {
    mode: 'send',
    historyCutoff: null,
    statePoint: { seq: null, inclusive: true },
    userContent: 'New question',
    tailExtra: '',
  });
}

describe('buildPrompt with a prompt-list preset', () => {
  test('the list owns the head and places the card at the charDescription marker', async () => {
    const prompt = await build();
    // `{{setvar}}` sets the variable and emits nothing; the following space stays.
    expect(prompt.messages[0]).toEqual({ role: 'system', content: '<sys> Quill</sys>' });
    expect(prompt.messages[1]).toEqual({ role: 'system', content: 'A scribe.' });
    // No Tessera craft block while a prompt list is active.
    expect(prompt.messages.some((message) => message.content.startsWith('<craft>'))).toBe(false);
    // Unlisted prompts are not sent.
    expect(prompt.messages.some((message) => message.content.includes('<unlisted>'))).toBe(false);
  });

  test('resolves every FF macro and never leaks literal macro braces', async () => {
    const prompt = await build();
    for (const message of prompt.messages) {
      expect(message.content).not.toContain('{{');
    }
    expect(prompt.messages[0].content).toBe('<sys> Quill</sys>');
  });

  test('depth-0 injections land after the user message as one coalesced user message, then after-history prompts', async () => {
    const prompt = await build();
    const contents = prompt.messages.map((message) => message.content);
    const userIndex = contents.lastIndexOf('New question');
    expect(userIndex).toBeGreaterThan(0);
    expect(contents[userIndex + 1]).toMatch(/^<is>ready \d+<\/is>$/);
    expect(contents[userIndex + 2]).toBe('<post>after history</post>');
    expect(prompt.messages[userIndex + 1].role).toBe('user');
    expect(prompt.messages[userIndex + 2].role).toBe('system');
    // Head (2) + history (5) is the cacheable prefix; memory block, user message,
    // depth-0 injection and after-history prompt are the tail.
    expect(prompt.tailStart).toBe(7);
  });

  test('prompt-only regex strips old machine blocks but keeps the newest one; display-only scripts do not touch the prompt', async () => {
    const prompt = await build();
    const contents = prompt.messages.map((message) => message.content);
    const first = contents.find((content) => content.startsWith('First.'))!;
    const second = contents.find((content) => content.startsWith('Second.'))!;
    const third = contents.find((content) => content.startsWith('Third.'))!;
    expect(first).not.toContain('OLD0');
    expect(first).not.toContain('GFX_START');
    expect(second).not.toContain('OLD2');
    expect(second).not.toContain('GFX_START');
    expect(third).toContain('RECENT');
    expect(third).not.toContain('STYLED');
  });

  test('the cached prefix is stable across turns even though the depth-0 prompt rolls dice', async () => {
    const first = await build();
    const second = await build();
    expect(first.prefixHash).toBe(second.prefixHash);
    expect(first.headTokens).toBe(second.headTokens);
  });

  test('a depth-1 injection is spliced before the user message, after the last history row', async () => {
    const withDepth1: PresetPrompt[] = [
      ...prompts,
      {
        identifier: 'before-user',
        name: 'Depth 1',
        role: 'system',
        content: '<before-user>depth one</before-user>',
        injectionPosition: 1,
        injectionDepth: 1,
        injectionOrder: 100,
        marker: false,
      },
    ];
    const prompt = await build({
      presetPrompts: withDepth1,
      presetPromptOrder: [...order, { identifier: 'before-user', enabled: true }],
    });
    const contents = prompt.messages.map((message) => message.content);
    const userIndex = contents.lastIndexOf('New question');
    const lastHistoryIndex = contents.findIndex((content) => content.startsWith('Third.'));
    const injectedIndex = contents.indexOf('<before-user>depth one</before-user>');
    expect(injectedIndex).toBeGreaterThan(lastHistoryIndex);
    expect(injectedIndex).toBeLessThan(userIndex);
    expect(prompt.messages[injectedIndex].role).toBe('system');
    expect(prompt.messages[userIndex].role).toBe('user');
  });

  test('without a prompt list, the classic head still applies', async () => {
    const prompt = await build({
      presetPrompts: [],
      presetPromptOrder: [],
      presetRegexScripts: [],
    });
    expect(prompt.messages.some((message) => message.content.startsWith('<craft>'))).toBe(true);
    expect(prompt.messages.some((message) => message.content.includes('You are a narrator.'))).toBe(true);
    expect(prompt.messages.some((message) => message.content.includes('<is>'))).toBe(false);
  });
});
