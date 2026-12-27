import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { listMessages } from './api/chat';
import { exec, makeTestEnv } from './test/harness';

/**
 * `listMessages` computes a separate `display` field with the preset's display-side
 * regex scripts and leaves `content` raw. The old importer replaced `content` with the
 * styled HTML, which meant editing a message edited the transformed text.
 */

function seed(db: Database, scripts: unknown[]): string {
  const now = Date.now();
  const config = {
    prompts: [
      { identifier: 'main', name: 'Main', role: 'system', content: '<sys>x</sys>' },
    ],
    promptOrder: [{ identifier: 'main', enabled: true }],
    regexScripts: scripts,
  };
  exec(
    db,
    `INSERT INTO presets (id, name, knobs_json, config_json, created_at, updated_at)
     VALUES ('preset-1', 'FF', '{}', ?, 0, 0)`,
    JSON.stringify(config),
  );
  exec(
    db,
    `INSERT INTO characters (id, name, avatar, card_json, source_format, tokens, created_at)
     VALUES ('char-1', 'Mira', NULL, ?, 'ccv3', 10, ?)`,
    JSON.stringify({
      name: 'Mira',
      description: 'A tavern keeper.',
      personality: '',
      scenario: '',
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
     VALUES ('chat-1', 'char-1', NULL, 't', 'preset-1', 0, 'session-1', ?, ?)`,
    now,
    now,
  );
  const rows: Array<[string, string]> = [
    ['assistant', 'Older <gold>first</gold> line.'],
    ['user', 'A plain question.'],
    ['assistant', 'Newest <gold>second</gold> line.'],
  ];
  let parent: string | null = null;
  rows.forEach(([role, content], index) => {
    const id = `m${index}`;
    exec(
      db,
      `INSERT INTO messages (id, chat_id, parent_id, role, content, content_tokens, active, created_at)
       VALUES (?, 'chat-1', ?, ?, ?, 10, 1, ?)`,
      id,
      parent,
      role,
      content,
      now,
    );
    parent = id;
  });
  return 'chat-1';
}

async function readMessages(env: Env, chatId: string) {
  const response = await listMessages(env, chatId, new URL('http://localhost/api/chats/x/messages'));
  return (await response.json()) as {
    messages: Array<{ role: string; content: string; display?: string }>;
  };
}

describe('listMessages display regex', () => {
  test('display scripts style only the display field; prompt-only scripts touch neither', async () => {
    const { env, db } = makeTestEnv();
    const chatId = seed(db, [
      {
        scriptName: 'Display Gold',
        findRegex: '/<gold>([\\s\\S]*?)<\\/gold>/gi',
        replaceString: '<span style="color:gold;">$1</span>',
        placement: [2],
        markdownOnly: true,
        promptOnly: false,
        minDepth: null,
        maxDepth: null,
      },
      {
        scriptName: 'Prompt Only',
        findRegex: '/Newest/g',
        replaceString: 'PROMPT',
        placement: [2],
        markdownOnly: false,
        promptOnly: true,
        minDepth: null,
        maxDepth: null,
      },
    ]);

    const { messages } = await readMessages(env, chatId);
    expect(messages.length).toBe(3);
    // Raw content is never rewritten.
    expect(messages[0].content).toBe('Older <gold>first</gold> line.');
    expect(messages[2].content).toBe('Newest <gold>second</gold> line.');
    // Display uses the display script and not the prompt-only one.
    expect(messages[0].display).toBe('Older <span style="color:gold;">first</span> line.');
    expect(messages[2].display).toBe('Newest <span style="color:gold;">second</span> line.');
    // The user row did not change, so it carries no display field.
    expect(messages[1].display).toBeUndefined();
  });

  test('minDepth: 2 leaves the two newest messages unstyled', async () => {
    const { env, db } = makeTestEnv();
    const chatId = seed(db, [
      {
        scriptName: 'Older Only',
        findRegex: '/<gold>([\\s\\S]*?)<\\/gold>/gi',
        replaceString: 'GOLD',
        placement: [2],
        markdownOnly: true,
        promptOnly: false,
        minDepth: 2,
        maxDepth: null,
      },
    ]);

    const { messages } = await readMessages(env, chatId);
    // m0 is depth 2 -> transformed; m2 is depth 0 -> kept; m1 (user) is depth 1.
    expect(messages[0].display).toBe('Older GOLD line.');
    expect(messages[2].display).toBeUndefined();
  });

  test('a preset with no regex scripts adds no display field', async () => {
    const { env, db } = makeTestEnv();
    const chatId = seed(db, []);
    const { messages } = await readMessages(env, chatId);
    expect(messages.every((message) => message.display === undefined)).toBe(true);
  });
});
