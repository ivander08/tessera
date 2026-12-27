import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import { buildPrompt } from './prompt';
import type { EffectiveSettings } from './effective';
import type { ChatRow } from './db';
import { exec, makeTestEnv } from './test/harness';

/**
 * The prompt's history read.
 *
 * `buildPrompt` used to walk the WHOLE conversation and then discard everything before
 * `window_start_seq` — on the hottest path in the app, billed per row read. The bound is
 * now derived from the context budget, and this file pins both halves of that: the read
 * is bounded, and bounding it did not change the prompt.
 *
 * The second half is the one that matters most. A cheaper read that assembles a different
 * prompt is not an optimisation, it is a bug — and the prefix hash is where it would show
 * up, because a window computed differently changes the cached prefix and every turn
 * after it loses its cache.
 */

interface Recorded {
  sql: string;
  params: unknown[];
  rows: number;
}

function makeEnv(): { env: Env; db: Database; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const { env, db } = makeTestEnv({ observe: (record) => calls.push(record) });
  return { env, db, calls };
}

const CHAT_ID = 'chat-1';
const CHARACTER_ID = 'char-1';

function seedChat(db: Database, windowStartSeq: number): ChatRow {
  const now = Date.now();
  exec(
    db,
    `INSERT INTO characters (id, name, avatar, card_json, source_format, tokens, created_at)
     VALUES (?, 'Quill', NULL, ?, 'ccv2', 10, ?)`,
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
     VALUES (?, ?, NULL, 't', NULL, ?, 'session-1', ?, ?)`,
    CHAT_ID,
    CHARACTER_ID,
    windowStartSeq,
    now,
    now,
  );

  return {
    id: CHAT_ID,
    character_id: CHARACTER_ID,
    persona_id: null,
    title: 't',
    preset_id: null,
    window_start_seq: windowStartSeq,
    session_id: 'session-1',
    last_prefix_hash: null,
    last_prefix_head: null,
    created_at: now,
    updated_at: now,
  };
}

/**
 * A linear chat of `count` messages, alternating user and assistant.
 *
 * `tokens` is written into `content_tokens` so the budget arithmetic in the test is
 * exact rather than dependent on the estimator's opinion of the seeded prose.
 */
function seedChain(db: Database, count: number, tokens = 20): number[] {
  const now = Date.now();
  let parent: string | null = null;
  const seqs: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const id = `m${index}`;
    const role = index % 2 === 0 ? 'assistant' : 'user';
    exec(
      db,
      `INSERT INTO messages (id, chat_id, parent_id, role, content, content_tokens, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
      id,
      CHAT_ID,
      parent,
      role,
      `line ${index} of the scene`,
      tokens,
      now,
    );
    seqs.push(
      (db.query('SELECT seq FROM messages WHERE id = ?').get(id) as { seq: number }).seq,
    );
    parent = id;
  }
  return seqs;
}

function settings(contextBudget: number): EffectiveSettings {
  return {
    provider: 'openrouter',
    model: 'test/model',
    cheapProvider: null,
    cheapModel: null,
    systemPrompt: 'You are a narrator.',
    authorsNote: '',
    maxTokens: 1024,
    contextBudget,
    cheapContextBudget: 0,
    cheapMaxTokens: 0,
    knobs: {},
    idrPerUsd: null,
    loreScanDepth: 4,
    loreTokenBudget: 1024,
    loreRecursive: false,
    disableReasoning: true,
    stopStrings: [],
    assistantPrefill: '',
    includeNames: false,
    responseLengthRule: '',
    presetPostHistory: '',
    presetSystemPrompt: '',
    presetImpersonation: '',
    presetPreHistory: '',
    presetPrompts: [],
    presetPromptOrder: [],
    presetRegexScripts: [],
    presetReasoningEffort: '',
    presetProseBans: [],
  };
}

/** The history rows of an assembled prompt, in order. */
function bodyOf(prompt: { messages: Array<{ role: string; content: string }>; tailStart: number }): string[] {
  // The head is everything the assembler emitted before the history; the body runs up to
  // `tailStart`. Recovering it by content is the only way to read it without reaching
  // into `assemble`'s internals.
  return prompt.messages
    .slice(0, prompt.tailStart)
    .filter((message) => /^line \d+ of the scene$/.test(message.content))
    .map((message) => message.content);
}

describe('buildPrompt reads a bounded window', () => {
  test('a 500-message chat reads the tail, not the chat', async () => {
    const { db, env, calls } = makeEnv();
    // Budget 2,000 tokens at a floor of 40 tokens per row is a 50-row read.
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 500);
    // A stable window whose start IS the oldest row the read returns — which is what a
    // stable window means: the persisted start is held fixed while the window grows, so
    // it sits inside the loaded tail rather than below it.
    exec(db, 'UPDATE chats SET window_start_seq = ? WHERE id = ?', seqs[450], CHAT_ID);
    chat.window_start_seq = seqs[450];

    const prompt = await buildPrompt(env, chat, settings(2000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    // The bound is real: the walk is capped and no query returned more than the cap.
    //
    // The exact count is derived rather than hardcoded, because it now depends on the
    // history budget — the context window minus the measured head and the reserved tail —
    // and a test that pins the arithmetic would fail every time that reservation is
    // retuned. What matters is that the read is BOUNDED and that its bound is the walk's
    // own parameter.
    const tail = calls.find((call) => call.sql.includes('WITH RECURSIVE tail_path'));
    expect(tail).toBeDefined();
    const limit = tail!.params[2] as number;
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(400);
    expect(tail!.rows).toBe(limit);
    for (const call of calls) expect(call.rows).toBeLessThanOrEqual(limit);

    // And the read is a TAIL: the history is the newest rows, ending at the tail of the
    // chat. It is at most the read, because the window start was already inside it.
    const body = bodyOf(prompt);
    expect(body.length).toBeGreaterThan(0);
    expect(body.length).toBeLessThanOrEqual(limit);
    expect(body[body.length - 1]).toBe('line 499 of the scene');
    // Contiguous and in order, with no gap between the window start and the tail.
    expect(body).toEqual(
      Array.from({ length: body.length }, (_, index) => `line ${500 - body.length + index} of the scene`),
    );
  });

  test('the history is exactly the rows the window covers', async () => {
    // This is the property that matters: the bound must not change WHAT is assembled.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 500);
    const windowStart = seqs[440];
    exec(db, 'UPDATE chats SET window_start_seq = ? WHERE id = ?', windowStart, CHAT_ID);
    chat.window_start_seq = windowStart;

    const prompt = await buildPrompt(env, chat, settings(2000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    // Everything from the window start forward, and nothing before it.
    const expected = Array.from(
      { length: 500 - 440 },
      (_, index) => `line ${440 + index} of the scene`,
    );
    expect(bodyOf(prompt)).toEqual(expected);
  });

  test('a short chat is read whole', async () => {
    const { db, env, calls } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 12);

    const prompt = await buildPrompt(env, chat, settings(2000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    // The floor keeps a short chat whole: there is nothing below the tail to miss.
    expect(bodyOf(prompt)).toHaveLength(12);
    const tail = calls.find((call) => call.sql.includes('WITH RECURSIVE tail_path'));
    expect(tail!.rows).toBe(12);
  });

  test('a window start older than the read widens it once, and then stops', async () => {
    // The window start is older than the first 50 rows, so the tail was too small. The
    // read doubles once — and must not keep doubling, or a wrong budget becomes the
    // unbounded read this whole change removes.
    const { db, env, calls } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 500);
    const windowStart = seqs[0];
    exec(db, 'UPDATE chats SET window_start_seq = ? WHERE id = ?', windowStart, CHAT_ID);
    chat.window_start_seq = windowStart;

    const prompt = await buildPrompt(env, chat, settings(2000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    const tails = calls.filter((call) => call.sql.includes('WITH RECURSIVE tail_path'));
    // Two reads: the first, then one doubled retry. Not a loop.
    expect(tails).toHaveLength(2);
    const first = tails[0].params[2] as number;
    expect(tails[1].params[2]).toBe(first * 2);

    // The window re-anchored to the newest rows that FIT the history budget — which is
    // at most what the second read returned, and reaches the tail. It is not the whole
    // read: the point of the re-anchor is to drop what does not fit.
    const body = bodyOf(prompt);
    expect(body.length).toBeGreaterThan(0);
    expect(body.length).toBeLessThanOrEqual(first * 2);
    expect(body[body.length - 1]).toBe('line 499 of the scene');
  });

  test('the same input assembles the same prefix hash', async () => {
    // Determinism is the cache's whole guarantee, and it is what a differently-computed
    // window would break.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 200);
    exec(db, 'UPDATE chats SET window_start_seq = ? WHERE id = ?', seqs[100], CHAT_ID);
    chat.window_start_seq = seqs[100];

    const options = { mode: 'send' as const, historyCutoff: null, statePoint: { seq: null, inclusive: true }, userContent: 'hello', tailExtra: '' };
    const first = await buildPrompt(env, chat, settings(4000), options);
    const second = await buildPrompt(env, chat, settings(4000), options);

    expect(first.prefixHash).toBe(second.prefixHash);
    expect(first.messages).toEqual(second.messages);
  });

  test('the tail read is bounded even when the chat is enormous', async () => {
    const { db, env, calls } = makeEnv();
    const chat = seedChat(db, 0);
    // A large budget against a chat of small messages would ask for thousands of rows,
    // which is what the ceiling exists to refuse.
    const seqs = seedChain(db, 1500, 5);
    exec(db, 'UPDATE chats SET window_start_seq = ? WHERE id = ?', seqs[1100], CHAT_ID);
    chat.window_start_seq = seqs[1100];

    await buildPrompt(env, chat, settings(40000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    // 1,500 messages must not mean 1,500 rows read: the walk is capped at 400 and the
    // stable window start sits inside that, so one read answers the turn.
    const tails = calls.filter((call) => call.sql.includes('WITH RECURSIVE tail_path'));
    expect(tails).toHaveLength(1);
    expect(tails[0].params[2]).toBe(400);
    expect(tails[0].rows).toBe(400);
    for (const call of calls) expect(call.rows).toBeLessThanOrEqual(400);
  });

  test('the configured context is a ceiling, tail included', async () => {
    // It was not. The tail reserve was a flat 3,000 while the memory block alone is a 6%
    // share of the window and the reply reserves its own `maxTokens`; a live chat ran 7.6k
    // tokens past its configured 64k (71,607 against 64,000). The property: head + history
    // + tail stays inside the configured context.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 600);
    const budget = 16384;

    const prompt = await buildPrompt(env, chat, { ...settings(budget), maxTokens: 2048 }, {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    expect(prompt.headTokens + prompt.bodyTokens + prompt.tailTokens).toBeLessThanOrEqual(budget);
  });

  test('a forward turn persists the window anchor; a truncated view leaves it', async () => {
    // `send` reads the full path, so its anchor belongs to the chat — that persistence is
    // what keeps the window's start FIXED while the window grows, which is the basis of the
    // provider's prefix cache. `regenerate` reads a view that stops at the target, and an
    // anchor derived from it would shrink the chat's context for every later turn.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 500);
    exec(db, 'UPDATE chats SET window_start_seq = ? WHERE id = ?', seqs[0], CHAT_ID);
    chat.window_start_seq = seqs[0];

    await buildPrompt(env, chat, settings(2000), {
      mode: 'send',
      historyCutoff: null,
      forward: true,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });
    const afterSendRow = db
      .query('SELECT window_start_seq FROM chats WHERE id = ?')
      .get(CHAT_ID) as { window_start_seq: number } | null;
    const afterSend = afterSendRow?.window_start_seq ?? -1;
    expect(afterSend).not.toBe(seqs[0]);

    chat.window_start_seq = afterSend;
    await buildPrompt(env, chat, settings(2000), {
      mode: 'regenerate',
      historyCutoff: seqs[300],
      forward: false,
      statePoint: { seq: seqs[300], inclusive: false },
      userContent: '',
      tailExtra: '',
    });
    const afterRegenerateRow = db
      .query('SELECT window_start_seq FROM chats WHERE id = ?')
      .get(CHAT_ID) as { window_start_seq: number } | null;
    expect(afterRegenerateRow?.window_start_seq).toBe(afterSend);
  });
});

/**
 * The cast, and the `includeNames` lever.
 *
 * `includeNames` was parsed, plumbed through `EffectiveSettings` and exposed in the preset
 * editor long before anything consumed it — so these tests are the first proof that
 * setting it changes what is sent.
 *
 * The property that matters most here is CACHE SAFETY. A history row's prefix has to
 * render the same text on every turn, or the cached prefix changes and the cache is lost —
 * which is why the speaker is read from the row rather than inferred from the current
 * cast. The cast grows; a stored name does not.
 */
describe('buildPrompt: the cast and includeNames', () => {
  /** The tail messages, which is where the cast block lives. */
  function tailOf(prompt: { messages: Array<{ role: string; content: string }>; tailStart: number }) {
    return prompt.messages.slice(prompt.tailStart).map((message) => message.content);
  }

  /** A chat with `extra` introduced speakers, and rows carrying stored speakers. */
  function seedCast(db: Database, names: string[]): void {
    const now = Date.now();
    for (const name of names) {
      exec(
        db,
        `INSERT INTO chat_cast (chat_id, id, character_id, name, color, is_primary, created_at)
         VALUES (?, ?, NULL, ?, '--voice-2', 0, ?)`,
        CHAT_ID,
        `cast-${name}`,
        name,
        now,
      );
    }
  }

  test('a single-member cast sends no cast block, so existing scenes are unchanged', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);

    const prompt = await buildPrompt(env, chat, settings(4000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    expect(tailOf(prompt).some((text) => text.includes('Speakers in this scene'))).toBe(false);
  });

  test('a multi-member cast names every speaker, the reader last', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);
    seedCast(db, ['Olivia', 'Ada']);

    const prompt = await buildPrompt(env, chat, settings(4000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    const block = tailOf(prompt).find((text) => text.includes('Speakers in this scene'));
    expect(block).toBeDefined();
    expect(block).toContain('Quill (the character you write)');
    expect(block).toContain('Olivia (a supporting character)');
    expect(block).toContain('Ada (a supporting character)');
    expect(block).toContain('(the reader)');
    // The script form is the contract the parser reads, so the instruction has to say so.
    expect(block).toContain('each speaker\'s name on its own line');
  });

  test('the cast block is in the TAIL, never the cached prefix', async () => {
    // A cast grows during a scene. A block in the head would rewrite the cached prefix
    // every time a character was introduced.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);
    seedCast(db, ['Olivia']);

    const prompt = await buildPrompt(env, chat, settings(4000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    const prefix = prompt.messages.slice(0, prompt.tailStart);
    expect(prefix.some((message) => message.content.includes('Speakers in this scene'))).toBe(false);
  });

  test('adding a cast member does not change the prefix hash', async () => {
    // The property the whole design protects: the cast is per-turn state, so growing it
    // must not cost the cache.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);

    const options = { mode: 'send' as const, historyCutoff: null, statePoint: { seq: null, inclusive: true }, userContent: 'hello', tailExtra: '' };
    const before = await buildPrompt(env, chat, settings(4000), options);

    seedCast(db, ['Olivia']);
    const after = await buildPrompt(env, chat, settings(4000), options);

    expect(after.prefixHash).toBe(before.prefixHash);
    // And the tail DID change, so the equality above is not vacuous.
    expect(after.messages).not.toEqual(before.messages);
  });

  test('includeNames prefixes each history row with its speaker', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);
    // A row that recorded who wrote it.
    exec(db, "UPDATE messages SET speaker = 'Olivia' WHERE id = 'm2'");

    const prompt = await buildPrompt(env, chat, { ...settings(4000), includeNames: true }, {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    const body = prompt.messages.slice(0, prompt.tailStart).map((message) => message.content);
    // The assistant row with a stored speaker is prefixed with it.
    expect(body).toContain('Olivia: line 2 of the scene');
    // A row with no speaker is the chat's own character.
    expect(body).toContain('Quill: line 0 of the scene');
    // The reader's rows carry the persona fallback, not the character's name.
    expect(body).toContain('User: line 1 of the scene');
  });

  test('without includeNames the rows are sent verbatim', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);
    exec(db, "UPDATE messages SET speaker = 'Olivia' WHERE id = 'm2'");

    const prompt = await buildPrompt(env, chat, settings(4000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    const body = prompt.messages.slice(0, prompt.tailStart).map((message) => message.content);
    expect(body).toContain('line 2 of the scene');
    expect(body).not.toContain('Olivia: line 2 of the scene');
  });

  test('a stored speaker keeps its own prefix when the cast grows', async () => {
    // The cache-safety property: the prefix for a given row must not change because a new
    // speaker was introduced later. Inferring the speaker from the current cast would
    // re-label old turns.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);
    exec(db, "UPDATE messages SET speaker = 'Olivia' WHERE id = 'm2'");

    const withNames = { ...settings(4000), includeNames: true };
    const options = { mode: 'send' as const, historyCutoff: null, statePoint: { seq: null, inclusive: true }, userContent: 'hello', tailExtra: '' };

    const before = await buildPrompt(env, chat, withNames, options);
    const beforeRow = before.messages.find((m) => m.content === 'Olivia: line 2 of the scene');
    expect(beforeRow).toBeDefined();

    seedCast(db, ['Ada', 'Bram']);
    const after = await buildPrompt(env, chat, withNames, options);

    // The same row, prefixed identically, and the prefix hash is unchanged with it.
    expect(after.messages.find((m) => m.content === 'Olivia: line 2 of the scene')).toEqual(beforeRow);
    expect(after.prefixHash).toBe(before.prefixHash);
  });
});

/**
 * The craft block, split across two positions.
 *
 * The prefix carries the person, the register and the quality rules; the content policy
 * goes in the TAIL, last, because position decides whether the model complies. These
 * tests pin both halves and the fact that they are in the two different regions.
 */
describe('the craft block reaches the prompt', () => {
  const options = { mode: 'send' as const, historyCutoff: null, statePoint: { seq: null, inclusive: true }, userContent: 'hello', tailExtra: '' };

  function setSceneSetup(db: Database, craft: unknown): void {
    exec(
      db,
      'INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, ?)',
      CHAT_ID,
      JSON.stringify({ craft }),
      Date.now(),
    );
  }

  /** The tail messages, which is where the content policy lives. */
  function tailOf(prompt: { messages: Array<{ role: string; content: string }>; tailStart: number }) {
    return prompt.messages.slice(prompt.tailStart).map((message) => message.content);
  }

  test('a chat with no scene setup still sends the content policy, in the tail', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 2);

    const prompt = await buildPrompt(env, chat, settings(8000), options);
    const tail = tailOf(prompt).join('\n');
    expect(tail).toContain('<craft_content>');
    expect(tail).toContain('unrestricted adult fiction');
    // And NOT in the cached prefix: that is the position that was refused.
    const prefix = prompt.messages.slice(0, prompt.tailStart).map((m) => m.content).join('\n');
    expect(prefix).not.toContain('<craft_content>');
  });

  test('turning the content policy off removes it from the prompt', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 2);
    setSceneSetup(db, { contentPolicy: false });

    const prompt = await buildPrompt(env, chat, settings(8000), options);
    expect(prompt.messages.some((m) => m.content.includes('<craft_content>'))).toBe(false);
  });

  test('the craft rules are in the cached prefix, so changing one changes the hash', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 2);

    const before = await buildPrompt(env, chat, settings(8000), options);
    setSceneSetup(db, { pov: 'third' });
    const after = await buildPrompt(env, chat, settings(8000), options);

    expect(
      after.messages.some((m) => m.content.includes("Write the reader's character in the third person")),
    ).toBe(true);
    expect(after.prefixHash).not.toBe(before.prefixHash);
  });

  test('the same setup assembles the same prefix hash', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 2);

    const first = await buildPrompt(env, chat, settings(8000), options);
    const second = await buildPrompt(env, chat, settings(8000), options);
    expect(first.prefixHash).toBe(second.prefixHash);
  });
});

describe('an arc reaches the prompt even when newer scenes exist', () => {
  const options = {
    mode: 'send' as const,
    historyCutoff: null,
    statePoint: { seq: null, inclusive: true },
    userContent: 'hello',
    tailExtra: '',
  };

  function seedSummary(
    db: Database,
    id: string,
    tier: 'scene' | 'arc',
    from: number,
    to: number,
    content: string,
  ): void {
    exec(
      db,
      `INSERT INTO summaries (id, chat_id, tier, covers_from, covers_to, content, tokens, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 10, ?)`,
      id,
      CHAT_ID,
      tier,
      from,
      to,
      content,
      Date.now(),
    );
  }

  test('the arc covering the oldest scenes is still read', async () => {
    // The defect: the summary read was `ORDER BY covers_to DESC LIMIT 3` over both tiers,
    // so an arc was pushed out the moment three newer scenes existed — and an arc is the
    // only surviving account of the range it folded. Measured on a real chat: 27 scenes and
    // one arc covering 1913-2112, with the prompt carrying scenes 2767-2826 and nothing
    // older. Roughly 2,000 messages were in the database and in no prompt.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 12);

    seedSummary(db, 'arc-1', 'arc', seqs[0], seqs[3], 'An arc from the beginning of the story.');
    for (let index = 0; index < 4; index += 1) {
      seedSummary(
        db,
        `scene-${index}`,
        'scene',
        seqs[4 + index * 2],
        seqs[5 + index * 2],
        `A recent scene, number ${index}.`,
      );
    }

    const prompt = await buildPrompt(env, chat, settings(8000), options);
    const tail = prompt.messages.slice(prompt.tailStart).map((message) => message.content).join('\n');
    expect(tail).toContain('An arc from the beginning of the story.');
    // And the newest scenes are still there: reading the arc must not displace them.
    expect(tail).toContain('A recent scene, number 3.');
  });
});

describe('the memory block scales with the context window', () => {
  const options = {
    mode: 'send' as const,
    historyCutoff: null,
    statePoint: { seq: null, inclusive: true },
    userContent: 'hello',
    tailExtra: '',
  };

  /** A chat whose newest scenes are long enough to exceed a small block budget. */
  function seedLongScenes(db: Database, seqs: number[]): void {
    for (let index = 0; index < 3; index += 1) {
      exec(
        db,
        `INSERT INTO summaries (id, chat_id, tier, covers_from, covers_to, content, tokens, created_at)
         VALUES (?, ?, 'scene', ?, ?, ?, 10, ?)`,
        `scene-${index}`,
        CHAT_ID,
        seqs[index * 2],
        seqs[index * 2 + 1],
        `Scene ${index}: ${'the lantern room is cold and the ledger is open. '.repeat(30)}`,
        Date.now(),
      );
    }
  }

  function memoryLength(prompt: { messages: Array<{ role: string; content: string }>; tailStart: number }) {
    return prompt.messages
      .slice(prompt.tailStart)
      .filter((message) => message.content.includes('Story so far'))
      .reduce((total, message) => total + message.content.length, 0);
  }

  test('a large window gets a larger memory block than a small one', async () => {
    // The defect: `MEMORY_BLOCK_TOKENS = 800` for every model. A 200k-context model got the
    // same recalled memory as an 8k one, so the long chats this subsystem exists for were
    // served the same handful of lines. The research argues for a SHARE of the window that
    // grows with the chat.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 12);
    seedLongScenes(db, seqs);

    const small = await buildPrompt(env, chat, settings(8000), options);
    const large = await buildPrompt(env, chat, settings(200000), options);

    expect(memoryLength(large)).toBeGreaterThan(memoryLength(small));
  });

  test('a huge window is still capped, so recalled text cannot crowd out the scene', async () => {
    // The other half: more room is not free. The cap keeps a 1M-token window from turning
    // the tail into a memory dump.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 12);
    seedLongScenes(db, seqs);

    const huge = await buildPrompt(env, chat, settings(1_000_000), options);
    const large = await buildPrompt(env, chat, settings(200000), options);
    expect(memoryLength(huge)).toBe(memoryLength(large));
  });
});

/**
 * The world state a turn is written against.
 *
 * The bug: regenerating an early reply fed the model the LIVE state, which describes the END
 * of the scene. A character who had since walked out of the room was therefore written as
 * being outside it, and the re-rolled reply had her walk back IN — a fact that was not true
 * at that point in the story and that the reader had not written.
 *
 * The fix reads the newest snapshot at or before the turn's own seq. These tests pin that,
 * and pin the fallback: a point with no snapshot yet must render NO state, never the live
 * one, because the live one is precisely the wrong answer.
 */
describe('the world state is read as of the turn, not as of now', () => {
  /** Writes a state document for the chat and snapshots it onto one message. */
  function setState(db: Database, json: string): void {
    exec(
      db,
      `INSERT INTO state (chat_id, json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      CHAT_ID,
      json,
      Date.now(),
    );
  }

  function snapshot(db: Database, messageId: string, json: string): void {
    exec(db, 'UPDATE messages SET state_json = ? WHERE id = ?', json, messageId);
  }

  /** The state segment of the assembled tail, or '' when none was rendered. */
  function stateOf(prompt: { messages: Array<{ role: string; content: string }> }): string {
    return prompt.messages.map((m) => m.content).join('\n');
  }

  test('a regenerate is written against the state before that turn, not the newest one', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 4);

    // The state as of the turn BEFORE the reply being re-rolled: the scene is in the gym.
    snapshot(db, 'm0', JSON.stringify({ location: 'the gym' }));
    // The turn being re-rolled is what produced "she left". Its own snapshot carries that.
    snapshot(db, 'm1', JSON.stringify({ location: 'down the hall' }));
    setState(db, JSON.stringify({ location: 'the hall' }));

    // Re-roll the reply at m1.
    const prompt = await buildPrompt(env, chat, settings(8000), {
      mode: 'regenerate',
      historyCutoff: null,
      statePoint: { seq: seqs[1], inclusive: false },
      userContent: '',
      tailExtra: '',
    });

    const text = stateOf(prompt);
    // The state before that turn: the gym, and NOT where that turn moved her.
    expect(text).toContain('the gym');
    expect(text).not.toContain('down the hall');
  });

  test('the reply being re-rolled does not see its own outcome', async () => {
    // The precise defect: the snapshot ON a row is the state that row's turn produced, so
    // "at or before" would hand the re-roll the very fact it is being rewritten to change.
    // Strictly-before is what excludes it.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 4);

    snapshot(db, 'm1', JSON.stringify({ location: 'down the hall' }));

    const prompt = await buildPrompt(env, chat, settings(8000), {
      mode: 'regenerate',
      historyCutoff: null,
      statePoint: { seq: seqs[1], inclusive: false },
      userContent: '',
      tailExtra: '',
    });

    expect(stateOf(prompt)).not.toContain('down the hall');
  });

  test('a step forward still gets the live state, so the fix does not freeze the scene', async () => {
    // The other half: reading a snapshot must not make the narrator ignore what has
    // happened since. A normal turn is written against the end of the scene, which `null`
    // selects.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);

    snapshot(db, 'm0', JSON.stringify({ location: 'the gym' }));
    setState(db, JSON.stringify({ location: 'the hall' }));

    const prompt = await buildPrompt(env, chat, settings(8000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    expect(stateOf(prompt)).toContain('the hall');
  });

  test('a point before any snapshot renders no state at all, never the live one', async () => {
    // The live document describes the END of the scene. Offering it as "what was true then"
    // is the exact failure being fixed, so an unrecorded point must render nothing.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 4);

    setState(db, JSON.stringify({ location: 'the hall', away: { Sydney: 'the gym' } }));

    const prompt = await buildPrompt(env, chat, settings(8000), {
      mode: 'regenerate',
      historyCutoff: null,
      statePoint: { seq: seqs[0], inclusive: false },
      userContent: '',
      tailExtra: '',
    });

    const text = stateOf(prompt);
    expect(text).not.toContain('the hall');
    expect(text).not.toContain('Sydney');
  });

  test('a forward send reads the tail snapshot, not the live row', async () => {
    // The exact reported failure, at the prompt layer: the live row was written by a turn
    // that has since been deleted, so the live row says the clock jumped while the path
    // says it did not. The prompt must read the path like the state engine does — the two
    // were allowed to disagree, and the reader saw the jump anyway.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    const seqs = seedChain(db, 4);
    snapshot(db, `m${3}`, JSON.stringify({ location: 'the hall' }));
    setState(db, JSON.stringify({ location: 'the deleted turn went somewhere else' }));

    const prompt = await buildPrompt(env, chat, settings(8000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: seqs[3], inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    expect(stateOf(prompt)).toContain('the hall');
    expect(stateOf(prompt)).not.toContain('somewhere else');
  });

  test('no visible rows falls back to the live row, which is the fresh-chat case', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    setState(db, JSON.stringify({ location: 'the hall' }));

    const prompt = await buildPrompt(env, chat, settings(8000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'hello',
      tailExtra: '',
    });

    expect(stateOf(prompt)).toContain('the hall');
  });
});

describe('buildPrompt — the memory box', () => {
  // The box is the alternative to the whole memory engine: the reader's own text is what
  // the narrator remembers. It must REPLACE the facts/summaries, not sit beside them, or
  // the reader would be maintaining a second record that competes with the automatic one.
  function setSetup(db: Database, setup: Record<string, unknown>): void {
    exec(
      db,
      `INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, 0)
       ON CONFLICT(chat_id) DO UPDATE SET json = excluded.json`,
      CHAT_ID,
      JSON.stringify(setup),
    );
  }

  test('a box chat reads the box and nothing from the engine', async () => {
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);
    // A fact the automatic engine would have recalled for this query.
    exec(
      db,
      `INSERT INTO facts (id, chat_id, text, status, pinned, created_at)
       VALUES ('f1', ?, 'The lighthouse is red.', 'active', 1, 0)`,
      CHAT_ID,
    );
    setSetup(db, { memoryMode: 'box', memoryBox: 'Sydney is dying. She has not said it yet.' });

    const prompt = await buildPrompt(env, chat, settings(8000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'The lighthouse is red, you said?',
      tailExtra: '',
    });

    const text = prompt.messages.map((message) => message.content).join('\n');
    expect(text).toContain('Memory notes:');
    expect(text).toContain('Sydney is dying.');
    expect(text).not.toContain('Established facts');
    expect(text).not.toContain('The lighthouse is red.');
  });

  test('an auto chat still reads the engine', async () => {
    // The other side of the switch, so a regression that ignores the mode is visible.
    const { db, env } = makeEnv();
    const chat = seedChat(db, 0);
    seedChain(db, 4);
    exec(
      db,
      `INSERT INTO facts (id, chat_id, text, status, pinned, created_at)
       VALUES ('f1', ?, 'The lighthouse is red.', 'active', 1, 0)`,
      CHAT_ID,
    );
    setSetup(db, { memoryMode: 'auto' });

    const prompt = await buildPrompt(env, chat, settings(8000), {
      mode: 'send',
      historyCutoff: null,
      statePoint: { seq: null, inclusive: true },
      userContent: 'The lighthouse is red, you said?',
      tailExtra: '',
    });

    const text = prompt.messages.map((message) => message.content).join('\n');
    expect(text).toContain('Established facts');
    expect(text).not.toContain('Memory notes:');
  });
});
