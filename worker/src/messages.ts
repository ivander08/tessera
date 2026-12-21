import type { Role } from '../../src/lib/prompt/types';
import { badRequest, json, notFound, readJson } from './http';
import { estimateTokens as estimate } from '../../src/lib/tokenEstimate';
import { learnProseBans } from './prose/learn';
import { clearProseStatus } from './prose/state';
import { loadPath } from './branch';
import type { BranchRow } from './branch';
import { BRANCH_COLUMNS } from './branch';

/**
 * Message lifecycle: swipes, edit, delete, regenerate, impersonate, continue.
 *
 * Two different kinds of operation, and conflating them was the source of several bugs:
 *
 *  - **In-place** — `edit` rewrites a row's text. It is a correction, not a branch, so the
 *    row keeps its id, its parent and its children. Nothing downstream moves.
 *  - **Versioned** — `regenerate` adds another VARIANT of one position, which is a sibling
 *    of the version it replaces. A variant is not a replacement: the original keeps its
 *    children, so a new variant shows a shorter scene until it grows its own continuation.
 *    That is the model, not a defect.
 *
 * The invariant every one of these preserves: a mutation never rewrites a row's text
 * *except* an edit, which is the one operation whose whole meaning is rewriting it.
 *
 * ## Positions are parents, not groups
 *
 * Two messages are versions of the same position exactly when they answer the same row.
 * That is the whole definition, and it is why the lifecycle keys on `parent_id` rather
 * than on a separate group id: a group column would be a second source of truth that
 * could disagree with the tree, and a regenerate writes a row whose group id does not
 * exist yet. The tree is already the authority for what the reader sees, so it is the
 * authority here too.
 *
 * Two consequences that matter:
 *
 *  - Swiping back is free and lossless. The alternative is still there, and so is
 *    everything that followed it.
 *  - Regenerating the LAST message costs almost nothing in cache terms, because every
 *    earlier message is byte-identical, so the provider's cached prefix still matches.
 *    Editing an older message necessarily invalidates the prefix from that point on —
 *    the model genuinely saw different text — and the meter will show it.
 */

interface MessageRow {
  seq: number;
  id: string;
  chat_id: string;
  /** The row this one answers. Null for an opening greeting. */
  parent_id: string | null;
  role: Role;
  content: string;
  active: number;
  source: string | null;
  /** The world-state snapshot written for this turn, when one was recorded. */
  state_json: string | null;
}

async function loadMessage(env: Env, chatId: string, id: string): Promise<MessageRow | null> {
  return await env.DB.prepare(
    'SELECT seq, id, chat_id, parent_id, role, content, active, source, state_json FROM messages WHERE id = ? AND chat_id = ?',
  )
    .bind(id, chatId)
    .first<MessageRow>();
}

/**
 * Every version of one position: the rows answering the same parent.
 *
 * Removed versions are excluded. `active = 0` alone cannot say "gone" — it also means "a
 * version you can swipe back to" — so a deleted row carries `deleted = 1` and leaves this
 * set entirely. Without that, deleting the current version promotes a survivor, and
 * deleting THAT one promotes the first back: a reader deleting through three versions
 * watches the one they removed first reappear.
 */
async function siblingsOf(env: Env, chatId: string, parentId: string | null): Promise<BranchRow[]> {
  // Targeted rather than a scan of the chat. This runs on every swipe, and a chat with a
  // long history should not pay for its length to move one position.
  if (parentId === null) {
    const { results } = await env.DB.prepare(
      `SELECT ${BRANCH_COLUMNS} FROM messages
        WHERE chat_id = ?1 AND parent_id IS NULL AND deleted = 0 ORDER BY seq`,
    )
      .bind(chatId)
      .all<BranchRow>();
    return results;
  }

  const { results } = await env.DB.prepare(
    `SELECT ${BRANCH_COLUMNS} FROM messages
      WHERE chat_id = ?1 AND parent_id = ?2 AND deleted = 0 ORDER BY seq`,
  )
    .bind(chatId, parentId)
    .all<BranchRow>();
  return results;
}

/**
 * Deactivates every active row at one position.
 *
 * Two messages are versions of the same position exactly when they share a parent, so the
 * position is the parent — no id list needed. That matters: the previous version bound one
 * parameter per sibling, and D1 rejects a statement with more than 100. A position with
 * 101 versions would have failed to swipe, regenerate or delete, and the failure would
 * look like a random 500 rather than a limit.
 *
 * `IS ?` rather than `= ?` because the opening's parent is NULL, and `= NULL` matches
 * nothing. A bound NULL works with `IS`, which is what lets one statement cover the root.
 *
 * Callers pass a statement rather than awaiting one so this can join their batch.
 */
function deactivatePosition(env: Env, chatId: string, parentId: string | null) {
  return env.DB.prepare(
    `UPDATE messages SET active = 0
      WHERE chat_id = ?1 AND parent_id IS ?2 AND active = 1`,
  ).bind(chatId, parentId);
}

/**
 * Appends a new version of a position and makes it the active one.
 *
 * The group is the parent, so the new row inherits it rather than minting one — that is
 * what keeps a regenerated reply in the same slot as the reply it replaced.
 */
async function addVersion(
  env: Env,
  chatId: string,
  parentId: string | null,
  role: Role,
  content: string,
  speaker: string | null = null,
  source: string | null = null,
): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();

  // Deactivate the other versions of this position. Doing it here rather than at the
  // call site keeps the one-active-child invariant in a single place.
  //
  // The deactivation runs BEFORE the insert in the same batch, so it cannot switch off
  // the row just added.
  await env.DB.batch([
    deactivatePosition(env, chatId, parentId),
    env.DB.prepare(
      `INSERT INTO messages (id, chat_id, parent_id, role, content, content_tokens, active, speaker, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).bind(id, chatId, parentId, role, content, estimate(content), speaker, source, now),
    env.DB.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').bind(now, chatId),
  ]);
  return id;
}

interface SwipeBody {
  chatId?: string;
  id?: string;
  content?: string;
  direction?: 'next' | 'prev' | number;
}

/** Moves within a position: `next`/`prev` step, a number jumps to that index. */
export async function swipeMessage(env: Env, req: Request): Promise<Response> {
  const body = await readJson<SwipeBody>(req);
  if (!body?.chatId || !body.id) return badRequest('chatId and id required');

  const current = await loadMessage(env, body.chatId, body.id);
  if (!current) return notFound('message not found');

  const siblings = await siblingsOf(env, body.chatId, current.parent_id ?? null);

  if (siblings.length <= 1) {
    // Nothing to swipe to. Reporting the size lets the UI hide the arrows rather than
    // showing controls that do nothing.
    return json({ ok: true, index: 0, count: siblings.length, id: current.id });
  }

  const currentIndex = siblings.findIndex((row) => row.id === current.id);
  const target = resolveIndex(body.direction, currentIndex, siblings.length);
  const chosen = siblings[target];

  // Activating a version is the whole operation. Its continuation — if it has one — is
  // still in the table and becomes reachable again the moment this row is the active
  // child, which is what makes swiping back restore the messages that followed.
  //
  // The deactivation is by position, not by id list: `siblings.length` parameters would
  // breach D1's 100-parameter cap on a heavily regenerated position.
  await env.DB.batch([
    deactivatePosition(env, body.chatId, current.parent_id ?? null),
    env.DB.prepare('UPDATE messages SET active = 1 WHERE id = ?').bind(chosen.id),
  ]);

  // Swiping TO a repaired version is acceptance, stated with the arrows: what the
  // repair removed from the narration is worth learning, exactly as a hand edit is.
  // Swiping back to the original teaches nothing. Never let learning fail the swipe.
  if (chosen.source === 'prose') {
    const original = siblings.find((row) => row.source !== 'prose');
    if (original) {
      try {
        await learnProseBans(env, body.chatId, original.content, chosen.content);
      } catch (error) {
        console.warn(
          `[prose] learning from accepted repair failed for chat=${body.chatId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  return json({ ok: true, index: target, count: siblings.length, id: chosen.id });
}

function resolveIndex(direction: SwipeBody['direction'], current: number, count: number): number {
  if (typeof direction === 'number') {
    return Math.max(0, Math.min(count - 1, direction));
  }
  if (direction === 'prev') return (current - 1 + count) % count;
  // `next` and anything unrecognised advance. Wrapping means the arrows are never dead
  // ends, which is how swipes behave everywhere else.
  return (current + 1) % count;
}

interface EditBody {
  chatId?: string;
  id?: string;
  content?: string;
}

export async function editMessage(env: Env, req: Request): Promise<Response> {
  const body = await readJson<EditBody>(req);
  if (!body?.chatId || !body.id || typeof body.content !== 'string') {
    return badRequest('chatId, id and content required');
  }
  if (body.content.trim().length === 0) return badRequest('content must not be empty');

  const message = await loadMessage(env, body.chatId, body.id);
  if (!message) return notFound('message not found');

  // An edit REWRITES the row. It does not create a version of the position.
  //
  // Editing the text you already sent is a correction, not a branch. Making it a version
  // meant a reader who fixed a typo found their message had silently become swipeable —
  // "2/2" appeared on a turn that had one text — and the scene below it had moved to a
  // sibling. Nothing about correcting a word should change the shape of the conversation.
  //
  // The children need no reparenting, which is the point: they already answer this row, and
  // this row is still the one on the path.
  const content = body.content.trim();
  await env.DB.prepare(
    'UPDATE messages SET content = ?, content_tokens = ? WHERE id = ? AND chat_id = ?',
  )
    .bind(content, estimate(content), message.id, body.chatId)
    .run();

  // An edit invalidates the guard's verdict: the text it judged is gone. Clear it rather
  // than re-run detection on save — the reader can press Fix again if the new text still
  // has problems, and a chip describing the old text would be a lie.
  if (message.role === 'assistant') {
    await clearProseStatus(env, message.id);
  }

  // The edit is the strongest statement of taste the app gets. Feed it back, but only
  // from an assistant row: a reader correcting their own line is not teaching the narrator
  // anything, and learning their phrasing would ban the persona. Never let a learning
  // failure surface as a failed edit — the text is already saved.
  try {
    if (message.role === 'assistant') {
      await learnProseBans(env, body.chatId, message.content, content);
    }
  } catch (error) {
    console.warn(
      `[prose] learning from edit failed for chat=${body.chatId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return json({ ok: true, id: message.id });
}

interface DeleteBody {
  chatId?: string;
  id?: string;
}

/**
 * Deleting removes ONE version of a position, not the whole position.
 *
 * It used to deactivate every version at the position, on the reasoning that "delete this
 * turn" should take the turn and its continuation out together. That is right for the LAST
 * version and wrong for every other one: X on a swipe alternative destroyed the whole turn
 * and everything written after it, which a reader experiences as their scene silently
 * truncating. Measured on a real chat: deleting one of three versions of a reply removed
 * the reply AND the four turns that followed it.
 *
 * The removal is recorded as `deleted = 1`, not as `active = 0`. Those are different facts
 * — "gone" versus "not the current version" — and conflating them makes deleting twice
 * impossible: with only `active`, removing the current version promotes a survivor, and
 * removing that one promotes the first back. A reader deleting through three versions
 * would watch the one they removed first reappear.
 *
 * So:
 *
 *  - Other versions remain -> mark this one deleted, promote the newest survivor in its
 *    place, and the reader swipes on. The turn stays.
 *  - This was the last version -> mark it deleted, which empties the position and takes the
 *    turn out of the transcript with everything after it.
 *
 * The turns written after this one leave the scene with it, and they are not re-parented
 * onto the promoted version. They were written in answer to THIS version, so they belong
 * to it; the promoted version brings back its own continuation, which the walk already
 * follows. Re-parenting grafted one version's prose onto another version's reply — the
 * reader saw their own follow-up answered by text they had never been shown.
 *
 * Nothing is removed from the table either way. A hard DELETE would fire the FTS delete
 * trigger, so recall would lose the message, and it would leave a hole in `seq` that the
 * windowing walk has to reason about.
 */
export async function deleteMessage(env: Env, req: Request): Promise<Response> {
  const body = await readJson<DeleteBody>(req);
  if (!body?.chatId || !body.id) return badRequest('chatId and id required');

  const message = await loadMessage(env, body.chatId, body.id);
  if (!message) return notFound('message not found');

  const parentId = message.parent_id ?? null;
  const siblings = await siblingsOf(env, body.chatId, parentId);
  const survivors = siblings.filter((row) => row.id !== message.id);

  // The last version: the position empties, so the path walk stops there and the message
  // leaves the transcript with everything after it. `groupEmpty` tells the UI there is no
  // version left to show.
  if (survivors.length === 0) {
    await env.DB.prepare('UPDATE messages SET deleted = 1, active = 0 WHERE id = ? AND chat_id = ?')
      .bind(message.id, body.chatId)
      .run();
    return json({ ok: true, groupEmpty: true });
  }

  // Another version takes over. The newest survivor is the natural successor: it is the
  // most recently written text at this position, which is what the reader last asked for.
  const successor = survivors[survivors.length - 1];

  // Only an ACTIVE row needs a successor promoted. X-ing an inactive version is a pure
  // removal — promoting anything would leave two active children of one parent.
  if (message.active !== 1) {
    await env.DB.prepare('UPDATE messages SET deleted = 1 WHERE id = ? AND chat_id = ?')
      .bind(message.id, body.chatId)
      .run();
    return json({ ok: true, groupEmpty: false, id: successor.id });
  }

  // Deactivate the position, then promote the successor. Doing it by position rather than
  // by id is what keeps the one-active-child invariant even on a chat that already has two
  // active children from before this fix — the same self-healing shape `swipeMessage` uses.
  await env.DB.batch([
    deactivatePosition(env, body.chatId, parentId),
    env.DB.prepare('UPDATE messages SET deleted = 1 WHERE id = ? AND chat_id = ?')
      .bind(message.id, body.chatId),
    env.DB.prepare('UPDATE messages SET active = 1 WHERE id = ? AND chat_id = ?')
      .bind(successor.id, body.chatId),
  ]);

  // Not empty: the turn is still on screen, showing a different version.
  return json({ ok: true, groupEmpty: false, id: successor.id });
}

interface AddSwipeBody {
  chatId?: string;
  id?: string;
  content?: string;
  source?: string;
}

/**
 * Adds an alternative to a message's position and makes it active, returning the new
 * row's id.
 *
 * Split from the HTTP handler of the same name because the chat pipeline needs the
 * operation, not a Response. Returning JSON from the middle of a streaming turn would be
 * a category error.
 */
export async function addAlternativeRow(
  env: Env,
  chatId: string,
  targetId: string,
  content: string,
  speaker: string | null = null,
  source: string | null = null,
): Promise<string> {
  const message = await loadMessage(env, chatId, targetId);
  if (!message) throw new Error('message not found');

  return await addVersion(
    env,
    chatId,
    message.parent_id ?? null,
    message.role,
    content,
    speaker,
    source,
  );
}

/** Appends an alternative to a position without changing which one is active. */
export async function addAlternative(env: Env, req: Request): Promise<Response> {
  const body = await readJson<AddSwipeBody>(req);
  if (!body?.chatId || !body.id || typeof body.content !== 'string') {
    return badRequest('chatId, id and content required');
  }

  const message = await loadMessage(env, body.chatId, body.id);
  if (!message) return notFound('message not found');

  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO messages (id, chat_id, parent_id, role, content, content_tokens, active, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind(
      id,
      body.chatId,
      message.parent_id,
      message.role,
      body.content,
      estimate(body.content),
      body.source === 'prose' ? 'prose' : null,
      now,
    )
    .run();

  return json({ ok: true, id });
}

/**
 * Adds a prose-guard version of a reply.
 *
 * `activate` is the difference between the button and auto mode. The button is a request,
 * so the corrected version becomes the one on screen and the model's original stays as the
 * other swipe. Auto runs while the reader is reading, so it must not swap the text under
 * them: the version is added inactive and only the swipe count changes.
 *
 * Either way the new row carries the target's state snapshot. A repair rewords the turn;
 * it does not move the scene — and without the copy the row inherits the snapshot from
 * before the turn, so the scene line under 2/2 reads as the previous scene instead of
 * this one.
 */
export async function addProseAlternative(
  env: Env,
  chatId: string,
  targetId: string,
  content: string,
  activate: boolean,
): Promise<string> {
  const message = await loadMessage(env, chatId, targetId);
  if (!message) throw new Error('message not found');

  let id: string;
  if (activate) {
    id = await addAlternativeRow(env, chatId, targetId, content, null, 'prose');
  } else {
    id = crypto.randomUUID();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO messages (id, chat_id, parent_id, role, content, content_tokens, active, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'prose', ?)`,
    )
      .bind(id, chatId, message.parent_id, message.role, content, estimate(content), now)
      .run();
  }

  if (message.state_json) {
    await env.DB.prepare('UPDATE messages SET state_json = ? WHERE id = ? AND chat_id = ?')
      .bind(message.state_json, id, chatId)
      .run();
  }
  return id;
}

/**
 * The end of the visible path, which is where an un-targeted regenerate or continue
 * attaches. Returns null for an empty chat.
 *
 * Deliberately not "the newest active row": once a chat branches, the newest row can
 * belong to an abandoned branch, and acting on it would edit a scene the reader cannot
 * see.
 */
export async function lastActiveMessage(env: Env, chatId: string): Promise<MessageRow | null> {
  const path = await loadPath(env, chatId);
  const tail = path[path.length - 1];
  if (!tail) return null;
  return await loadMessage(env, chatId, tail.id);
}

export { loadMessage };
export type { MessageRow };
