import { addProseBans, loadSceneSetup, patchSceneSetup } from '../scene';
import { addRule, deleteRule } from '../memory/rules';
import { estimateTokens } from '../../../src/lib/tokenEstimate';
import type { DiagnoseFix, ScenePatchField } from '../../../src/lib/diagnoseTypes';
import type { SceneSetup } from '../../../src/lib/scene/setup';

/**
 * Apply one diagnostic fix, after the reader approved it.
 *
 * The model never reaches this code by itself: the dock sends the exact fix object the
 * reader pressed Apply on, and every id is re-scoped to the chat here. The functions are
 * direct DB writers because the existing HTTP routes read a Request body; a diagnosis is
 * already a validated object, and constructing a fake Request to get to a helper would make
 * the same write take two shapes.
 */

export interface AppliedChange {
  kind: DiagnoseFix['kind'];
  label: string;
  before: string;
  after: string;
  /** The row a fix created, when there is one. */
  id?: string;
}

function preview(text: string, limit = 180): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
}

async function requireChat(env: Env, chatId: string): Promise<void> {
  const chat = await env.DB.prepare('SELECT id FROM chats WHERE id = ?')
    .bind(chatId)
    .first<{ id: string }>();
  if (!chat) throw new Error('chat not found');
}

async function requireFact(
  env: Env,
  chatId: string,
  id: string,
): Promise<{ text: string; pinned: number }> {
  const row = await env.DB.prepare(
    'SELECT text, pinned FROM facts WHERE id = ? AND chat_id = ? AND deleted = 0',
  )
    .bind(id, chatId)
    .first<{ text: string; pinned: number }>();
  if (!row) throw new Error('fact not found in this chat');
  return row;
}

async function maxSeq(env: Env, chatId: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT MAX(seq) AS seq FROM messages WHERE chat_id = ?',
  )
    .bind(chatId)
    .first<{ seq: number | null }>();
  return row?.seq ?? 0;
}

async function requireSummary(
  env: Env,
  chatId: string,
  id: string,
): Promise<{ content: string }> {
  const row = await env.DB.prepare(
    'SELECT content FROM summaries WHERE id = ? AND chat_id = ? AND deleted = 0',
  )
    .bind(id, chatId)
    .first<{ content: string }>();
  if (!row) throw new Error('summary not found in this chat');
  return row;
}

function fieldValue(setup: SceneSetup, field: ScenePatchField): string | number {
  if (field === 'proseGuard') return setup.proseGuard;
  if (field === 'memoryMode') return setup.memoryMode;
  return setup.craft[field];
}

export async function applyDiagnoseFix(
  env: Env,
  chatId: string,
  fix: DiagnoseFix,
): Promise<AppliedChange> {
  await requireChat(env, chatId);

  switch (fix.kind) {
    case 'fact.add': {
      const id = crypto.randomUUID();
      const pinned = fix.pinned === true ? 1 : 0;
      await env.DB.prepare(
        `INSERT INTO facts (id, chat_id, text, subject, at, kind, status, pinned, learned_at_seq, created_at)
         VALUES (?, ?, ?, NULL, NULL, 'fact', 'active', ?, 0, ?)`,
      )
        .bind(id, chatId, fix.text.trim(), pinned, Date.now())
        .run();
      return { kind: fix.kind, label: fix.label, before: '', after: fix.text, id };
    }

    case 'fact.delete': {
      const fact = await requireFact(env, chatId, fix.id);
      await env.DB.prepare('UPDATE facts SET deleted = 1 WHERE id = ? AND chat_id = ?')
        .bind(fix.id, chatId)
        .run();
      return { kind: fix.kind, label: fix.label, before: preview(fact.text), after: 'removed' };
    }

    case 'fact.supersede': {
      const fact = await requireFact(env, chatId, fix.id);
      const seq = await maxSeq(env, chatId);
      const result = await env.DB.prepare(
        `UPDATE facts SET status = 'superseded', superseded_by = NULL, superseded_at_seq = ?
          WHERE id = ? AND chat_id = ? AND status = 'active'`,
      )
        .bind(seq, fix.id, chatId)
        .run();
      if ((result.meta?.changes ?? 0) === 0) throw new Error('the fact is already retired');
      return { kind: fix.kind, label: fix.label, before: preview(fact.text), after: 'superseded' };
    }

    case 'fact.pin': {
      const fact = await requireFact(env, chatId, fix.id);
      await env.DB.prepare('UPDATE facts SET pinned = ? WHERE id = ? AND chat_id = ?')
        .bind(fix.pinned ? 1 : 0, fix.id, chatId)
        .run();
      return {
        kind: fix.kind,
        label: fix.label,
        before: fact.pinned ? 'pinned' : 'not pinned',
        after: fix.pinned ? 'pinned' : 'not pinned',
      };
    }

    case 'rule.add': {
      const rule = await addRule(env, chatId, {
        text: fix.text,
        terms: fix.terms,
        source: 'diagnose',
      });
      if (!rule) throw new Error('the boundary text was empty');
      return { kind: fix.kind, label: fix.label, before: '', after: fix.text, id: rule.id };
    }

    case 'rule.delete': {
      const rule = await env.DB.prepare(
        'SELECT text FROM rules WHERE id = ? AND chat_id = ?',
      )
        .bind(fix.id, chatId)
        .first<{ text: string }>();
      if (!rule) throw new Error('boundary not found in this chat');
      const removed = await deleteRule(env, chatId, fix.id);
      if (!removed) throw new Error('boundary not found in this chat');
      return { kind: fix.kind, label: fix.label, before: preview(rule.text), after: 'removed' };
    }

    case 'summary.delete': {
      const summary = await requireSummary(env, chatId, fix.id);
      await env.DB.prepare('UPDATE summaries SET deleted = 1 WHERE id = ? AND chat_id = ?')
        .bind(fix.id, chatId)
        .run();
      return {
        kind: fix.kind,
        label: fix.label,
        before: preview(summary.content),
        after: 'removed',
      };
    }

    case 'summary.edit': {
      const summary = await requireSummary(env, chatId, fix.id);
      const content = fix.content.trim();
      if (content.length === 0) throw new Error('the replacement summary was empty');
      if (content.length > 20000) throw new Error('the replacement summary is too large');
      await env.DB.prepare(
        'UPDATE summaries SET content = ?, tokens = ? WHERE id = ? AND chat_id = ?',
      )
        .bind(content, estimateTokens(content), fix.id, chatId)
        .run();
      return {
        kind: fix.kind,
        label: fix.label,
        before: preview(summary.content),
        after: preview(content),
      };
    }

    case 'proseBan.add': {
      const setup = await loadSceneSetup(env, chatId);
      const before = setup.proseBans;
      const after = await addProseBans(env, chatId, [fix.phrase]);
      if (after.length === before.length) throw new Error('that phrase is already banned');
      return {
        kind: fix.kind,
        label: fix.label,
        before: before.join(', ') || '(none)',
        after: after.join(', '),
      };
    }

    case 'scene.patch': {
      const setup = await loadSceneSetup(env, chatId);
      const before = fieldValue(setup, fix.field);
      const payload =
        fix.field === 'proseGuard' || fix.field === 'memoryMode'
          ? { [fix.field]: fix.value }
          : { craft: { [fix.field]: fix.value } };
      const res = await patchSceneSetup(
        env,
        chatId,
        new Request('http://tessera.invalid/api/chats/scene', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      );
      if (!res.ok) throw new Error('the scene rejected that setting');
      const updated = (await res.json()) as { setup: SceneSetup };
      const after = fieldValue(updated.setup, fix.field);
      if (after !== fix.value) {
        throw new Error(`"${fix.value}" is not a valid ${fix.field}`);
      }
      if (after === before) throw new Error(`${fix.field} is already ${after}`);
      return { kind: fix.kind, label: fix.label, before: String(before), after: String(after) };
    }
  }
}
