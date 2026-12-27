/** Shared row shapes returned by the Worker. */

import type { GuardViolation } from './prose/guard';
import type { WorldState } from './state/schema';

export interface CharacterSummary {
  id: string;
  name: string;
  /**
   * The card's own title, e.g. "Quill 25/09/2026". This is what the library lists and
   * what you search for; it is not what the reader sees in the transcript.
   */
  avatar: string | null;
  source_format: string;
  tokens: number | null;
  created_at: number;
  /**
   * CCv3's `nickname` — the name the character is called in the transcript. Distinct
   * from `name`, which is the card's title. Falls back to `name` when unset.
   */
  shownName?: string;
}

export interface ChatSummary {
  id: string;
  title: string | null;
  updated_at: number;
  character_id: string | null;
  character_name: string | null;
  character_avatar: string | null;
  preview: string | null;
}

export type ProseStatus =
  | 'clean'
  | 'issues'
  | 'queued'
  | 'repairing'
  | 'done'
  | 'failed';

/** The prose guard's state on the reply it inspected, as the transcript reports it. */
export interface MessageProse {
  status: ProseStatus;
  /** How many problems the detector found at inspection time. */
  count: number;
  /** Why the last repair failed. Present only for `failed`. */
  error?: string | null;
  /**
   * What the detector found, in the panel's words. This is the only place a
   * flag-only finding ("58% dialogue against a ceiling of 15%") can explain
   * itself: the note under the reply renders it, where before there was only a
   * badge count with nothing behind it.
   */
  violations?: GuardViolation[];
}

export interface MessageRow {
  seq: number;
  id: string;
  role: 'system' | 'user' | 'assistant';
  content: string;
  /**
   * The reader-facing rendering of `content` after the preset's display-side regex
   * scripts (Freaky Frankenstein's UI menus, coloured dialogue, relationship bars).
   * Absent when the scripts changed nothing; `content` is always the raw text.
   */
  display?: string;
  content_tokens: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cached_tokens: number | null;
  cost_usd: number | null;
  created_at: number;
  /**
   * Who wrote this assistant row, or null for the chat's own character.
   *
   * Null is the ordinary case: every row in a single-character scene, and every row
   * written before casts existed. A group reply is also null — it contains several
   * speakers, and the content carries the attribution.
   */
  speaker?: string | null;
  /** `'prose'` when the prose guard wrote this version; null for the model's own text. */
  source?: string | null;
  /** The prose guard's verdict on this reply. Absent when it never inspected the row. */
  prose?: MessageProse;
  /**
   * The world state as of this turn, when one was recorded.
   *
   * Null or absent for most rows: state advances on any completed turn that writes the
   * character's prose — a send, a regenerate, a recovery continue — and only when the
   * exchange actually changed something. A row without a snapshot inherits the most recent
   * one at or before it, which is what was true at the time.
   */
  state?: WorldState | null;
  /**
   * Alternative ids at this position, in order.
   *
   * Absent when the position has never been regenerated. The server omits it rather than
   * sending a one-element array containing the row's own id: on a real 617-message chat
   * that was 616 arrays of pure noise, 32 KB of the response. Absent and "length 1" mean
   * the same thing, so a reader must treat `undefined` as one version.
   */
  swipes?: string[];
  swipeIndex?: number;
}

export interface ChatCharacter {
  id: string;
  name: string;
  avatar: string | null;
  /** What the reader sees in the transcript. */
  shownName: string;
}

export interface ChatPersona {
  id: string;
  name: string;
  /** The persona's picture, when they have one. Null means the Avatar falls back to their initial. */
  avatar: string | null;
}

export interface ChatDetail {
  id: string;
  character_id: string | null;
  persona_id: string | null;
  title: string | null;
  preset_id: string | null;
  window_start_seq: number;
  session_id: string;
  created_at: number;
  updated_at: number;
  /**
   * The chat's prose-guard mode, folded into the transcript so the client can decide
   * whether a turn warrants one delayed refetch. The older rows omit it.
   */
  proseGuard?: 'off' | 'button' | 'auto';
}

/**
 * One page of a chat's transcript.
 *
 * The window is served from the END of the visible path — the reader is looking at the
 * newest turns — so the transcript is not the whole conversation and does not say how
 * long the conversation is. `hasMore` is the only promise the server makes about what is
 * out of view, and `oldestId` is how the client asks for it.
 */
export interface Transcript {
  chat: ChatDetail;
  character: ChatCharacter | null;
  persona: ChatPersona | null;
  messages: MessageRow[];
  /** True when older turns exist before the first message in `messages`. */
  hasMore: boolean;
  /** Id of the oldest returned message; pass as `cursor` to page backwards. */
  oldestId: string | null;
}

export interface ModelInfo {
  id: string;
  name?: string;
  context_length?: number;
  max_output_tokens?: number;
  supported_parameters?: string[];
  pricing?: Record<string, string | number | null>;
  /**
   * What the model can do, as the provider reports it.
   *
   * The list is 112 models wide and most of them cannot answer a consult: `gpt-image-2`,
   * `whisper-1`, `veo-3-1-lite` and `muse-video` are in there. Scrolling past them to find a
   * chat model is the picker's whole cost, so the ones that cannot chat are filtered out.
   */
  modalities?: { input?: string[]; output?: string[] };
  endpoints?: string[];
  /** opencode.ai's own classification; `chat` is the only kind a consult can use. */
  type?: string;
}

export interface ProviderKeyRow {
  provider: string;
  updated_at: number;
}
