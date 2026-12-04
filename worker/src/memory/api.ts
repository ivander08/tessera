import { badRequest, json, notFound, readJson } from '../http';
import { recall } from './recall';
import {
  addRule,
  deleteRule,
  isSuppressed,
  loadRules,
  ruleTerms,
  updateRule,
} from './rules';
import { factStatusSql } from './facts';
import { dateOrder } from './dates';
import { summaryDateSpan } from '../../../src/lib/prompt/memoryBlock';
import { VISIBLE_PATH_SEQ_CTE } from '../branch';
import { renderMemoryBlock } from '../../../src/lib/prompt/memoryBlock';
import { estimateTokens } from '../../../src/lib/tokenEstimate';
import type { RecallHit } from '../../../src/lib/memoryTypes';
import { assistMemory } from './assist';
import { applyCompaction, parseClientOps, proposeCompaction } from './compact';

/**
 * HTTP surface for the memory viewer (`src/routes/Memory.tsx`).
 *
 * Three routes reach these functions, dispatched from `worker/src/index.ts` through
 * `worker/src/api/memory.ts`: `GET /api/chats/:id/memory`, `POST /api/memory/facts`, and
 * `PATCH`/`DELETE /api/memory/(facts|summaries)/:id`.
 *
 * Nothing here touches the prompt. Editing or deleting a memory changes only the
 * side tables; the message history is append-only and stays that way.
 */

interface SummaryRow {
  id: string;
  tier: 'scene' | 'arc';
  covers_from: number;
  covers_to: number;
  covers_date_from: string | null;
  covers_date_to: string | null;
  content: string;
  tokens: number | null;
  created_at: number;
  /** 1 when the reader removed it. Listed so it can be restored. */
  deleted: number;
}

interface FactRow {
  id: string;
  text: string;
  subject: string | null;
  status: 'active' | 'superseded';
  superseded_by: string | null;
  pinned: number;
  kind: 'fact' | 'event';
  /** The in-world date, verbatim, or null. */
  at: string | null;
  learned_at_seq: number;
  superseded_at_seq: number;
  created_at: number;
  /** 1 when the reader removed it. Listed so it can be restored. */
  deleted: number;
}

export async function listMemory(env: Env, chatId: string): Promise<Response> {
  const chat = await env.DB.prepare('SELECT id FROM chats WHERE id = ?')
    .bind(chatId)
    .first<{ id: string }>();
  if (!chat) return notFound('chat not found');

  const [summaries, facts, lastUser, rules] = await Promise.all([
    // Newest coverage first: the arc/scene you just made is the one you want to read.
    env.DB.prepare(
      // `deleted` rides back on the row rather than filtering it out: the panel lists a
      // removed memory so it can be restored, which is what makes the delete reversible.
      `SELECT id, tier, covers_from, covers_to, covers_date_from, covers_date_to, content, tokens, created_at, deleted
         FROM summaries WHERE chat_id = ? ORDER BY covers_from DESC`,
    )
      .bind(chatId)
      .all<SummaryRow>(),
    env.DB.prepare(
      // The status is RESOLVED, not raw. A fact superseded by a turn that has since left
      // the transcript is active again as far as the narrator is concerned, and a panel
      // that reported "superseded" for it would contradict the prompt it is explaining.
      `${VISIBLE_PATH_SEQ_CTE}
       SELECT id, text, subject, ${factStatusSql('facts')} AS status, superseded_by,
              pinned, kind, at, learned_at_seq, superseded_at_seq, created_at, deleted
         FROM facts WHERE chat_id = ?1 ORDER BY pinned DESC, created_at`,
    )
      .bind(chatId)
      .all<FactRow>(),
    // What recall would be run against: the reader's most recent line. The same query
    // `buildPrompt` uses for the modes that do not carry new text.
    env.DB.prepare(
      `SELECT content FROM messages
        WHERE chat_id = ? AND role = 'user'
        ORDER BY seq DESC LIMIT 1`,
    )
      .bind(chatId)
      .first<{ content: string }>(),
    loadRules(env, chatId).catch(() => []),
  ]);

  // The same call `buildPrompt` makes, with the same query and the same summary set, so
  // what this shows is what the narrator was actually given rather than a re-derivation of
  // it. Failures degrade to an empty block: the viewer must not 500 because recall could
  // not run.
  const query = lastUser?.content ?? '';
  const terms = ruleTerms(rules);
  let recalled: RecallHit[] = [];
  let rendered = '';
  try {
    recalled = query.length > 0
      ? await recall(env, chatId, query, 8, null, { suppressTerms: terms })
      : [];
    const keptSummaries = summaries.results.filter(
      (row) => !isSuppressed(row.content, terms),
    );
    rendered = renderMemoryBlock(
      {
        rules: rules.map((rule) => rule.text),
        // The same newest-three-by-coverage set the prompt builder takes, so the block is
        // the block rather than a recall-only excerpt of it. A rule removes the summaries
        // that still carry the retired behaviour.
        summaries: [...keptSummaries]
          .sort((a, b) => b.covers_to - a.covers_to)
          .slice(0, 3)
          .map((row) => ({
            kind: 'summary' as const,
            refId: row.id,
            text: row.content,
            score: 0,
            at: summaryDateSpan(row.covers_date_from, row.covers_date_to),
          })),
        facts: recalled.filter((hit) => hit.kind === 'fact'),
        events: recalled.filter((hit) => hit.kind === 'event'),
        recalled: recalled.filter((hit) => hit.kind !== 'fact' && hit.kind !== 'event'),
      },
      800,
      estimateTokens,
    );
  } catch (error) {
    console.warn(`[memory] viewer recall failed for chat=${chatId}: ${messageOf(error)}`);
  }

  // Order is pinned first — that is what pinning means, and it is not a date claim — then by
  // in-world date where one was recorded, falling back to the row's own insertion position.
  // The database ordered by `created_at` alone, which is when the row was WRITTEN: a
  // backfill, a regeneration, or a fact the reader added by hand all break the correspondence
  // between that and when the thing happened. A panel listing "what happened" in the order
  // the extractor happened to run fails at the one question its own heading asks.
  const byWorldDate = <T extends { at: string | null; created_at: number }>(rows: T[]): T[] =>
    [...rows].sort((a, b) => dateOrder(a.at, a.created_at) - dateOrder(b.at, b.created_at));

  const pinnedRows = facts.results.filter((row) => row.pinned === 1);
  const unpinnedRows = facts.results.filter((row) => row.pinned !== 1);

  return json({
    rules,
    summaries: summaries.results,
    facts: [...pinnedRows, ...byWorldDate(unpinnedRows)],
    recalled,
    rendered,
    query,
  });
}

/**
 * The newest memory job for a chat.
 *
 * Summaries appear in the viewer only once a job has been DELIVERED, so a chat whose
 * extraction is queued, running, or repeatedly failing looks exactly like a chat that has
 * nothing to remember. The panel shows one line from here for that reason — the state of
 * the work is otherwise invisible, and "nothing is happening" is the wrong conclusion to
 * draw from it.
 */
export async function listMemoryJobs(env: Env, chatId: string): Promise<Response> {
  const chat = await env.DB.prepare('SELECT id FROM chats WHERE id = ?')
    .bind(chatId)
    .first<{ id: string }>();
  if (!chat) return notFound('chat not found');

  const job = await env.DB.prepare(
    `SELECT kind, status, attempts, error, updated_at
       FROM jobs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(chatId)
    .first<{
      kind: string;
      status: string;
      attempts: number;
      error: string | null;
      updated_at: number;
    }>();

  return json({ job: job ?? null });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create a fact by hand.
 *
 * Facts are normally proposed by an extraction pass, but that pass is not part of this
 * milestone and a fact the user types themselves is still a fact: it belongs in
 * `facts` (searchable, pinnable) rather than nowhere. Without this the `pinned` and
 * `superseded` columns could never be exercised at all.
 */
export async function createFact(env: Env, req: Request): Promise<Response> {
  const body = await readJson<{
    chatId?: string;
    text?: string;
    subject?: string;
    pinned?: boolean;
    /** The in-world date, or absent for "no date". */
    at?: string;
    kind?: string;
  }>(req);
  if (!body?.chatId || typeof body.text !== 'string' || body.text.trim().length === 0) {
    return badRequest('chatId and text required');
  }

  const chat = await env.DB.prepare('SELECT id FROM chats WHERE id = ?')
    .bind(body.chatId)
    .first<{ id: string }>();
  if (!chat) return notFound('chat not found');

  // A hand-written row defaults to a fact; the reader can mark it an event so it renders
  // under "What happened" and is exempt from the supersede rules.
  const kind = body.kind === 'event' ? 'event' : 'fact';
  const at = typeof body.at === 'string' && body.at.trim().length > 0 ? body.at.trim() : null;

  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO facts (id, chat_id, text, subject, at, kind, status, pinned, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
  )
    .bind(
      id,
      body.chatId,
      body.text.trim(),
      typeof body.subject === 'string' && body.subject.length > 0 ? body.subject : null,
      at,
      kind,
      body.pinned ? 1 : 0,
      Date.now(),
    )
    .run();

  return json({ id }, 201);
}

/**
 * Create a standing boundary by hand.
 *
 * The fake "fact" workaround was to add a pinned fact that says "stop doing X". That works
 * until a later extraction restates the habit as a fact, or until the old fact is recalled
 * under a heading that reads as current state. A rule is the real object.
 */
export async function createRule(env: Env, req: Request): Promise<Response> {
  const body = await readJson<{
    chatId?: string;
    text?: string;
    terms?: unknown;
  }>(req);
  if (!body?.chatId || typeof body.text !== 'string' || body.text.trim().length === 0) {
    return badRequest('chatId and text required');
  }

  const chat = await env.DB.prepare('SELECT id FROM chats WHERE id = ?')
    .bind(body.chatId)
    .first<{ id: string }>();
  if (!chat) return notFound('chat not found');

  const rule = await addRule(env, body.chatId, {
    text: body.text,
    terms: body.terms,
    source: 'manual',
  });
  if (!rule) return badRequest('text required');
  return json({ rule }, 201);
}

/** PATCH edits a rule's text, terms or active flag; DELETE removes it. */
export async function mutateRule(
  env: Env,
  req: Request,
  id: string,
): Promise<Response> {
  if (req.method === 'DELETE') {
    const ok = await deleteRule(
      env,
      new URL(req.url).searchParams.get('chatId') ?? '',
      id,
    );
    return ok ? json({ ok: true }) : notFound('rule not found');
  }
  if (req.method !== 'PATCH') return notFound();

  const body = await readJson<{
    chatId?: string;
    text?: unknown;
    terms?: unknown;
    active?: unknown;
  }>(req);
  if (!body?.chatId) return badRequest('chatId required');

  const ok = await updateRule(env, body.chatId, id, {
    text: body.text,
    terms: body.terms,
    active: body.active,
  });
  return ok ? json({ ok: true }) : notFound('rule not found');
}

/**
 * PATCH edits a fact's text, subject, pin or status; DELETE removes it. Summaries are
 * editable and deletable but carry no pin — a summary is derived text, and a pin on
 * derived text is the same as recalling it always, which `recall` deliberately does
 * not do.
 */
export async function mutateMemory(
  env: Env,
  req: Request,
  kind: string,
  id: string,
): Promise<Response> {
  if (kind !== 'facts' && kind !== 'summaries') return notFound();

  if (req.method === 'DELETE') {
    // A tombstone, not a DELETE. This was the only irreversible action in the panel — no
    // undo, and no record the memory had ever existed — while the rest of the table is
    // built on supersession precisely so that history stays auditable. A hard DELETE also
    // fires the FTS delete trigger and drops the text out of the index, so restoring would
    // need a rebuild; `deleted = 0` keeps the index row intact.
    await env.DB.prepare(`UPDATE ${kind} SET deleted = 1 WHERE id = ?`).bind(id).run();
    return json({ ok: true });
  }

  if (req.method !== 'PATCH') return notFound();

  if (kind === 'summaries') {
    const body = await readJson<{ content?: string; deleted?: boolean }>(req);
    // Restore is its own flag, separate from the text, so a tombstoned summary can be
    // brought back without re-typing it. The panel offers Restore on a removed row for the
    // same reason it offers it on a superseded one.
    if (body?.deleted === false) {
      await env.DB.prepare('UPDATE summaries SET deleted = 0 WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }
    if (typeof body?.content !== 'string' || body.content.trim().length === 0) {
      return badRequest('content required');
    }
    await env.DB.prepare('UPDATE summaries SET content = ? WHERE id = ?')
      .bind(body.content.trim(), id)
      .run();
    return json({ ok: true });
  }

  const body = await readJson<{
    text?: string;
    subject?: string | null;
    pinned?: boolean;
    status?: string;
    /** false restores a removed fact; there is no true, because DELETE is the removal. */
    deleted?: boolean;
    /** The in-world date, or null to clear it. */
    at?: string | null;
  }>(req);
  if (!body) return badRequest('invalid body');

  if (body.deleted === false) {
    await env.DB.prepare('UPDATE facts SET deleted = 0 WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }

  const sets: string[] = [];
  const values: Array<string | number | null> = [];

  if (body.at !== undefined) {
    sets.push('at = ?');
    values.push(typeof body.at === 'string' && body.at.trim().length > 0 ? body.at.trim() : null);
  }

  if (body.text !== undefined) {
    if (typeof body.text !== 'string' || body.text.trim().length === 0) {
      return badRequest('text must be a non-empty string');
    }
    sets.push('text = ?');
    values.push(body.text.trim());
  }
  if (body.subject !== undefined) {
    sets.push('subject = ?');
    values.push(typeof body.subject === 'string' && body.subject.length > 0 ? body.subject : null);
  }
  if (body.pinned !== undefined) {
    sets.push('pinned = ?');
    values.push(body.pinned ? 1 : 0);
  }
  if (body.status !== undefined) {
    if (body.status !== 'active' && body.status !== 'superseded') {
      return badRequest("status must be 'active' or 'superseded'");
    }
    sets.push('status = ?');
    values.push(body.status);
  }

  if (sets.length === 0) return badRequest('nothing to update');

  values.push(id);
  await env.DB.prepare(`UPDATE facts SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values)
    .run();
  return json({ ok: true });
}

/**
 * `POST /api/chats/:chatId/memory/assist` — rewrite the reader's memory box.
 *
 * Returns the proposed text and writes nothing. The reader sees it in the textarea and
 * decides; see `assist.ts` for why the helper never edits on its own.
 */
export async function assistMemoryRoute(
  env: Env,
  req: Request,
  chatId: string,
): Promise<Response> {
  const body = await readJson<{ text?: unknown; action?: unknown; instruction?: unknown }>(req);
  const action = body?.action;
  if (action !== 'tidy' && action !== 'compact' && action !== 'expand' && action !== 'custom') {
    return badRequest('action must be tidy, compact, expand or custom');
  }
  if (typeof body?.text !== 'string') return badRequest('text required');

  try {
    const text = await assistMemory(env, chatId, {
      text: body.text,
      action,
      instruction: typeof body.instruction === 'string' ? body.instruction : undefined,
    });
    return json({ ok: true, text });
  } catch (cause) {
    return json({ error: messageOf(cause) }, 502);
  }
}

/**
 * `POST /api/chats/:chatId/memory/compact` — propose a cleanup of the fact store.
 *
 * Reads one batch and writes nothing. The reader sees the diff and applies it; see
 * `compact.ts` for why the store needs this at all.
 */
export async function compactRoute(env: Env, chatId: string): Promise<Response> {
  const chat = await env.DB.prepare('SELECT id FROM chats WHERE id = ?')
    .bind(chatId)
    .first<{ id: string }>();
  if (!chat) return notFound('chat not found');

  try {
    return json({ proposal: await proposeCompaction(env, chatId) });
  } catch (cause) {
    return json({ error: messageOf(cause) }, 502);
  }
}

/** `POST /api/chats/:chatId/memory/compact/apply` — apply a reviewed proposal. */
export async function compactApplyRoute(
  env: Env,
  req: Request,
  chatId: string,
): Promise<Response> {
  const body = await readJson<{ ops?: unknown }>(req);
  const ops = parseClientOps(body?.ops);
  if (ops === null) return badRequest('ops must be an array of valid operations');

  try {
    return json({ ok: true, ...(await applyCompaction(env, chatId, ops)) });
  } catch (cause) {
    return json({ error: messageOf(cause) }, 502);
  }
}
