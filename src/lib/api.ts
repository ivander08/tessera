import { parseSse } from './sse';
import type { ReasoningEffort } from './reasoning';

const TOKEN_KEY = 'tessera.token';

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

/** Exposed so the UI can say where it is talking to when that is not obvious. */
export function apiOrigin(): string {
  return window.location.origin;
}

export class UnauthorizedError extends Error {
  constructor() {
    super('unauthorized');
  }
}

/** Thrown when the Worker is unreachable at all — a different fix from a 401. */
export class OfflineError extends Error {
  constructor(cause: string) {
    super(cause);
  }
}

/**
 * A fetch that carries the bearer token and resolves the API origin.
 *
 * Exported for the one caller that needs BYTES rather than JSON: the export endpoint is
 * authenticated and a plain `<a href>` cannot carry a header, so its response is fetched
 * here and handed to a blob URL. Everything else should use `apiJson`.
 */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');

  let res: Response;
  try {
    res = await fetch(`${path}`, { ...init, headers });
  } catch (error) {
    throw new OfflineError(error instanceof Error ? error.message : String(error));
  }

  if (res.status === 401) throw new UnauthorizedError();
  return res;
}

export async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await apiFetch(path, init);
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    throw new Error(`${res.status} ${path}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const message = typeof record?.error === 'string' ? record.error : `${res.status} ${path}`;
    throw new Error(message);
  }
  return parsed as T;
}

export type ChatFrame =
  | { type: 'delta'; text: string }
  /** Pre-first-token status: what the wait is doing before any text exists to show. */
  | { type: 'phase'; phase: 'assembling' | 'waiting' | 'thinking' }
  | { type: 'done'; messageId: string; usage: NormalizedUsage; costUsd: number | null; truncated: boolean }
  | { type: 'error'; message: string; code: string };

export interface NormalizedUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
}

/** Which part of the reply the stream has reached. Mirrors `ConsultPhase` in the worker. */
export type ConsultPhase = 'say' | 'question' | 'card' | 'planning' | 'reading';

/**
 * The consult stream's protocol. Shared by BOTH consultants — the card consultant and the
 * chat consultant — because it is one problem: a streamed turn with a progress phase.
 * Separate from the chat stream's `ChatFrame` union above; the two share only the
 * `data: <json>\n\n` envelope.
 *
 * Generic over the turn, defaulting to `unknown`: the card consultant's turn is a card and
 * the chat consultant's is advice about a scene, and the two payloads have no field in
 * common. Each caller names its own type at the point it reads the frame.
 */
export type ConsultFrame<T = unknown> =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  /** Which part of the reply is being written. Progress, not content. */
  | { type: 'phase'; phase: ConsultPhase }
  | { type: 'turn'; turn: T }
  | { type: 'error'; message: string; code: string };

/**
 * The forge consultant's stream. Separate from `streamChat` rather than a generalisation of
 * it: `streamChat` hard-codes the path and the `{chatId, content, mode, targetId}` body, and
 * the two have no field in common.
 */
export async function streamConsult(
  body: {
    mode: 'draft' | 'consult';
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    card?: unknown;
    /** The model picked in the pane, or undefined for the configured side-channel pair. */
    model?: string;
    /** The gateway that model belongs to. The id alone is ambiguous across providers. */
    provider?: string;
    /** The reasoning effort for this consult. */
    reasoning?: ReasoningEffort;
  },
  onFrame: (frame: ConsultFrame) => void,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const res = await apiFetch('/api/forge/consult', {
    method: 'POST',
    body: JSON.stringify(body),
    signal: options.signal,
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`${res.status}: ${text.slice(0, 300)}`);
  }

  for await (const event of parseSse(res.body)) {
    let frame: ConsultFrame;
    try {
      frame = JSON.parse(event.data) as ConsultFrame;
    } catch {
      continue;
    }
    onFrame(frame);
  }
}

/**
 * The chat consultant's stream: the same frame protocol as the card consultant's, over a
 * chat's own context rather than a card.
 */
export async function streamChatConsult<T>(
  chatId: string,
  body: {
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    /** The model picked in the dock, or undefined for the configured side-channel pair. */
    model?: string;
    /** The gateway that model belongs to. */
    provider?: string;
    /** The dock's mode: next-line advice, or a chat diagnosis. */
    mode?: 'advise' | 'diagnose';
    /** The reasoning effort for this consult. */
    reasoning?: ReasoningEffort;
  },
  onFrame: (frame: ConsultFrame<T>) => void,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const res = await apiFetch(`/api/chats/${encodeURIComponent(chatId)}/advise`, {
    method: 'POST',
    body: JSON.stringify(body),
    signal: options.signal,
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`${res.status}: ${text.slice(0, 300)}`);
  }

  for await (const event of parseSse(res.body)) {
    let frame: ConsultFrame<T>;
    try {
      frame = JSON.parse(event.data) as ConsultFrame<T>;
    } catch {
      continue;
    }
    onFrame(frame);
  }
}

/** The four ways a turn can be produced. See `worker/src/turn.ts`. */
export type TurnMode = 'send' | 'regenerate' | 'impersonate' | 'continue';

/**
 * Streams a turn. Frames are the Worker's normalized protocol; the client never
 * sees a provider quirk.
 */
export async function streamChat(
  chatId: string,
  content: string,
  onFrame: (frame: ChatFrame) => void,
  options: {
    mode?: TurnMode;
    signal?: AbortSignal;
    targetId?: string | null;
    /** One-shot steering for this turn only ("more conflict"); never persisted. */
    steer?: string;
  } = {},
): Promise<void> {
  const res = await apiFetch('/api/chat', {
    method: 'POST',
    body: JSON.stringify({
      chatId,
      content,
      mode: options.mode ?? 'send',
      // Which message a `regenerate` or `continue` acts on. The server cannot infer it:
      // after a stopped or failed turn the chat's last row is the user's own message, so
      // "regenerate the last assistant reply" would be rejected as the wrong role. The
      // client knows which turn the button was pressed on, so it says so.
      targetId: options.targetId ?? null,
      // One-shot: rides the request, never stored — the next turn simply does not send it.
      steer: options.steer,
    }),
    signal: options.signal,
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`${res.status}: ${text.slice(0, 300)}`);
  }

  // The abort must reach the WIRE, not just the loop. Abandoning the generator leaves the
  // body's reader alive — the connection stays half-open, and the Worker never sees its own
  // `req.signal` fire. A stopped turn then keeps generating upstream and, if the reply
  // completes before the provider notices, persists a reply the reader had already
  // withdrawn: seventeen siblings under one user row, measured.
  try {
    for await (const event of parseSse(res.body)) {
      let frame: ChatFrame;
      try {
        frame = JSON.parse(event.data) as ChatFrame;
      } catch {
        continue;
      }
      onFrame(frame);
    }
  } catch (cause) {
    // Reader.cancel is what tears down the socket; a plain throw out of the iteration
    // leaves it intact. Without this, Stop only stops the CLIENT.
    if (options.signal?.aborted) await res.body.cancel().catch(() => {});
    throw cause;
  }
}
