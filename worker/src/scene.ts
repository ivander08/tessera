import { badRequest, json, notFound, readJson } from './http';
import { getSettings } from './db';
import { updateState } from './state/update';
import type { StatePoint } from './turn';
import { parsePresetConfig } from '../../src/lib/presets/presetConfig';
import {
  summarizePromptList,
  type PromptListSummary,
} from '../../src/lib/presets/promptList';
import {
  DEFAULT_SCENE_SETUP,
  parseSceneSetup,
  type SceneSetup,
} from '../../src/lib/scene/setup';

/**
 * The per-chat scene setup: how fast time moves, who maintains the world state, and
 * whether the opening seeds it.
 *
 * A missing row is the DEFAULT, not an error. Every chat created before this existed has
 * no row, and so does a chat created without going through the wizard — both are ordinary
 * scenes that must work. So the read never writes: making a `GET` create a row would turn
 * every read of an unconfigured chat into a mutation, and the rest of this codebase keeps
 * read paths read-only.
 */

/** The stored document, or the defaults when the chat has never been configured. */
export async function loadSceneSetup(env: Env, chatId: string): Promise<SceneSetup> {
  const row = await env.DB.prepare('SELECT json FROM chat_scene_setup WHERE chat_id = ?')
    .bind(chatId)
    .first<{ json: string }>();
  if (!row) return { ...DEFAULT_SCENE_SETUP };

  try {
    return parseSceneSetup(JSON.parse(row.json));
  } catch {
    // A hand-edited or truncated row is "unconfigured", which is a working scene.
    return { ...DEFAULT_SCENE_SETUP };
  }
}

/**
 * The prompt-list summary for a chat's effective preset, or null.
 *
 * Resolves the preset the same way `loadEffectiveSettings` does: the chat's own preset,
 * else the default preset, else nothing. A preset with no prompt list returns null,
 * because that is the case where Tessera's own head and craft block still apply.
 */
export async function loadPromptListSummary(
  env: Env,
  chatPresetId: string | null,
): Promise<PromptListSummary | null> {
  const raw = await getSettings(env);
  const presetId = (chatPresetId ?? '').trim() || (raw.default_preset_id ?? '').trim();
  if (!presetId) return null;

  const row = await env.DB.prepare('SELECT id, name, config_json FROM presets WHERE id = ?')
    .bind(presetId)
    .first<{ id: string; name: string; config_json: string | null }>();
  if (!row) return null;

  const config = parsePresetConfig(row.config_json);
  const prompts = config.prompts ?? [];
  if (prompts.length === 0) return null;

  return {
    presetId: row.id,
    presetName: row.name,
    promptCount: prompts.length,
    entries: summarizePromptList(prompts, config.promptOrder ?? []),
  };
}

export async function getSceneSetup(env: Env, chatId: string): Promise<Response> {
  const chat = await env.DB.prepare('SELECT id, preset_id FROM chats WHERE id = ?')
    .bind(chatId)
    .first<{ id: string; preset_id: string | null }>();
  if (!chat) return notFound('chat not found');

  const row = await env.DB.prepare('SELECT updated_at FROM chat_scene_setup WHERE chat_id = ?')
    .bind(chatId)
    .first<{ updated_at: number }>();
  const [setup, promptList] = await Promise.all([
    loadSceneSetup(env, chatId),
    loadPromptListSummary(env, chat.preset_id),
  ]);

  return json({ setup, updatedAt: row?.updated_at ?? 0, promptList });
}

/**
 * Merges a partial setup over what is stored.
 *
 * A merge rather than a replacement so the wizard can save one answer at a time, and so a
 * client that does not know about a field added later cannot erase it by omitting it.
 * Values pass through `parseSceneSetup`, so an unknown enum member falls back to the
 * default for that field instead of being stored.
 */
export async function patchSceneSetup(env: Env, chatId: string, req: Request): Promise<Response> {
  const chat = await env.DB.prepare('SELECT id FROM chats WHERE id = ?')
    .bind(chatId)
    .first<{ id: string }>();
  if (!chat) return notFound('chat not found');

  const body = await readJson<Record<string, unknown>>(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return badRequest('a JSON object of setup fields is required');
  }

  const current = await loadSceneSetup(env, chatId);
  // The stored value is both the base and the fallback: a field the body does not mention
  // is left alone, and so is one the body supplies an invalid value for. Resetting either
  // to the built-in default would let a client that does not know about a field — or a
  // typo in an enum — silently undo a choice the reader made.
  const merged = parseSceneSetup({ ...current, ...body }, current);
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
  )
    .bind(chatId, JSON.stringify(merged), now)
    .run();

  return json({ setup: merged, updatedAt: now });
}

/**
 * Adds learned stock beats to a chat's prose ban list.
 *
 * A direct write, not a Request: the learning pass runs inside `editMessage`, where a
 * `Response` would be a category error. The same upsert as `patchSceneSetup` keeps the row
 * in the shape the parser expects, and `parseSceneSetup` is still the validator on the way
 * out — the merge is built from an already-parsed document, so there is no path here that
 * can store an unknown enum.
 *
 * Returns the merged list so the caller can report what changed.
 */
export async function addProseBans(
  env: Env,
  chatId: string,
  candidates: string[],
): Promise<string[]> {
  const setup = await loadSceneSetup(env, chatId);
  const merged = [
    ...new Set([
      ...setup.proseBans,
      ...candidates
        .map((candidate) => candidate.trim().toLowerCase())
        .filter((candidate) => candidate.length >= 3 && candidate.length <= 80),
    ]),
  ].slice(0, 32);
  if (merged.length === setup.proseBans.length) return setup.proseBans;

  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO chat_scene_setup (chat_id, json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
  )
    .bind(chatId, JSON.stringify({ ...setup, proseBans: merged }), now)
    .run();
  return merged;
}

/**
 * Runs the per-turn state update, unless the reader turned it off.
 *
 * The gate lives here rather than at the call site because it is policy about the setting,
 * and because it is the thing worth testing: `off` must mean no call at all, not a call
 * whose result is discarded. `manual` deliberately still runs — it maintains time and
 * place, and the reader corrects anything wrong in the panel — so there is no third branch.
 */
export async function maybeUpdateState(
  env: Env,
  chatId: string,
  lastExchange: { user: string; assistant: string },
  messageId?: string | null,
  /** Where the state is read from — the turn's anchor on the visible path. */
  point?: StatePoint | null,
): Promise<{ applied: boolean; reason?: string }> {
  const setup = await loadSceneSetup(env, chatId);
  if (setup.stateMode === 'off') return { applied: false, reason: 'state mode is off' };
  return updateState(env, chatId, lastExchange, setup, messageId, point ?? null);
}
