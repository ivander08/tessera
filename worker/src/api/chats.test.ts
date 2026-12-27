import { describe, expect, test } from 'bun:test';
import { exec, makeTestEnv } from '../test/harness';
import { chatsRoute } from './chats';

/**
 * Chat creation with a preset picked in the wizard.
 *
 * The preset rides IN the create request so it exists before the greeting and the
 * opening seed run — a second PATCH after creation would race both, and attaching it
 * mid-chat later rewrites the cached head for no reason.
 */

function makeEnv() {
  const { env, db } = makeTestEnv({ extra: { TESSERA_TOKEN: 'token' } });
  const now = Date.now();
  exec(
    db,
    `INSERT INTO characters (id, name, avatar, card_json, source_format, tokens, created_at)
     VALUES ('char-1', 'Mira', NULL, ?, 'ccv3', 1, ?)`,
    JSON.stringify({ name: 'Mira', firstMes: '', alternateGreetings: [] }),
    now,
  );
  exec(
    db,
    `INSERT INTO presets (id, name, knobs_json, config_json, created_at, updated_at)
     VALUES ('ff', 'FF', '{}', ?, ?, ?)`,
    JSON.stringify({ prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'x' }] }),
    now,
    now,
  );
  return { env, db };
}

function post(body: unknown): Request {
  return new Request('http://tessera.test/api/chats', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

describe('POST /api/chats with presetId', () => {
  test('attaches the preset at birth', async () => {
    const { env, db } = makeEnv();
    const res = await chatsRoute(post({ characterId: 'char-1', presetId: 'ff' }), env, ctx);
    expect(res.status).toBe(201);
    const chat = (await res.json()) as { id: string; preset_id: string | null };
    expect(chat.preset_id).toBe('ff');
    const row = db
      .query('SELECT preset_id FROM chats WHERE id = ?')
      .get(chat.id) as { preset_id: string } | null;
    expect(row?.preset_id).toBe('ff');
  });

  test('an unknown preset id is refused, not silently dropped', async () => {
    const { env, db } = makeEnv();
    const res = await chatsRoute(post({ characterId: 'char-1', presetId: 'nope' }), env, ctx);
    expect(res.status).toBe(400);
    const count = db.query('SELECT COUNT(*) AS n FROM chats').get() as { n: number };
    expect(count.n).toBe(0);
  });

  test('without presetId the chat starts unpreset, as before', async () => {
    const { env } = makeEnv();
    const res = await chatsRoute(post({ characterId: 'char-1' }), env, ctx);
    expect(res.status).toBe(201);
    const chat = (await res.json()) as { preset_id: string | null };
    expect(chat.preset_id).toBeNull();
  });
});
