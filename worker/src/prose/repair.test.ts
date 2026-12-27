import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import { exec, makeTestEnv, one } from '../test/harness';
import { encryptKey } from '../../../src/lib/crypto';
import { inspectReply, lastViolationSteer, maybeGuardProse, repairReply } from './repair';
import { loadSceneSetup } from '../scene';
import { swipeMessage } from '../messages';
import { claimProse, failStaleProse, pendingProse, setProseStatus, SWEEP_AFTER_MS } from './state';
import { proseStatusRoute } from '../api/prose';
import { listMessages } from '../api/chat';
import { DEFAULT_CRAFT, DEFAULT_SCENE_SETUP, type Craft } from '../../../src/lib/scene/setup';
import type { GuardViolation } from '../../../src/lib/prose/guard';

/**
 * The repair pass, end to end against the real migrations and a stubbed provider.
 *
 * The two contracts that matter: a good repair is added as an INACTIVE version for auto
 * mode, and a repair that paraphrases the dialogue is rejected rather than written. The
 * second is the one that protects what the reader already liked.
 */

const TOKEN = 'test-token';

/** Five fragments in ten narration sentences — past the dynamic rhythm's ceiling. */
const CHOPPY_REPLY = [
  'Hand over hers.',
  'Watching her blush.',
  'The room was quiet for a long moment while neither of them spoke at all.',
  'Rain kept ticking against the window behind her through the whole quiet.',
  'Still nothing.',
  'He waited by the door with his coat still on and his hat in his hands.',
  'No reply.',
  'The kettle clicked off in the kitchen and nobody moved to make tea.',
  'Just silence.',
  'She pulled the blanket higher around her shoulders and stared at the wall.',
].join(' ');

function seedChat(db: Database, id = 'chat-1'): string {
  const now = Date.now();
  exec(
    db,
    `INSERT INTO chats (id, character_id, persona_id, title, preset_id, window_start_seq,
                        session_id, created_at, updated_at)
     VALUES (?, NULL, NULL, 't', NULL, 0, ?, ?, ?)`,
    id,
    `session-${id}`,
    now,
    now,
  );
  return id;
}

function seedMessage(db: Database, chatId: string, id: string, content: string): string {
  exec(
    db,
    `INSERT INTO messages (id, chat_id, parent_id, role, content, content_tokens, active, created_at)
     VALUES (?, ?, NULL, 'assistant', ?, 1, 1, ?)`,
    id,
    chatId,
    content,
    Date.now(),
  );
  return id;
}

async function configured(): Promise<{ env: Env; db: Database }> {
  const { env, db } = makeTestEnv({ extra: { TESSERA_TOKEN: TOKEN } });
  const now = Date.now();
  for (const [key, value] of [
    ['provider', 'kenari'],
    ['model', 'glm-5.3-flash'],
    ['cheapProvider', 'kenari'],
    ['cheapModel', 'glm-5.3-flash'],
  ]) {
    exec(
      db,
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
      key,
      value,
      now,
    );
  }
  const { enc, iv } = await encryptKey('sk-test', TOKEN);
  exec(
    db,
    'INSERT INTO provider_keys (provider, key_enc, iv, updated_at) VALUES (?, ?, ?, ?)',
    'kenari',
    new Uint8Array(enc),
    new Uint8Array(iv),
    now,
  );
  return { env, db };
}

/** Runs `body` with `fetch` replaced by one buffered answer, returning what was sent. */
async function withReply<T>(
  content: string,
  body: (sent: Array<Record<string, unknown>>) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const sent: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }),
      { headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  try {
    return await body(sent);
  } finally {
    globalThis.fetch = original;
  }
}

function useSetup(
  db: Database,
  chatId: string,
  proseGuard: 'off' | 'button' | 'auto',
  responseLength: Craft['responseLength'] = 5,
  dialogueFrequency: Craft['dialogueFrequency'] = 'often',
  rhythm: Craft['rhythm'] = 'dynamic',
): void {
  exec(
    db,
    'INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, ?)',
    chatId,
    JSON.stringify({
      ...DEFAULT_SCENE_SETUP,
      proseGuard,
      craft: { ...DEFAULT_CRAFT, responseLength, dialogueFrequency, rhythm },
    }),
    Date.now(),
  );
}

function statusOf(db: Database, messageId: string): string | null {
  const row = one<{ prose_status: string | null }>(
    db,
    'SELECT prose_status FROM messages WHERE id = ?',
    messageId,
  );
  return row?.prose_status ?? null;
}

describe('inspectReply and the status lock', () => {
  test('reports violations without writing a status or a version', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button');
    const messageId = seedMessage(db, chatId, 'm5', 'Her jaw works. "You asked." She waits.');

    const inspection = await inspectReply(env, chatId, messageId);

    expect(inspection.violations.length).toBeGreaterThan(0);
    expect(inspection.target.id).toBe(messageId);
    // Inspection is a read. The status is written by the turn, not by the inspection, so a
    // caller that only wants the violations cannot leave a claim behind.
    expect(statusOf(db, messageId)).toBeNull();
    const count = one<{ n: number }>(
      db,
      'SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?',
      chatId,
    );
    expect(count?.n).toBe(1);
  });

  test('claims once; a stale repairing claim is reclaimable', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    const messageId = seedMessage(db, chatId, 'm6', 'She sets the mug down. "You asked."');
    await setProseStatus(env, messageId, 'queued', []);

    expect(await claimProse(env, messageId, ['queued'])).toBe(true);
    expect(statusOf(db, messageId)).toBe('repairing');
    // Fresh claim: the second caller loses and spends nothing.
    expect(await claimProse(env, messageId, ['queued'])).toBe(false);

    // A worker that was evicted leaves the row `repairing`. After the stale window another
    // caller must be able to take it, or the reader waits forever.
    exec(
      db,
      'UPDATE messages SET prose_updated_at = ? WHERE id = ?',
      Date.now() - 200_000,
      messageId,
    );
    expect(await claimProse(env, messageId, ['queued'])).toBe(true);

    expect(await pendingProse(env, chatId)).toHaveLength(1);
    await setProseStatus(env, messageId, 'done', []);
    expect(await pendingProse(env, chatId)).toHaveLength(0);

    // An evicted auto worker can leave a `queued` row with nothing scheduled. After the
    // stale window the button must be able to take it, or it waits on a job that is gone.
    await setProseStatus(env, messageId, 'queued', []);
    exec(
      db,
      'UPDATE messages SET prose_updated_at = ? WHERE id = ?',
      Date.now() - 200_000,
      messageId,
    );
    expect(await claimProse(env, messageId, ['issues', 'failed', null])).toBe(true);
  });

  test('auto claims queued, then records done and adds the version inactive', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto');
    const messageId = seedMessage(db, chatId, 'm7', 'Her jaw works. "You asked." She waits.');

    const inspection = await inspectReply(env, chatId, messageId);
    expect(inspection.violations.length).toBeGreaterThan(0);
    await setProseStatus(env, messageId, 'queued', inspection.violations);

    await withReply('She looks at the door. "You asked." The room is quiet.', async () => {
      await maybeGuardProse(env, chatId, messageId, inspection);
    });

    expect(statusOf(db, messageId)).toBe('done');
    const versions = db
      .query('SELECT source, active FROM messages WHERE chat_id = ? AND id != ?')
      .all(chatId, messageId) as Array<{ source: string | null; active: number }>;
    expect(versions).toHaveLength(1);
    expect(versions[0].source).toBe('prose');
    expect(versions[0].active).toBe(0);
  });

  test('discards a repair when the reply changed during the model call', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button');
    const messageId = seedMessage(db, chatId, 'm8', 'Her jaw works. "You asked." She waits.');
    const inspection = await inspectReply(env, chatId, messageId);
    await setProseStatus(env, messageId, 'issues', inspection.violations);

    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      // The reader edits while the cheap model is working. The correction is now a
      // correction of text that is no longer on screen.
      exec(db, 'UPDATE messages SET content = ? WHERE id = ?', 'A different reply entirely.', messageId);
      return new Response(
        JSON.stringify({
          choices: [
            { message: { content: 'She looks at the door. "You asked." The room is quiet.' } },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    try {
      const result = await repairReply(env, chatId, messageId, { activate: false }, inspection);
      expect(result.discarded).toBe(true);
      expect(result.id).toBeUndefined();
    } finally {
      globalThis.fetch = original;
    }

    expect(statusOf(db, messageId)).toBeNull();
    const count = one<{ n: number }>(
      db,
      'SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?',
      chatId,
    );
    expect(count?.n).toBe(1);
  });

  test('the length setting flags the paragraph count, not the fill', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 2);
    const messageId = seedMessage(db, chatId, 'm10', 'One beat.\n\nTwo beats.');

    const two = await inspectReply(env, chatId, messageId);
    expect(two.violations.some((violation) => violation.kind === 'length')).toBe(false);

    // Three paragraphs under "at most two" is the exact case the old ceiling (3) let
    // through. The reply can still be long; only the count is the setting's business.
    exec(
      db,
      'UPDATE messages SET content = ? WHERE id = ?',
      'One beat, with a longer paragraph that carries its own detail.\n\nTwo beats, also longer.\n\nThree beats.',
      messageId,
    );
    const three = await inspectReply(env, chatId, messageId);
    const length = three.violations.find((violation) => violation.kind === 'length');
    expect(length?.detail).toContain('ceiling of 2');
  });

  test('short flags six paragraphs and accepts five', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 5);
    const messageId = seedMessage(db, chatId, 'm12', 'One.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.');
    expect(
      (await inspectReply(env, chatId, messageId)).violations.some(
        (violation) => violation.kind === 'length',
      ),
    ).toBe(false);

    exec(
      db,
      'UPDATE messages SET content = ? WHERE id = ?',
      'One.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.\n\nSix.',
      messageId,
    );
    const six = await inspectReply(env, chatId, messageId);
    expect(six.violations.some((violation) => violation.kind === 'length')).toBe(true);
  });

  test('the transcript carries prose only for inspected rows', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    const messageId = seedMessage(db, chatId, 'm9', 'She sets the mug down. "You asked."');
    const url = new URL(`http://local/api/chats/${chatId}/messages`);

    const before = (await (await listMessages(env, chatId, url)).json()) as {
      messages: Array<{ id: string; prose?: unknown }>;
    };
    expect(before.messages).toHaveLength(1);
    expect('prose' in before.messages[0]).toBe(false);

    await setProseStatus(env, messageId, 'issues', [
      { kind: 'banned', detail: 'stocked beat: "jaw works"', snippet: 'jaw works' },
    ]);

    const after = (await (await listMessages(env, chatId, url)).json()) as {
      messages: Array<{
        id: string;
        prose?: { status: string; count: number; violations?: GuardViolation[] };
      }>;
    };
    // Details ride along: a flag-only finding ("58% dialogue…") explains itself in
    // the transcript note, where before there was only the count.
    expect(after.messages[0].prose).toEqual({
      status: 'issues',
      count: 1,
      violations: [{ kind: 'banned', detail: 'stocked beat: "jaw works"', snippet: 'jaw works' }],
    });
  });
});

describe('stale repairs and the status poll', () => {
  test('pendingProse ignores rows that left the visible path', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    const visible = seedMessage(db, chatId, 'v1', 'She sets the mug down. "You asked."');
    const hidden = seedMessage(db, chatId, 'v2', 'She sets the mug down. "You asked."');
    const removed = seedMessage(db, chatId, 'v3', 'She sets the mug down. "You asked."');
    await setProseStatus(env, visible, 'repairing', []);
    await setProseStatus(env, hidden, 'queued', []);
    await setProseStatus(env, removed, 'queued', []);
    exec(db, 'UPDATE messages SET active = 0 WHERE id = ?', hidden);
    exec(db, 'UPDATE messages SET deleted = 1 WHERE id = ?', removed);

    // A hidden orphan used to hold the whole chat's poll open past the client's cap,
    // so every later repair spun until a manual reload showed the finished versions.
    expect(await pendingProse(env, chatId)).toEqual([
      { messageId: visible, status: 'repairing' },
    ]);
  });

  test('failStaleProse fails only rows past the sweep window', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    const stale = seedMessage(db, chatId, 's1', 'She sets the mug down. "You asked."');
    const fresh = seedMessage(db, chatId, 's2', 'She sets the mug down. "You asked."');
    const settled = seedMessage(db, chatId, 's3', 'She sets the mug down. "You asked."');
    await setProseStatus(env, stale, 'queued', []);
    await setProseStatus(env, fresh, 'repairing', []);
    await setProseStatus(env, settled, 'done', []);
    exec(
      db,
      'UPDATE messages SET prose_updated_at = ? WHERE id = ?',
      Date.now() - SWEEP_AFTER_MS - 1000,
      stale,
    );

    expect(await failStaleProse(env, chatId)).toBe(1);
    expect(statusOf(db, stale)).toBe('failed');
    expect(statusOf(db, fresh)).toBe('repairing');
    expect(statusOf(db, settled)).toBe('done');
    const row = one<{ prose_error: string | null }>(
      db,
      'SELECT prose_error FROM messages WHERE id = ?',
      stale,
    );
    expect(row?.prose_error).toContain('went away');
  });

  test('the status poll sweeps a dead worker before answering', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    const messageId = seedMessage(db, chatId, 's4', 'She sets the mug down. "You asked."');
    await setProseStatus(env, messageId, 'queued', []);
    exec(
      db,
      'UPDATE messages SET prose_updated_at = ? WHERE id = ?',
      Date.now() - SWEEP_AFTER_MS - 1000,
      messageId,
    );

    const response = await proseStatusRoute(
      env,
      new URL(`http://local/api/prose/status?chatId=${chatId}`),
    );
    const body = (await response.json()) as { pending: unknown[] };

    expect(body.pending).toEqual([]);
    expect(statusOf(db, messageId)).toBe('failed');
  });

  test('auto forgets a row that left the visible path instead of repairing it', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto');
    const messageId = seedMessage(db, chatId, 's5', 'Her jaw works. "You asked." She waits.');
    const inspection = await inspectReply(env, chatId, messageId);
    expect(inspection.violations.length).toBeGreaterThan(0);
    await setProseStatus(env, messageId, 'queued', inspection.violations);
    // The reader regenerated while the job was queued: the row is now a hidden swipe.
    exec(db, 'UPDATE messages SET active = 0 WHERE id = ?', messageId);

    await withReply(
      'She looks at the door. "You asked." The room is quiet.',
      async (sent) => {
        await maybeGuardProse(env, chatId, messageId, inspection);
        expect(sent).toHaveLength(0);
      },
    );

    expect(statusOf(db, messageId)).toBeNull();
  });
});

describe('repairReply', () => {
  test('a fragment finding reaches the repair prompt as a join instruction', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button', 5, 'often');
    const messageId = seedMessage(db, chatId, 'm-frag3', CHOPPY_REPLY);
    const joined = [
      'She keeps her hand over his and watches the colour rise in her face.',
      'The room was quiet for a long moment while neither of them spoke at all.',
      'Rain kept ticking against the window behind her through the whole quiet.',
      'He waited by the door with his coat still on and his hat in his hands.',
      'The kettle clicked off in the kitchen and nobody moved to make tea.',
      'She pulled the blanket higher around her shoulders and stared at the wall.',
    ].join(' ');

    await withReply(joined, async (sent) => {
      const result = await repairReply(env, chatId, messageId, { activate: false });
      expect(result.violations.some((violation) => violation.kind === 'fragments')).toBe(true);
      expect(result.id).toBeString();
      const body = sent[0] as { messages: Array<{ role: string; content: string }> };
      expect(body.messages[0].content).toContain('Join fragments into complete sentences');
    });
  });
  test('adds the corrected narration as an inactive version and leaves the dialogue alone', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    exec(
      db,
      'INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, ?)',
      chatId,
      JSON.stringify({
        ...DEFAULT_SCENE_SETUP,
        proseGuard: 'button',
        craft: { ...DEFAULT_CRAFT, responseLength: 5 },
      }),
      Date.now(),
    );
    const messageId = seedMessage(db, chatId, 'm1', 'Her jaw works. "You asked." She waits.');

    await withReply('She looks at the door. "You asked." The room is quiet.', async (sent) => {
      const result = await repairReply(env, chatId, messageId, { activate: false });
      expect(result.violations.some((violation) => violation.kind === 'banned')).toBe(true);
      expect(result.id).toBeString();

      const body = sent[0] as { messages: Array<{ role: string; content: string }> };
      expect(body.messages[0].content).toContain('Rewrite ONLY the narration');
      expect(body.messages[1].content).toContain('Her jaw works. "You asked."');
    });

    const rows = db
      .query(
        `SELECT content, source, active FROM messages
          WHERE chat_id = ? AND id != ? ORDER BY created_at`,
      )
      .all(chatId, messageId) as Array<{ content: string; source: string | null; active: number }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toBe('She looks at the door. "You asked." The room is quiet.');
    expect(rows[0].source).toBe('prose');
    expect(rows[0].active).toBe(0);
  });

  test('accepts a short reply repaired into a paragraph', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    exec(
      db,
      'INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, ?)',
      chatId,
      JSON.stringify({ ...DEFAULT_SCENE_SETUP, proseGuard: 'button' }),
      Date.now(),
    );
    const messageId = seedMessage(db, chatId, 'm4', 'Her jaw works. "Okay."');
    // 34 chars in, ~400 out: over the ratio, under the floor. The correction is longer
    // because the input was a fragment; that is not the expansion the ratio is for.
    const repaired = 'She looks at the door. ' + 'The room stays quiet. '.repeat(16) + '"Okay."';

    await withReply(repaired, async () => {
      const result = await repairReply(env, chatId, messageId, { activate: false });
      expect(result.id).toBeString();
    });
  });

  test('a mixed failure counts rewritable problems, not flagged ones', async () => {
    // The live shape that read as "3 of 3": one rewritable finding plus dialogue
    // findings that persist through every rewrite by design. The message must say
    // which is which, or every retry reads as total failure.
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button', 5, 'silent');
    const messageId = seedMessage(db, chatId, 'm26', 'Her jaw works. "Hi." "Bye." She waits.');

    await withReply('Her jaw works. "Hi." "Bye." She waits outside.', async () => {
      await expect(repairReply(env, chatId, messageId, { activate: false })).rejects.toThrow(
        'the repair left 1 of 1 rewritable problem (1 flagged, not rewritten); it was not applied',
      );
    });
  });

  test('a failure with no flagged findings keeps the plain count', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button', 5, 'often');
    const messageId = seedMessage(db, chatId, 'm27', 'Her jaw works. "Hi." She waits.');

    await withReply('Her jaw works. "Hi." She waits outside.', async () => {
      await expect(repairReply(env, chatId, messageId, { activate: false })).rejects.toThrow(
        'the repair left 1 of 1 problems; it was not applied',
      );
    });
  });

  test('rejects a repair that paraphrases the dialogue', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    exec(
      db,
      'INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, ?)',
      chatId,
      JSON.stringify({ ...DEFAULT_SCENE_SETUP, proseGuard: 'button' }),
      Date.now(),
    );
    const messageId = seedMessage(db, chatId, 'm2', 'Her jaw works. "You asked."');

    await withReply('She looks away. "You wanted this."', async () => {
      await expect(
        repairReply(env, chatId, messageId, { activate: false }),
      ).rejects.toThrow('dialogue');
    });

    const count = db
      .query('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?')
      .get(chatId) as { n: number };
    expect(count.n).toBe(1);
  });

  test('rewrites a clean reply when the reader asks for a polish', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button');
    const messageId = seedMessage(
      db,
      chatId,
      'm13',
      'She sets the mug down. "You asked." The room is quiet.',
    );
    const inspection = await inspectReply(env, chatId, messageId);
    expect(inspection.violations).toHaveLength(0);

    await withReply(
      'She sets the mug down, the handle turned toward him. "You asked." The room keeps its quiet.',
      async (sent) => {
        const result = await repairReply(
          env,
          chatId,
          messageId,
          { activate: true, polish: true },
          inspection,
        );
        expect(result.id).toBeString();
        expect(result.violations).toEqual([]);

        const body = sent[0] as { messages: Array<{ role: string; content: string }> };
        expect(body.messages[0].content).toContain('reader marked this reply as flat');
      },
    );

    const versions = db
      .query('SELECT source, active FROM messages WHERE chat_id = ? AND id != ?')
      .all(chatId, messageId) as Array<{ source: string | null; active: number }>;
    expect(versions).toHaveLength(1);
    expect(versions[0].source).toBe('prose');
    expect(versions[0].active).toBe(1);
  });

  test('a length-only repair merges paragraphs without a model call', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 2);
    const messageId = seedMessage(
      db,
      chatId,
      'm14',
      'One beat here.\n\nTwo beats here.\n\nThree beats here.',
    );

    const original = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error('a paragraph count must not need the model');
    }) as unknown as typeof fetch;

    try {
      const result = await repairReply(env, chatId, messageId, { activate: false });
      expect(result.id).toBeString();
      expect(result.violations.some((violation) => violation.kind === 'length')).toBe(true);
    } finally {
      globalThis.fetch = original;
    }

    const repaired = one<{ content: string }>(
      db,
      'SELECT content FROM messages WHERE chat_id = ? AND source = ?',
      chatId,
      'prose',
    );
    expect(repaired).not.toBeNull();
    const paragraphs = repaired!.content.split(/\n\s*\n/).filter((part) => part.trim().length > 0);
    expect(paragraphs).toHaveLength(2);
    // The words are unchanged; the smallest pair is joined first, so the first two
    // paragraphs fuse and the last stands alone.
    expect(repaired!.content).toContain('One beat here. Two beats here.');
  });

  test('auto shows a length-only merge immediately and keeps the original as a swipe', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 2);
    const messageId = seedMessage(
      db,
      chatId,
      'm15',
      'One beat here.\n\nTwo beats here.\n\nThree beats here.',
    );
    const inspection = await inspectReply(env, chatId, messageId);
    expect(inspection.violations.map((violation) => violation.kind)).toEqual(['length']);
    await setProseStatus(env, messageId, 'queued', inspection.violations);

    const original = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error('a paragraph count must not need the model');
    }) as unknown as typeof fetch;
    try {
      await maybeGuardProse(env, chatId, messageId, inspection);
    } finally {
      globalThis.fetch = original;
    }

    expect(statusOf(db, messageId)).toBe('done');
    const versions = db
      .query('SELECT id, source, active FROM messages WHERE chat_id = ?')
      .all(chatId) as Array<{ id: string; source: string | null; active: number }>;
    const originalRow = versions.find((row) => row.id === messageId);
    const repaired = versions.find((row) => row.source === 'prose');
    expect(originalRow?.active).toBe(0);
    expect(repaired?.active).toBe(1);
  });

  test('a length-only merge that would build a wall falls back to the model', async () => {    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 2);
    // Three paragraphs where the last two are long: merging lands over the cap, so the
    // merge refuses and the model call happens instead.
    const longA = `${'narration beat. '.repeat(24)}\n\n`;
    const longB = 'narration closer. '.repeat(30);
    const messageId = seedMessage(
      db,
      chatId,
      'm16',
      `One beat here. "Line."\n\n${longA}${longB}`,
    );

    // The model keeps every word but re-breaks the text into two short paragraphs —
    // what a correction that shortens looks like next to a refused merge.
    await withReply(`One beat here. "Line."\n\n${'narration beat. '.repeat(20)}`, async () => {
      const result = await repairReply(env, chatId, messageId, { activate: false });
      expect(result.id).toBeString();
    });

    const repaired = one<{ content: string }>(
      db,
      'SELECT content FROM messages WHERE chat_id = ? AND source = ?',
      chatId,
      'prose',
    );
    expect(repaired).not.toBeNull();
    const paragraphs = repaired!.content.split(/\n\s*\n/).filter((part) => part.trim().length > 0);
    expect(paragraphs).toHaveLength(2);
    for (const paragraph of paragraphs) {
      expect(paragraph.length).toBeLessThanOrEqual(700);
    }
  });

  test('a length-only merge never touches a phone-message block', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 2);
    // The measured failure shape from the audit: three prose paragraphs plus a texting
    // block, ceiling 2. The merge must fuse only prose paragraphs and leave the block
    // alone — joining it moved its first line off the line start and the dialogue gate
    // rejected the result as changed dialogue.
    const messageId = seedMessage(
      db,
      chatId,
      'm17',
      'She stares at the phone.\n\nShe types anyway.\n\nShe pockets it and leaves.\n\n**syd**: wait\n**syd**: WHAT',
    );

    const original = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error('a paragraph count must not need the model');
    }) as unknown as typeof fetch;

    try {
      const result = await repairReply(env, chatId, messageId, { activate: true });
      expect(result.id).toBeString();
    } finally {
      globalThis.fetch = original;
    }

    const repaired = one<{ content: string }>(
      db,
      'SELECT content FROM messages WHERE chat_id = ? AND source = ?',
      chatId,
      'prose',
    );
    expect(repaired).not.toBeNull();
    const paragraphs = repaired!.content.split(/\n\s*\n/).filter((part) => part.trim().length > 0);
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[1]).toBe('**syd**: wait\n**syd**: WHAT');
    expect(repaired!.content).toContain('She stares at the phone. She types anyway.');
  });

  test('does nothing when the reply has no violations', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    exec(
      db,
      'INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, ?)',
      chatId,
      JSON.stringify({ ...DEFAULT_SCENE_SETUP, proseGuard: 'button' }),
      Date.now(),
    );
    const messageId = seedMessage(db, chatId, 'm3', 'She sets the mug down. "You asked."');

    const result = await repairReply(env, chatId, messageId, { activate: false });
    expect(result.violations).toEqual([]);
    expect(result.id).toBeUndefined();
  });
});

describe('dialogueShare', () => {
  const speech = '"We should leave before the tide turns and the road floods behind us." ';

  test('a silent chat flags a talky reply by spoken-line count, not share', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 5, 'silent');
    // Twelve quoted lines in one reply: a share ceiling can be diluted by long
    // narration until three speeches pass as "silent"; a whole-response line
    // count cannot. Silent allows one.
    const messageId = seedMessage(db, chatId, 'm20', `She looks up.\n\n${speech.repeat(12).trim()}`);

    const inspection = await inspectReply(env, chatId, messageId);
    const lines = inspection.violations.find((violation) => violation.kind === 'dialogueLines');
    expect(lines?.detail).toBe('12 spoken lines in one reply against a ceiling of 1');
    expect(
      inspection.violations.some((violation) => violation.kind === 'dialogueShare'),
    ).toBe(false);
    expect(inspection.violations.some((violation) => violation.kind === 'length')).toBe(false);
  });

  test('inspect flags fragment collapse under the dynamic rhythm', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button', 5, 'often');
    const messageId = seedMessage(db, chatId, 'm-frag', CHOPPY_REPLY);

    const inspection = await inspectReply(env, chatId, messageId);
    const fragments = inspection.violations.find((violation) => violation.kind === 'fragments');
    expect(fragments?.detail).toBe('5 of 10 narration sentences are fragments (≤3 words)');
  });

  test('the percussive rhythm permits the same fragments unflagged', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button', 5, 'often', 'percussive');
    const messageId = seedMessage(db, chatId, 'm-frag2', CHOPPY_REPLY);

    const inspection = await inspectReply(env, chatId, messageId);
    expect(inspection.violations.some((violation) => violation.kind === 'fragments')).toBe(false);
  });

  test('inspect flags an opening-shape habit from the seeded history', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button', 5, 'often');
    seedMessage(db, chatId, 'm23a', 'The cushion stays put. "Fine."');
    seedMessage(db, chatId, 'm23b', 'The tap squeaks off. "Fine."');
    seedMessage(db, chatId, 'm23c', 'The chopsticks point down. "Fine."');
    seedMessage(db, chatId, 'm23d', 'The kettle ticks on. "Fine."');
    const messageId = seedMessage(
      db,
      chatId,
      'm23e',
      'The glass sweats in her hand. "Fine." She waits.',
    );

    const inspection = await inspectReply(env, chatId, messageId);
    const shape = inspection.violations.find((violation) => violation.kind === 'openerShape');
    expect(shape?.detail).toBe('opens with "The …" like 4 of the last 4 replies');
  });

  test('a shape-only repair re-opens the reply in a different shape', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 5, 'often');
    seedMessage(db, chatId, 'm24a', 'The cushion stays put. "Fine."');
    seedMessage(db, chatId, 'm24b', 'The tap squeaks off. "Fine."');
    seedMessage(db, chatId, 'm24c', 'The chopsticks point down. "Fine."');
    seedMessage(db, chatId, 'm24d', 'The kettle ticks on. "Fine."');
    const messageId = seedMessage(
      db,
      chatId,
      'm24e',
      'The glass sweats in her hand. "Fine." She waits.',
    );
    const inspection = await inspectReply(env, chatId, messageId);
    expect(inspection.violations.some((violation) => violation.kind === 'openerShape')).toBe(true);

    await withReply('She sets the glass down. "Fine." She waits by the sink.', async (sent) => {
      const result = await repairReply(env, chatId, messageId, { activate: false }, inspection);
      expect(sent).toHaveLength(1);
      expect(result.id).toBeString();
    });
  });

  test('ellipsis-led speech is flagged as issues without spending a call', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 5, 'silent');
    const messageId = seedMessage(
      db,
      chatId,
      'm25',
      'She shrugs. "...Fine, we leave." The rain ticks. "...Now, please." She turns away.',
    );
    const inspection = await inspectReply(env, chatId, messageId);
    expect(
      inspection.violations.some((violation) => violation.kind === 'dialogueOpener'),
    ).toBe(true);
    await setProseStatus(env, messageId, 'queued', inspection.violations);

    await withReply('unused', async (sent) => {
      await maybeGuardProse(env, chatId, messageId, inspection);
      expect(sent).toHaveLength(0);
    });
    expect(statusOf(db, messageId)).toBe('issues');
  });

  test('auto records dialogue-only findings as issues without spending a call', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 5, 'silent');
    const messageId = seedMessage(db, chatId, 'm21', `She looks up.\n\n${speech.repeat(12).trim()}`);
    const inspection = await inspectReply(env, chatId, messageId);
    await setProseStatus(env, messageId, 'queued', inspection.violations);

    await withReply('unused', async (sent) => {
      await maybeGuardProse(env, chatId, messageId, inspection);
      expect(sent).toHaveLength(0);
    });
    expect(statusOf(db, messageId)).toBe('issues');
  });

  test('a repair carries the target state snapshot onto the new row', async () => {
    for (const activate of [true, false]) {
      const { env, db } = await configured();
      const chatId = seedChat(db);
      useSetup(db, chatId, 'button', 2);
      const messageId = seedMessage(
        db,
        chatId,
        `m30${activate ? 'a' : 'b'}`,
        'One beat here. "Line."\n\nTwo beats now.\n\nThree beats done.',
      );
      exec(db, 'UPDATE messages SET state_json = ? WHERE id = ?', '{"location":"Dockside"}', messageId);

      // Length-only: a paragraph count must not need the model, on either branch.
      const original = globalThis.fetch;
      globalThis.fetch = (() => {
        throw new Error('a paragraph count must not need the model');
      }) as unknown as typeof fetch;
      try {
        const result = await repairReply(env, chatId, messageId, { activate });
        expect(result.id).toBeString();
      } finally {
        globalThis.fetch = original;
      }

      // Without the copy the row inherits the snapshot from before the turn, so the
      // scene line under 2/2 reads as the previous scene instead of this one.
      const repaired = one<{ state_json: string | null; active: number }>(
        db,
        'SELECT state_json, active FROM messages WHERE chat_id = ? AND source = ?',
        chatId,
        'prose',
      );
      expect(repaired?.state_json).toBe('{"location":"Dockside"}');
      expect(repaired?.active).toBe(activate ? 1 : 0);
    }
  });

  test('a mixed finding still repairs the fixable half', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'auto', 5, 'silent');
    const messageId = seedMessage(
      db,
      chatId,
      'm22',
      `Her jaw works.\n\n${speech.repeat(12).trim()}`,
    );

    await withReply(`She looks away.\n\n${speech.repeat(12).trim()}`, async (sent) => {
      const result = await repairReply(env, chatId, messageId, { activate: false });
      expect(sent).toHaveLength(1);
      expect(result.id).toBeString();
      expect(result.noFixable).toBeUndefined();
    });
  });
});

describe('learn from accepted repairs, next-turn steer, auto-apply', () => {
  test('an activated repair learns the stock beat it removed', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button', 5, 'often');
    const messageId = seedMessage(
      db,
      chatId,
      'm-learn',
      'Her jaw works. "You asked." She waits by the door for an answer.',
    );

    await withReply(
      'She looks at the door. "You asked." She waits by the door for an answer.',
      async () => {
        const result = await repairReply(env, chatId, messageId, { activate: true });
        expect(result.id).toBeString();
      },
    );

    expect((await loadSceneSetup(env, chatId)).proseBans).toContain('jaw works');
  });

  test('swiping to a repaired version learns it; the repair alone does not', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button', 5, 'often');
    const messageId = seedMessage(
      db,
      chatId,
      'm-swipe',
      'Her jaw works. "You asked." She waits by the door for an answer.',
    );

    await withReply(
      'She looks at the door. "You asked." She waits by the door for an answer.',
      async () => {
        await repairReply(env, chatId, messageId, { activate: false });
      },
    );
    expect((await loadSceneSetup(env, chatId)).proseBans).not.toContain('jaw works');

    const res = await swipeMessage(
      env,
      new Request('http://test/swipe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId, id: messageId, direction: 'next' }),
      }),
    );
    expect(res.status).toBe(200);
    expect((await loadSceneSetup(env, chatId)).proseBans).toContain('jaw works');
  });

  test('lastViolationSteer names the last reply findings, and stays silent when clean or off', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    useSetup(db, chatId, 'button', 5, 'often');
    seedMessage(db, chatId, 'm-steer', CHOPPY_REPLY);
    const steer = await lastViolationSteer(env, chatId);
    expect(steer).toContain('5 of 10 narration sentences are fragments');
    expect(steer).toContain('do not acknowledge this note');

    const cleanId = seedChat(db, 'chat-clean');
    useSetup(db, cleanId, 'button', 5, 'often');
    seedMessage(
      db,
      cleanId,
      'm-clean',
      'She sets the mug down on the counter and looks toward the window at the rain.',
    );
    expect(await lastViolationSteer(env, cleanId)).toBe('');

    const offId = seedChat(db, 'chat-off');
    useSetup(db, offId, 'off', 5, 'often');
    seedMessage(db, offId, 'm-off', CHOPPY_REPLY);
    expect(await lastViolationSteer(env, offId)).toBe('');
  });

  test('auto-apply makes the repaired version active', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db);
    exec(
      db,
      'INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, ?)',
      chatId,
      JSON.stringify({
        ...DEFAULT_SCENE_SETUP,
        proseGuard: 'auto',
        proseGuardApply: true,
        craft: { ...DEFAULT_CRAFT, responseLength: 5 },
      }),
      Date.now(),
    );
    const messageId = seedMessage(
      db,
      chatId,
      'm-apply',
      'Her jaw works. "You asked." She waits by the door for an answer.',
    );
    const inspection = await inspectReply(env, chatId, messageId);
    await setProseStatus(env, messageId, 'queued', inspection.violations);

    await withReply(
      'She looks at the door. "You asked." She waits by the door for an answer.',
      async (sent) => {
        await maybeGuardProse(env, chatId, messageId, inspection);
        expect(sent).toHaveLength(1);
      },
    );

    const rows = db
      .query(
        `SELECT source, active FROM messages WHERE chat_id = ? AND id != ? ORDER BY created_at`,
      )
      .all(chatId, messageId) as Array<{ source: string | null; active: number }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe('prose');
    expect(rows[0].active).toBe(1);
  });
});

describe('prompt-list presets (Freaky Frankenstein)', () => {
  const FF_PRESET_CONFIG = {
    prompts: [
      {
        identifier: 'main',
        name: 'Main Prompt',
        role: 'system',
        content: '<sys>GM</sys>',
        systemPrompt: true,
        injectionPosition: 0,
        injectionDepth: 4,
        injectionOrder: 100,
        marker: false,
      },
    ],
    promptOrder: [{ identifier: 'main', enabled: true }],
    proseBans: ['velvet thunder'],
    maxTokens: 1024,
    contextSize: 16384,
  };

  function attachFFPreset(db: Database, chatId: string): void {
    exec(
      db,
      `INSERT INTO presets (id, name, knobs_json, config_json, created_at, updated_at)
       VALUES ('preset-ff', 'FF', '{}', ?, 0, 0)
       ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json`,
      JSON.stringify(FF_PRESET_CONFIG),
    );
    exec(db, 'UPDATE chats SET preset_id = ? WHERE id = ?', 'preset-ff', chatId);
  }

  const MACHINE_BLOCK = [
    '<!-- GFX_START -->',
    '<internal_states>',
    '<details>',
    '  <summary>🎬 INTERNAL STATES</summary>',
    '  - <b>Ada</b> | One.',
    '  - <b>Ada</b> | Two.',
    '  - <b>Ada</b> | Three.',
    '</details>',
    '</internal_states>',
    '<!-- GFX_END -->',
  ].join('\n');

  test('applies the preset prose bans, skips craft ceilings and ignores the machine block', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db, 'chat-ff');
    attachFFPreset(db, chatId);
    // responseLength 1 / silent would reject this reply for length and dialogue lines
    // if Tessera's own craft ceilings were applied while FF is running.
    useSetup(db, chatId, 'button', 1, 'silent', 'dynamic');
    const messageId = seedMessage(
      db,
      chatId,
      'm-ff',
      [
        'Velvet thunder rolled over the roof.',
        '',
        '"One," she said.',
        '',
        '"Two," she said.',
        '',
        '"Three," she said.',
        '',
        MACHINE_BLOCK,
      ].join('\n'),
    );

    const inspection = await inspectReply(env, chatId, messageId);
    expect(inspection.violations.map((v) => v.kind)).toEqual(['banned']);
    expect(inspection.violations[0].detail).toContain('velvet thunder');
    expect(inspection.violations.some((v) => v.snippet.includes('INTERNAL STATES'))).toBe(false);
  });

  test('without a prompt-list preset the same reply trips the craft ceilings and has no preset bans', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db, 'chat-no-ff');
    useSetup(db, chatId, 'button', 1, 'silent', 'dynamic');
    const messageId = seedMessage(
      db,
      chatId,
      'm-no-ff',
      [
        'Velvet thunder rolled over the roof.',
        '',
        '"One," she said.',
        '',
        '"Two," she said.',
        '',
        '"Three," she said.',
      ].join('\n'),
    );

    const inspection = await inspectReply(env, chatId, messageId);
    const kinds = inspection.violations.map((v) => v.kind);
    expect(kinds).toContain('length');
    expect(kinds).toContain('dialogueLines');
    expect(kinds).not.toContain('banned');
  });

  test('repair sends only prose and restores the machine block verbatim', async () => {
    const { env, db } = await configured();
    const chatId = seedChat(db, 'chat-ff-repair');
    attachFFPreset(db, chatId);
    useSetup(db, chatId, 'button', 5, 'often', 'dynamic');
    const original = `Her jaw works. "You asked." She waits by the door.\n\n${MACHINE_BLOCK}`;
    const messageId = seedMessage(db, chatId, 'm-ff-repair', original);

    await withReply(
      'She sets the knife down and looks at the door. "You asked." She waits by the door.',
      async (sent) => {
        const result = await repairReply(env, chatId, messageId, { activate: false });
        expect(result.repaired).toBeDefined();
        expect(result.repaired!.startsWith('She sets the knife down')).toBe(true);
        expect(result.repaired!.endsWith(MACHINE_BLOCK)).toBe(true);
        // The repair model never sees the machine block.
        expect(JSON.stringify(sent)).not.toContain('internal_states');
        expect(JSON.stringify(sent)).not.toContain('GFX_START');
      },
    );
  });
});
