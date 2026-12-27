import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';

import { exec, makeTestEnv } from '../test/harness';
import { loadState, seedOpeningState, updateState } from './update';
import { regenerateState } from './api';
import { statePointFor } from '../turn';
import { encryptKey } from '../../../src/lib/crypto';
import { DEFAULT_SCENE_SETUP } from '../../../src/lib/scene/setup';
import type { SceneSetup } from '../../../src/lib/scene/setup';

/**
 * The state engine's two calls: the per-turn patch, and the one-shot opening seed.
 *
 * Both are driven through a stubbed `fetch`, so what is asserted is what actually goes
 * on the wire — which system prompt, with which pace rule, and whether a call happens at
 * all. The rule that matters most is that a patch is accepted only if `validatePatch`
 * accepts it: the model's reply is untrusted input like any other.
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Captures each request body so the test can read the system prompt and user text. */
interface Sent {
  system: string;
  user: string;
  model?: string;
}

function makeEnv(): { env: Env; db: Database; sent: Sent[] } {
  const settings: Record<string, string> = {
    provider: 'openrouter',
    model: 'test/model',
    systemPrompt: 'narrator',
  };

  const sent: Sent[] = [];

  const { promise: keyPromise, resolve: resolveKey } = Promise.withResolvers<{
    key_enc: Uint8Array;
    iv: Uint8Array;
  }>();
  void encryptKey('sk-test', 'token').then(({ enc, iv }) =>
    resolveKey({ key_enc: new Uint8Array(enc), iv: new Uint8Array(iv) }),
  );

  const { env, db } = makeTestEnv({
    extra: { TESSERA_TOKEN: 'token' },
    stub: (sql) => {
      const trimmed = sql.replace(/\s+/g, ' ').trim();
      if (trimmed.includes('FROM settings')) {
        return { rows: Object.entries(settings).map(([key, value]) => ({ key, value })) };
      }
      if (trimmed.includes('FROM provider_keys')) return { row: keyPromise };
      if (trimmed.includes('FROM token_calibration')) return { row: { factor: 1, samples: 0 } };
      return undefined;
    },
  });

  const now = Date.now();
  exec(db,
    `INSERT INTO chats (id, character_id, persona_id, title, preset_id, window_start_seq,
                        session_id, created_at, updated_at)
     VALUES ('chat-1', NULL, NULL, 't', NULL, 0, 's', ?, ?)`,
    now,
    now,
  );

  return { env, db, sent };
}

/** Stubs the provider with a fixed JSON reply, recording what was asked. */
function stubProvider(sent: Sent[], reply: string): void {
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      model?: string;
      messages: Array<{ role: string; content: string }>;
      response_format?: unknown;
    };
    const system = body.messages.find((m) => m.role === 'system')?.content ?? '';
    const user = body.messages.find((m) => m.role === 'user')?.content ?? '';
    sent.push({ system, user, model: body.model });

    // The JSON path, so the `response_format` request is exercised too.
    expect(body.response_format).toEqual({ type: 'json_object' });

    return new Response(
      JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 1 } }),
      { headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
}

const setupWith = (pace: SceneSetup['timePace']): SceneSetup => ({
  ...DEFAULT_SCENE_SETUP,
  timePace: pace,
});

describe('updateState: the chat preset owns the cheap pair', () => {
  test('a chat on a preset with its own cheap model maintains state with that model, not the default/settings one', async () => {
    const { env, db, sent } = makeEnv();
    exec(
      db,
      `INSERT INTO presets (id, name, knobs_json, config_json, created_at, updated_at)
       VALUES ('ff', 'FF', '{}', ?, 0, 0)`,
      JSON.stringify({
        provider: 'openrouter',
        model: 'narrator/model',
        cheapProvider: 'openrouter',
        cheapModel: 'chat-cheap/model',
      }),
    );
    exec(db, 'UPDATE chats SET preset_id = ? WHERE id = ?', 'ff', 'chat-1');
    stubProvider(sent, '{"time":"Wednesday, February 19, 2025, 19:01"}');

    const result = await updateState(
      env,
      'chat-1',
      { user: 'u', assistant: 'a' },
      setupWith('auto'),
    );

    expect(result.applied).toBe(true);
    expect(sent).toHaveLength(1);
    // Settings stub offers test/model and no cheap pair; the request must carry the
    // chat preset's cheap model instead.
    expect(sent[0].model).toBe('chat-cheap/model');
  });
});

describe('updateState: derived mode', () => {
  const derivedSetup: SceneSetup = { ...DEFAULT_SCENE_SETUP, stateMode: 'derived' };
  const header =
    '[ 🕰️ Time 7:01 PM | 🗓️ Day #1 - Wednesday, February 19, 2025 AD | 📍 UNTAR Sports Hall - Main Court, Jakarta | ⛅ Humid, 82°F ]';

  test('copies the FF header clock into state with no model call', async () => {
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    const result = await updateState(
      env,
      'chat-1',
      { user: 'Hi.', assistant: `${header}\nThe whistle blows.` },
      derivedSetup,
    );

    expect(result.applied).toBe(true);
    expect(sent).toHaveLength(0);
    expect((await loadState(env, 'chat-1')).time).toBe('Wednesday, February 19, 2025, 19:01');
  });

  test('a reply without the header skips the turn and writes nothing', async () => {
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    const result = await updateState(
      env,
      'chat-1',
      { user: 'Hi.', assistant: 'The whistle blows.' },
      derivedSetup,
    );

    expect(result.applied).toBe(false);
    expect(sent).toHaveLength(0);
    expect((await loadState(env, 'chat-1')).time).toBeUndefined();
  });
});

describe('updateState: the pace rule', () => {
  test('the managed pace tells the model to write the clock on every reply', async () => {
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));

    expect(sent).toHaveLength(1);
    const system = sent[0].system;
    expect(system).toContain('ALWAYS emit this key');
    // The vague-time-of-day case, which is what a free-text stored clock needs.
    expect(system).toContain('late evening');
    expect(system).not.toContain('"elapsed"');
    // The removed fields are gone from the schema the model is shown, so it is never asked
    // to fill a field nothing reads. Cast, condition and outfit tracking went the same way
    // as inventory and notes: a second, staler record of what the transcript already says.
    for (const gone of ['"inventory"', '"notes"', '"present"', '"away"', '"conditions"', '"outfits"']) {
      expect(system).not.toContain(gone);
    }
  });

  test('the manual prompt never tells the model to record or advance a clock', async () => {
    // The defect this replaces: two unconditional instructions inside `SYSTEM` — the key
    // description said "advance it as the scene moves", a Rules bullet said "record it in
    // full" — overrode the appended pace rule, so `manual` advanced the clock (measured
    // 04:00 -> 09:30). The instructions now come from one place, and this is the assertion
    // that they agree.
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('manual'));

    const system = sent[0].system;
    expect(system).toContain('Never change');
    expect(system).not.toContain('"elapsed"');
    expect(system).not.toContain('record it in full');
    expect(system).not.toContain('advance it as the');
  });

  test('no pace leaves a placeholder in the prompt', async () => {
    for (const pace of ['auto', 'manual'] as const) {
      const { env, sent } = makeEnv();
      stubProvider(sent, '{}');
      await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith(pace));

      expect(sent[0].system).not.toContain('{{TIME_KEY}}');
      expect(sent[0].system).not.toContain('{{TIME_BULLET}}');
      expect(sent[0].system).not.toContain('{{BONDS_KEY}}');
      expect(sent[0].system).not.toContain('{{THREADS_KEY}}');
      // The key is described exactly once, by the entry that replaced the placeholder.
      expect(sent[0].system.match(/"time" {7}string/g)).toHaveLength(1);
    }
  });

  test('the bonds and threads keys appear only when the craft toggle asks for them', async () => {
    // An instruction the model is not being asked to follow must not be in the prompt.
    const off = makeEnv();
    stubProvider(off.sent, '{}');
    await updateState(off.env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));
    expect(off.sent[0].system).not.toContain('"bonds"');
    expect(off.sent[0].system).not.toContain('"threads"');

    const on = makeEnv();
    stubProvider(on.sent, '{}');
    await updateState(
      on.env,
      'chat-1',
      { user: 'u', assistant: 'a' },
      { ...setupWith('auto'), craft: { ...setupWith('auto').craft, bonds: true, threads: true } },
    );
    expect(on.sent[0].system).toContain('"bonds"');
    expect(on.sent[0].system).toContain('"threads"');
    // And the description is the one the renderer understands.
    expect(on.sent[0].system).toContain('SORTED alphabetically');
  });

  test('stores a valid patch', async () => {
    const { env, db, sent } = makeEnv();
    stubProvider(sent, '{"location":"the lantern room","weather":"clear"}');

    const result = await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));
    expect(result.applied).toBe(true);
    expect(await loadState(env, 'chat-1')).toEqual({
      location: 'the lantern room',
      weather: 'clear',
    });
    expect(db).toBeDefined();
  });

  test('an invalid patch changes nothing', async () => {
    // The model is untrusted input. A hallucinated key must not reach the document.
    const { env, sent } = makeEnv();
    stubProvider(sent, '{"location":"the lantern room","nonsense":true}');

    const result = await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));
    expect(result.applied).toBe(false);
    expect(result.reason).toContain('nonsense');
    expect(await loadState(env, 'chat-1')).toEqual({});
  });

  test('a non-JSON reply is not applied and does not throw', async () => {
    const { env, sent } = makeEnv();
    stubProvider(sent, 'I think nothing changed.');

    const result = await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));
    expect(result.applied).toBe(false);
    expect(await loadState(env, 'chat-1')).toEqual({});
  });
});

/**
 * The reported bug: the clock did not move. The model now writes the whole clock itself
 * and is told to emit `time` on EVERY reply, so a quiet exchange and a vague stored value
 * both advance. These pin what the reader sees.
 */
describe('updateState: the clock advances', () => {
  test('a stated duration moves the clock, and it is stored', async () => {
    const { env, sent } = makeEnv();
    stubProvider(sent, '{"time":"Friday, April 11, 2025, 22:12"}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));

    expect((await loadState(env, 'chat-1')).time).toBe('Friday, April 11, 2025, 22:12');
  });

  test('a quiet exchange still moves the clock', async () => {
    // The measured defect: "You good now?" / "Both." left the clock unchanged for eight
    // messages, so a whole conversation took a minute.
    const { env, sent } = makeEnv();
    stubProvider(sent, '{"time":"Friday, April 11, 2025, 22:05"}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));

    expect((await loadState(env, 'chat-1')).time).toBe('Friday, April 11, 2025, 22:05');
  });

  test('a free-text stored clock is normalised, not left stuck', async () => {
    // The edge that made the earlier design wrong: a stored value with no clock in it
    // ("late evening") had nothing for the arithmetic to add to, so it stayed un-advanceable
    // forever. The model reads it and writes a concrete reading instead.
    const { env, db, sent } = makeEnv();
    db.run(
      `INSERT INTO state (chat_id, json, updated_at) VALUES ('chat-1', ?, 0)
       ON CONFLICT(chat_id) DO UPDATE SET json = excluded.json`,
      [JSON.stringify({ time: 'late evening' })] as never[],
    );
    stubProvider(sent, '{"time":"Friday, April 11, 2025, 21:00"}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));

    expect((await loadState(env, 'chat-1')).time).toBe('Friday, April 11, 2025, 21:00');
  });

  test('manual never advances the clock', async () => {
    // The reader owning the clock is the one thing the pace setting promises, so the
    // manual prompt forbids moving it.
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('manual'));

    expect(sent[0].system).toContain('Never change');
    expect((await loadState(env, 'chat-1')).time).toBeUndefined();
  });

  test('the token budget leaves room for a reasoning model to answer', async () => {
    // The bug that actually froze the clock on prod, and that a prompt fix alone would not
    // have caught: the configured cheap model (gpt-oss-120b) spends its allowance thinking,
    // so at 400 tokens `content` came back EMPTY with finish_reason "length" and the whole
    // state update failed — silently, since a failed update is only a warning. The clock
    // then never moved no matter what the prompt said.
    const { env } = makeEnv();
    let maxTokens = 0;
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { max_tokens?: number };
      maxTokens = body.max_tokens ?? 0;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1 } }),
        { headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));

    // Comfortably above what a reasoning model needs to think and still emit the patch.
    expect(maxTokens).toBeGreaterThanOrEqual(1024);
  });

  test('a resent turn computes from the path, not from the turn that was deleted', async () => {
    // The reported bug, end to end: a turn jumped the clock to 22:21, the reader deleted
    // it (active=0, deleted=1, exactly what deleteMessage writes), and the live state row
    // still said 22:21 while the visible path said 22:01. The resent turn computed
    // 22:21 + 20 = 22:41 because a send read the LIVE row. The point passed here is the
    // one `statePointFor('send', ...)` produces from the real tail, so the test defends
    // the wiring, not just the SQL.
    const { env, db, sent } = makeEnv();

    const seedRow = (id: string, parentId: string | null, time: string | null, active: number, deleted: number): void => {
      db.run(
        `INSERT INTO messages (id, chat_id, parent_id, role, content, active, deleted, state_json, created_at)
         VALUES (?, 'chat-1', ?, 'assistant', 'x', ?, ?, ?, 0)`,
        [id, parentId, active, deleted, time === null ? null : JSON.stringify({ time })] as never[],
      );
    };

    // 22:00 -> 22:01 on the visible path; then the deleted jump to 22:21.
    seedRow('root', null, 'Friday, April 11, 2025, 22:00', 1, 0);
    seedRow('a1', 'root', null, 1, 0);
    seedRow('a2', 'a1', 'Friday, April 11, 2025, 22:01', 1, 0);
    seedRow('deleted', 'a2', 'Friday, April 11, 2025, 22:21', 0, 1);
    // The visible path ends at a2: the tail a send anchors at.
    const tailSeq = (db.query('SELECT seq FROM messages WHERE id = ?').get('a2') as { seq: number }).seq;

    // The live document still carries the deleted turn's 22:21.
    db.run(
      `INSERT INTO state (chat_id, json, updated_at) VALUES ('chat-1', ?, 0)
       ON CONFLICT(chat_id) DO UPDATE SET json = excluded.json`,
      [JSON.stringify({ time: 'Friday, April 11, 2025, 22:21' })] as never[],
    );

    stubProvider(sent, '{"time":"Friday, April 11, 2025, 22:21"}');

    // The point the real send flow computes, then the model's answer is asserted against
    // it: 22:01 + 20 minutes, not 22:21 + 20.
    const point = statePointFor('send', null, tailSeq, false);
    expect(point).toEqual({ seq: tailSeq, inclusive: true });

    await updateState(
      env, 'chat-1',
      { user: 'He took 20 minutes to find it.', assistant: 'He came back empty-handed.' },
      setupWith('auto'), 'newrow', point,
    );

    // The prompt the engine saw must be based on 22:01 — the read is asserted before the
    // write, so a wrong base cannot pass by the model coincidentally echoing it.
    expect(sent[0].user).toContain('22:01');
    expect(sent[0].user).not.toContain('22:21\n');
    expect((await loadState(env, 'chat-1')).time).toBe('Friday, April 11, 2025, 22:21');
  });

  test('a regenerate still excludes its target snapshot', async () => {
    // The older rule, unchanged: the target's snapshot is the OUTCOME of the reply being
    // rewritten, so it is read strictly before.
    const { env, db, sent } = makeEnv();

    const seedRow = (id: string, parentId: string | null, time: string | null): void => {
      db.run(
        `INSERT INTO messages (id, chat_id, parent_id, role, content, active, deleted, state_json, created_at)
         VALUES (?, 'chat-1', ?, 'assistant', 'x', 1, 0, ?, 0)`,
        [id, parentId, time === null ? null : JSON.stringify({ time })] as never[],
      );
    };

    seedRow('root', null, 'Friday, April 11, 2025, 22:00');
    seedRow('a1', 'root', 'Friday, April 11, 2025, 22:05');
    const targetSeq = (db.query('SELECT seq FROM messages WHERE id = ?').get('a1') as { seq: number }).seq;

    stubProvider(sent, '{"time":"Friday, April 11, 2025, 22:01"}');

    const point = statePointFor('regenerate', { seq: targetSeq }, targetSeq, false);
    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'), 'a1b', point);

    // Written from BEFORE the target: 22:00 + 1, not 22:05 + 1.
    expect(sent[0].user).toContain('22:00');
    expect((await loadState(env, 'chat-1')).time).toBe('Friday, April 11, 2025, 22:01');
  });
});

/**
 * The reported bug: the scene travelled BACKWARDS in time.
 *
 * The reader wrote "On Thursday evening" on a Friday-night scene, and the engine recorded
 * "Thursday, April 10, 2025, 19:00" — the Thursday just past, a day before the stored
 * Friday, April 11. A model doing weekday arithmetic cannot be trusted to pick "the coming
 * Thursday", and nothing downstream checked it. The clock is now guarded in code: a
 * proposal that parses to an instant before the stored one is dropped, and the rest of the
 * patch still applies. The reader can still set an earlier time by hand — the panel writes
 * through `patchState`, not through this function.
 */
describe('the clock never moves backwards', () => {
  function seedTime(db: Database, json: Record<string, unknown>): void {
    db.run(
      `INSERT INTO state (chat_id, json, updated_at) VALUES ('chat-1', ?, 0)
       ON CONFLICT(chat_id) DO UPDATE SET json = excluded.json`,
      [JSON.stringify(json)] as never[],
    );
  }

  test('a weekday the model places in the past is refused, and the rest of the patch applies', async () => {
    const { env, db, sent } = makeEnv();
    seedTime(db, { time: 'Friday, April 11, 2025, 22:38', location: 'dorm block entrance' });
    stubProvider(sent, '{"time":"Thursday, April 10, 2025, 19:00","location":"the gym"}');

    const result = await updateState(env, 'chat-1', { user: '*On Thursday evening.*', assistant: 'The gym.' }, setupWith('auto'));

    expect(result.applied).toBe(true);
    const stored = await loadState(env, 'chat-1');
    expect(stored.time).toBe('Friday, April 11, 2025, 22:38');
    // The other keys are not collateral: only the backwards clock is dropped.
    expect(stored.location).toBe('the gym');
  });

  test('the next occurrence of a named weekday is accepted', async () => {
    // What the prompt now asks for, and the value the guard must not touch: from a Friday
    // the reader's "Thursday evening" is the coming Thursday.
    const { env, db, sent } = makeEnv();
    seedTime(db, { time: 'Friday, April 11, 2025, 22:38' });
    stubProvider(sent, '{"time":"Thursday, April 17, 2025, 19:00"}');

    await updateState(env, 'chat-1', { user: '*On Thursday evening.*', assistant: 'The gym.' }, setupWith('auto'));

    expect((await loadState(env, 'chat-1')).time).toBe('Thursday, April 17, 2025, 19:00');
  });

  test('the prompt states the forward-only rule and the next-occurrence reading', async () => {
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));

    expect(sent[0].system).toContain('The clock NEVER moves backwards.');
    expect(sent[0].system).toContain('Thursday, April 17, 2025');
  });

  test('manual pace records the reader-stated earlier time verbatim', async () => {
    // Under `manual` the model only transcribes a time the reader authored, and the reader
    // is allowed to say "earlier that morning". The guard is auto-pace policy.
    const { env, db, sent } = makeEnv();
    seedTime(db, { time: 'Friday, April 11, 2025, 22:38' });
    stubProvider(sent, '{"time":"Friday, April 11, 2025, 07:00"}');

    await updateState(env, 'chat-1', { user: 'Earlier that morning.', assistant: 'The scene rewinds.' }, setupWith('manual'));

    expect((await loadState(env, 'chat-1')).time).toBe('Friday, April 11, 2025, 07:00');
  });

  test('a time the stored clock cannot be compared against is accepted', async () => {
    // A free-text stored clock ("late evening") is normalised forward by the model; there is
    // no instant to compare against, so the guard stands aside.
    const { env, db, sent } = makeEnv();
    seedTime(db, { time: 'late evening' });
    stubProvider(sent, '{"time":"Friday, April 11, 2025, 21:00"}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));

    expect((await loadState(env, 'chat-1')).time).toBe('Friday, April 11, 2025, 21:00');
  });

  test('weather is defined as sky and air, not street atmosphere', async () => {
    // The stored value on the reported chat was "cool, still, motorbike exhaust, sweet rot
    // of flower stall" — smells and a flower stall recorded as weather, then carried for
    // forty turns because a patch only rewrites a key it emits.
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));

    expect(sent[0].system).toContain('smells');
    expect(sent[0].system).toContain('not the');
    // The detail level is shown, not just named: models given only the dimension
    // list drift between one bare word and a full sentence.
    expect(sent[0].system).toContain('clear and');
    expect(sent[0].system).toContain('light wind off the water');
    expect(sent[0].system).toContain('heavy rain, warm and humid');
  });

  test('location is where the character is, shown with concrete examples', async () => {
    // The stored values that prompted this were "back in their own places", "UNTAR"
    // and "her house": scene-level answers to a character-level question, at a
    // specificity the narrator cannot write a place from.
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    await updateState(env, 'chat-1', { user: 'u', assistant: 'a' }, setupWith('auto'));

    expect(sent[0].system).toContain('where the character is right now');
    expect(sent[0].system).toContain('not where the user');
    expect(sent[0].system).toContain("Sydney's kost");
    expect(sent[0].system).toContain('UNTAR CS TA office, her desk, West');
  });
});

describe('seedOpeningState', () => {
  test('writes the state the greeting implies', async () => {
    const { env, sent } = makeEnv();
    stubProvider(
      sent,
      '{"time":"Friday, 27 February 2026, 05:35","location":"the lantern room",' +
        '"weather":"warm, clear morning"}',
    );

    const result = await seedOpeningState(
      env,
      'chat-1',
      'Quill looks up. You are late.',
      {
        name: 'Quill',
        description: 'A lighthouse keeper.',
      },
      setupWith('auto'),
    );

    expect(result.applied).toBe(true);
    expect(await loadState(env, 'chat-1')).toEqual({
      time: 'Friday, 27 February 2026, 05:35',
      location: 'the lantern room',
      weather: 'warm, clear morning',
    });
  });

  test('asks only for the opening facts, and says to omit what is not established', async () => {
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    await seedOpeningState(
      env,
      'chat-1',
      'The room is empty and quiet.',
      {
        name: 'Quill',
        description: 'A lighthouse keeper.',
      },
      setupWith('auto'),
    );

    const system = sent[0].system;
    expect(system).toContain('OPENING');
    expect(system).toContain('leave everything else');
    expect(system).toContain('omit it rather than inventing it');
    // The card is context for the greeting, not a licence to invent.
    expect(sent[0].user).toContain('The room is empty and quiet.');
    expect(sent[0].user).toContain('A lighthouse keeper.');
  });

  test('a manual chat is told not to seed a clock at all', async () => {
    // Under `manual` the reader owns `time`, so a greeting that implies a time must not
    // hand them one they did not choose.
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    await seedOpeningState(
      env,
      'chat-1',
      'It is nearly dawn when the door opens.',
      { name: 'Quill', description: '' },
      setupWith('manual'),
    );

    expect(sent[0].system).toContain('When the pace is manual, omit "time" entirely.');
    expect(sent[0].system).toContain('belongs to the reader');
  });

  test('an empty patch writes no row at all', async () => {
    // A greeting that establishes nothing is a legitimate outcome, and a row holding `{}`
    // is a write with no information in it.
    const { env, db, sent } = makeEnv();
    stubProvider(sent, '{}');

    const result = await seedOpeningState(
      env,
      'chat-1',
      'The room is empty and quiet.',
      {
        name: 'Quill',
        description: '',
      },
      setupWith('auto'),
    );

    expect(result.applied).toBe(false);
    expect(db.query('SELECT COUNT(*) AS n FROM state').get()).toEqual({ n: 0 });
  });

  test('a blank greeting does not call the model', async () => {
    const { env, sent } = makeEnv();
    stubProvider(sent, '{}');

    const result = await seedOpeningState(env, 'chat-1', '   ', { name: 'Q', description: '' }, setupWith('auto'));
    expect(result.applied).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test('a provider failure is reported, not thrown', async () => {
    // This runs behind a response; a scene with no opening state must still work.
    const { env } = makeEnv();
    globalThis.fetch = (async () => {
      throw new Error('provider down');
    }) as unknown as typeof fetch;

    const result = await seedOpeningState(
      env,
      'chat-1',
      'Some greeting.',
      {
        name: 'Q',
        description: '',
      },
      setupWith('auto'),
    );
    expect(result.applied).toBe(false);
    expect(result.reason).toContain('provider down');
  });
});

describe('regenerateState', () => {
  /** One visible-path row, with the snapshot that turn produced (or none). */
  function row(
    db: Database,
    id: string,
    parentId: string | null,
    role: string,
    content: string,
    state: unknown,
  ): void {
    exec(
      db,
      `INSERT INTO messages (id, chat_id, parent_id, role, content, active, deleted, state_json, created_at)
       VALUES (?, 'chat-1', ?, ?, ?, 1, 0, ?, 0)`,
      id,
      parentId,
      role,
      content,
      state === null ? null : JSON.stringify(state),
    );
  }

  test('re-derives from the state the exchange was written from, not the live row', async () => {
    // The reported failure: a turn recorded "5 minutes later" as the next day. Re-rolling
    // the state must start from the clock the exchange was written FROM — merging a fresh
    // sample onto the live row would keep the jumped value in play.
    const { env, db, sent } = makeEnv();
    row(db, 'm1', null, 'assistant', 'opening', { time: 'Friday, April 11, 2025, 22:38' });
    row(db, 'm2', 'm1', 'user', 'Five minutes later, she looks up.', null);
    row(db, 'm3', 'm2', 'assistant', 'She looks up.', { time: 'Saturday, April 12, 2025, 22:38' });
    db.run(
      `INSERT INTO state (chat_id, json, updated_at) VALUES ('chat-1', ?, 0)`,
      [JSON.stringify({ time: 'Saturday, April 12, 2025, 22:38' })] as never[],
    );

    stubProvider(sent, '{"time":"Friday, April 11, 2025, 22:43"}');

    const res = await regenerateState(env, 'chat-1');
    expect(res.status).toBe(200);

    // The engine read the PRE-exchange clock, and the reader's own line.
    expect(sent[0].user).toContain('Friday, April 11, 2025, 22:38');
    expect(sent[0].user).not.toContain('Saturday, April 12, 2025, 22:38');
    expect(sent[0].user).toContain('Five minutes later');

    expect((await loadState(env, 'chat-1')).time).toBe('Friday, April 11, 2025, 22:43');
    const snapshot = db
      .query("SELECT state_json FROM messages WHERE id = 'm3'")
      .get() as { state_json: string } | null;
    expect(JSON.parse(snapshot!.state_json).time).toBe('Friday, April 11, 2025, 22:43');
  });

  test('refuses when the newest turn has no reply yet', async () => {
    const { env, db } = makeEnv();
    row(db, 'm1', null, 'assistant', 'opening', { time: 'Friday, April 11, 2025, 22:38' });
    row(db, 'm2', 'm1', 'user', 'She waits.', null);

    const res = await regenerateState(env, 'chat-1');
    expect(res.status).toBe(400);
  });
});
