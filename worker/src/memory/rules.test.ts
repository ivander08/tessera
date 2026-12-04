import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { exec, makeTestEnv } from '../test/harness';
import { addRule, loadRules, normalizeRuleTerms } from './rules';
import { recall } from './recall';
import { applyDiagnoseFix } from '../diagnose/apply';
import { parseDiagnoseTurn } from '../chatDiagnose';
import { renderMemoryBlock } from '../../../src/lib/prompt/memoryBlock';
import { estimateTokens } from '../../../src/lib/tokenEstimate';

function seedChat(db: Database): void {
  const now = Date.now();
  exec(
    db,
    `INSERT INTO chats (id, character_id, persona_id, title, preset_id, window_start_seq,
                        session_id, created_at, updated_at)
     VALUES ('chat-1', NULL, NULL, 't', NULL, 0, 's', ?, ?)`,
    now,
    now,
  );
  exec(
    db,
    `INSERT INTO messages (id, chat_id, parent_id, role, content, created_at)
     VALUES ('m1', 'chat-1', NULL, 'user', 'I love you, Fourteen.', ?)`,
    now,
  );
}

function seedFact(
  db: Database,
  id: string,
  text: string,
  pinned = 0,
): void {
  exec(
    db,
    `INSERT INTO facts (id, chat_id, text, subject, status, pinned, kind, learned_at_seq, created_at)
     VALUES (?, 'chat-1', ?, NULL, 'active', ?, 'fact', 0, ?)`,
    id,
    text,
    pinned,
    Date.now(),
  );
}

describe('memory rules', () => {
  test('normalises terms and deduplicates by exact text', async () => {
    expect(normalizeRuleTerms([' Fourteen ', 'fourteen', 'x', 'the count'])).toEqual([
      'fourteen',
      'the count',
    ]);

    const { env, db } = makeTestEnv();
    seedChat(db);

    const first = await addRule(env, 'chat-1', {
      text: 'Never mention the count.',
      terms: ['fourteen'],
    });
    const secondHot = await addRule(env, 'chat-1', {
      text: 'Never mention the count.',
      terms: ['the count'],
    });

    expect(first?.id).toBeDefined();
    expect(secondHot?.id).toBe(first?.id);
    const rules = await loadRules(env, 'chat-1');
    expect(rules).toHaveLength(1);
    expect(rules[0]?.terms).toEqual(['fourteen', 'the count']);
  });

  test('recall removes a fact a rule suppresses, even when pinned', async () => {
    const { env, db } = makeTestEnv();
    seedChat(db);
    seedFact(db, 'f1', "Sydney counted Ivander's 'I love you' with 'Love you too. Fourteen.'", 1);

    const before = await recall(env, 'chat-1', 'love', 8);
    expect(before.some((hit) => hit.refId === 'f1')).toBe(true);

    const after = await recall(env, 'chat-1', 'love', 8, null, {
      suppressTerms: ['fourteen'],
    });
    expect(after.some((hit) => hit.refId === 'f1')).toBe(false);
    expect(after.some((hit) => hit.text.toLowerCase().includes('fourteen'))).toBe(false);
  });

  test('the rendered block puts boundaries first and recent openings last', () => {
    const block = renderMemoryBlock(
      {
        rules: ['The I-love-you count is retired.'],
        avoid: ['Her hips keep slamming down.'],
        summaries: [],
        facts: [],
        events: [],
        recalled: [],
      },
      1000,
      estimateTokens,
    );

    expect(block.startsWith('Reader boundaries')).toBe(true);
    expect(block).toContain('The I-love-you count is retired.');
    expect(block.trimEnd().endsWith('- Her hips keep slamming down.')).toBe(true);
  });

  test('approved fixes write through and report what changed', async () => {
    const { env, db } = makeTestEnv();
    seedChat(db);
    seedFact(db, 'f1', 'The old count fact.');
    exec(
      db,
      `INSERT INTO summaries (id, chat_id, tier, covers_from, covers_to, content, created_at)
       VALUES ('s1', 'chat-1', 'scene', 1, 2, 'Old summary text.', ?)`,
      Date.now(),
    );

    const deleted = await applyDiagnoseFix(env, 'chat-1', {
      kind: 'fact.delete',
      id: 'f1',
      label: 'Delete the stale fact',
    });
    expect(deleted.after).toBe('removed');
    expect(
      db.query("SELECT deleted FROM facts WHERE id = 'f1'").get(),
    ).toEqual({ deleted: 1 });

    const rule = await applyDiagnoseFix(env, 'chat-1', {
      kind: 'rule.add',
      text: 'Never count the I-love-yous.',
      terms: ['fourteen'],
      label: 'Add a boundary',
    });
    expect(rule.id).toBeDefined();
    expect(await loadRules(env, 'chat-1')).toHaveLength(1);

    await applyDiagnoseFix(env, 'chat-1', {
      kind: 'proseBan.add',
      phrase: 'fourteen',
      label: 'Ban the catchphrase',
    });
    const setup = db
      .query("SELECT json FROM chat_scene_setup WHERE chat_id = 'chat-1'")
      .get() as { json: string };
    expect(JSON.parse(setup.json).proseBans).toContain('fourteen');

    await applyDiagnoseFix(env, 'chat-1', {
      kind: 'summary.delete',
      id: 's1',
      label: 'Remove the stale summary',
    });
    expect(
      db.query("SELECT deleted FROM summaries WHERE id = 's1'").get(),
    ).toEqual({ deleted: 1 });
  });
});

describe('diagnosis parsing', () => {
  test('keeps findings and only the fixes the apply path understands', () => {
    const turn = parseDiagnoseTurn(
      JSON.stringify({
        say: 'The old habit is still in Established facts.',
        findings: [
          { claim: 'The fact is ranked above the stop.', evidence: 'fact f1 rank 2', confidence: 'high' },
        ],
        fixes: [
          { kind: 'fact.delete', id: 'f1', label: 'Delete the fact' },
          { kind: 'rule.add', text: 'Never count.', terms: ['fourteen'], label: 'Add a rule' },
          { kind: 'invented.fix', label: 'Do something else' },
        ],
      }),
    );

    expect(turn.say).toContain('Established facts');
    expect(turn.findings).toHaveLength(1);
    expect(turn.fixes.map((fix) => fix.kind)).toEqual(['fact.delete', 'rule.add']);
  });

  test('a prose reply is still a diagnosis', () => {
    const turn = parseDiagnoseTurn('She is repeating the same opening because the arc is re-injected.');
    expect(turn.say).toContain('repeating');
    expect(turn.fixes).toEqual([]);
  });
});
