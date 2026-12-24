import { loadEffectiveSettings } from './effective';
import type { ChatSettings } from './db';
import { keyErrorMessage, loadProviderKey } from './keys';
import { getProvider } from './providers';
import { fetchProviderRequest } from './providers/request';
import type { Provider, WireMessage } from './providers/types';
import { parseSse } from '../../src/lib/sse';
import { estimateTokens } from '../../src/lib/tokenEstimate';
import type { ReasoningEffort } from '../../src/lib/reasoning';

/**
 * The "cheap model" used for side-channel work: memory summarization, world-state
 * patches, character drafting, and the character consultant. None of it is shown to
 * the user directly, so it must not consume the expensive narrator model's budget.
 *
 * One convention, shared by every side-channel caller:
 *   settings `cheapProvider` / `cheapModel`, falling back to `provider` / `model`.
 * Three separate conventions here would mean three places to configure the same
 * thing, and two of them would silently be wrong.
 */
export interface CheapModel {
  provider: string;
  model: string;
}

/**
 * The side-channel pair, from the settings it is handed.
 *
 * Null when the install has no model configured at all, which the callers turn into one
 * actionable message rather than a failed request.
 */
export function cheapFrom(settings: ChatSettings): CheapModel | null {
  const provider = settings.cheapProvider || settings.provider;
  const model = settings.cheapModel || settings.model;
  if (!provider || !model) return null;
  if (!getProvider(provider)) return null;
  return { provider, model };
}

export async function loadCheapModel(env: Env): Promise<CheapModel | null> {
  // The default preset, not the legacy settings row: the cheap pair is generation
  // configuration and lives with the rest of it. `loadEffectiveSettings` falls back to the
  // legacy row for an install with no preset, so this is the same value in that case.
  return cheapFrom(await loadEffectiveSettings(env, null));
}


export interface CompletionResult {
  text: string;
  /** The provider's reasoning channel, when it sent one. */
  reasoning?: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number | null;
  finishReason: string | null;
}

interface Prepared {
  provider: Provider;
  model: string;
  url: string;
  init: RequestInit;
}

/**
 * Trims a cheap call's input to the configured ceiling by DROPPING WHOLE MESSAGES.
 *
 * Never truncates a message's text, and that is the whole point. Two of the callers
 * (`summarize`, `extractFacts`) cover a fixed seq range and record that range as covered
 * when they finish; a summary generated from a silently clipped transcript would claim to
 * cover messages it never read, and nothing downstream could ever detect it. Dropping a
 * whole message is at least visible — the seq numbers the summarizer is handed make a gap
 * legible in the text.
 *
 * Index 0 is the instruction (system prompt, or the single user blob on a one-shot call)
 * and the last message is the thing being answered. Neither is ever dropped: a cheap call
 * with no instruction, or with nothing to answer, is worse than one that ran long. When
 * those two alone exceed the ceiling the call proceeds and says so, because refusing to
 * answer is not a better outcome than answering a slightly large prompt.
 *
 * Shedding order: conversation turns first, context blocks second. Old Q&A is disposable;
 * a context block is the scene itself. Dropping the character card while keeping four old
 * questions would be the wrong trade in exactly the case this guard exists for.
 *
 * `budget <= 0` means no ceiling.
 */
export function applyCheapContextBudget(messages: WireMessage[], budget: number): void {
  if (budget <= 0 || messages.length === 0) return;

  // Tracked incrementally rather than recomputed: the shedding loop below runs once per
  // dropped message, and re-estimating the whole prompt each time would make an
  // already-oversized input quadratic in its own length.
  let total = 0;
  for (const message of messages) total += estimateTokens(message.content);
  if (total <= budget) return;

  const drop = (index: number) => {
    total -= estimateTokens(messages[index].content);
    messages.splice(index, 1);
  };

  // Pass 1: the oldest conversation turn that is not the instruction and not the last
  // message.
  for (let index = 1; index < messages.length - 1; ) {
    if (total <= budget) break;
    if (messages[index].role === 'system') index++;
    else drop(index);
  }

  // Pass 2: the oldest remaining context block, still never index 0.
  while (messages.length > 2 && total > budget) drop(1);

  if (total > budget) {
    console.warn(
      `[cheap] prompt is ${total} estimated tokens against a ${budget}-token cheapContextBudget, ` +
        'and the instruction and the final message alone exceed it. Sending it unsplit rather ' +
        'than dropping either: raise cheapContextBudget, or shorten the input at its source.',
    );
  }
}

/**
 * Everything a side-channel call needs before it can be sent: the configured cheap model,
 * its provider, its decrypted key, and the request. Shared by `complete` (one shot,
 * buffered) and `streamCheap` (multi-turn, streamed) so the two cannot drift in how they
 * resolve a provider or report a missing key.
 *
 * Message construction: `messages` is the whole list when given; otherwise `system` (when
 * set) is pushed first and `user` second. That rule is what keeps `complete()`'s behaviour
 * byte-identical to what it was before this helper existed.
 */
async function prepare(
  env: Env,
  opts: {
    system?: string;
    user?: string;
    messages?: WireMessage[];
    maxTokens?: number;
    /**
     * The generation settings to resolve the side-channel pair from.
     *
     * The DEFAULT preset is the right answer for background work — memory, state — which
     * runs outside any chat. It is the WRONG answer when the work belongs to a chat: a
     * chat can attach its own preset, and that preset's cheap pair is the one the reader
     * chose for that scene. Measured: a chat on a preset naming deepseek-v4-pro kept
     * summarising with the default preset's glm-5-3-flash, so a model change appeared to
     * be ignored.
     */
    settings?: ChatSettings;
    /**
     * A model the CALLER chose, overriding the configured side-channel pair.
     *
     * The consultants are interactive: the reader is looking at the reply and can pick a
     * model for it. Resolving that choice from a preset meant a reader who wanted a stronger
     * model for one question had to edit the preset and change memory summarisation for
     * every chat, which nobody asked for. This is the override — the picker in the modal
     * sends it, and it does not touch anything background work reads.
     *
     * Only the model is taken; provider, key and knobs still come from the settings the
     * call resolved, so an override cannot silently reach a provider with no key.
     */
    model?: string;
    /** See `prepare`: the provider that model belongs to. */
    provider?: string;
    /** The consult's reasoning effort; background callers leave it unset (off). */
    reasoningEffort?: ReasoningEffort;
  },
): Promise<Prepared> {
  const settings = opts.settings ?? (await loadEffectiveSettings(env, null));
  const chosen = opts.model?.trim();
  // The picker lists every provider that has a key, so a chosen model names its own
  // provider. An unregistered one is ignored rather than trusted: that is what stops a
  // request body from reaching a gateway this install has no adapter for.
  const chosenProvider = opts.provider?.trim();
  const pair = cheapFrom(settings);
  const cheap = chosen || chosenProvider
    ? (() => {
        const provider =
          chosenProvider && getProvider(chosenProvider) ? chosenProvider : pair?.provider;
        const model = chosen || pair?.model;
        return provider && model ? { provider, model } : null;
      })()
    : pair;
  if (!cheap) {
    throw new Error(
      chosen
        ? 'No provider configured for the consultant model. Set the model pair on the default preset.'
        : 'No cheap model configured. Set the cheap model pair (or the model pair) on the default preset.',
    );
  }

  const provider = getProvider(cheap.provider);
  if (!provider) throw new Error(`Unknown provider: ${cheap.provider}`);

  const apiKey = await loadProviderKey(env, cheap.provider);
  if (!apiKey.ok) throw new Error(keyErrorMessage(cheap.provider, apiKey.reason));

  // `system` heads the list whenever it is set; `messages` is the conversation that follows
  // it, or `user` is the single turn. Keeping the system message first in BOTH paths is what
  // makes `complete()`'s behaviour byte-identical while letting `streamCheap` carry a system
  // prompt alongside a message list — dropping it there would send a bare conversation and
  // the model would answer as if it had never been told what it is.
  const messages: WireMessage[] = [];
  if (opts.system) messages.push({ role: 'system', content: opts.system });
  if (opts.messages) messages.push(...opts.messages);
  else messages.push({ role: 'user', content: opts.user ?? '' });

  applyCheapContextBudget(messages, settings.cheapContextBudget);
  const { url, init } = provider.buildRequest(
    {
      model: cheap.model,
      messages,
      stream: true,
      maxTokens: opts.maxTokens ?? 1024,
      knobs: settings.knobs,
      sessionId: 'side-channel',
      // Background work wants the answer and no trace; a consult can ask for a level and
      // gets it through the provider's own spelling. The body below only forces thinking
      // off when the resolved effort is off.
      disableReasoning: (opts.reasoningEffort ?? 'off') === 'off',
      reasoningEffort: opts.reasoningEffort ?? 'off',
    },
    apiKey.key,
  );

  return { provider, model: cheap.model, url, init };
}

/**
 * The body `buildRequest` built, with the transport-only flags every side-channel call
 * sets: `stream`, and the JSON response format.
 *
 * Reasoning-off is NOT set here. Each provider's `buildRequest` already spells it for its
 * own destination from the `disableReasoning`/`reasoningEffort` fields `prepare` passes it:
 * Kenari `enable_thinking: false`, OpenRouter `reasoning: { enabled: false }`, opencode-go
 * `reasoning_effort: "none"`. Blanket-injecting `enable_thinking: false` here was measured
 * failing on opencode-go — its openai-responses destinations reject the foreign key with
 * `400 enable_thinking: cannot be represented by openai-responses`. One adapter's flag is
 * never another gateway's synonym; the adapter owns the spelling.
 *
 * `buildRequest` always sets `stream: true` for the chat path, so `stream` is overridden
 * here on the already-built body rather than asked for again.
 */
function sideChannelBody(
  init: RequestInit,
  opts: { stream: boolean; json?: boolean },
): Record<string, unknown> {
  const body = { ...(JSON.parse(String(init.body)) as Record<string, unknown>) };
  body.stream = opts.stream;
  if (opts.json) body.response_format = { type: 'json_object' };
  return body;
}

/**
 * A single non-streaming completion on the cheap model.
 *
 * Non-streaming is deliberate: every caller here wants the whole answer before it can
 * act on it, and buffering removes a whole class of partial-JSON bugs.
 */
export async function complete(
  env: Env,
  opts: {
    system?: string;
    user: string;
    maxTokens?: number;
    json?: boolean;
    /** See `prepare`: a chat's own settings beat the default preset. */
    settings?: ChatSettings;
    /** See `prepare`: the model the caller chose, overriding the side-channel pair. */
    model?: string;
    /** See `prepare`: the provider that model belongs to. */
    provider?: string;
    /** The consult's reasoning effort; background callers leave it unset (off). */
    reasoningEffort?: ReasoningEffort;
  },
): Promise<CompletionResult> {
  const settings = opts.settings ?? (await loadEffectiveSettings(env, null));
  const requested = opts.maxTokens ?? 1024;
  const ceiling = sideChannelCeiling(settings, requested);
  let budget = Math.min(requested, ceiling);

  for (let attempt = 0; ; attempt += 1) {
    const { provider, model, url, init } = await prepare(env, { ...opts, settings, maxTokens: budget });
    const body = sideChannelBody(init, {
      stream: false,
      json: opts.json,
    });

    const res = await fetchProviderRequest(provider, model, url, {
      ...init,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      // Kenari's 401 is plain text, so the error reader — never `res.json()` — decides.
      throw new Error(provider.readError(res.status, await res.text().catch(() => '')));
    }

    const result = await readResponse(provider, res);
    /**
     * Same question, more room — until the ceiling is reached.
     *
     * A buffered call has no reader, so every retry is invisible; the guard that matters on the
     * streamed path (nothing has been shown yet) is trivially true here. Both budget-failure
     * shapes are covered: an empty reply and one cut off mid-document.
     */
    if (budget < ceiling && (spentTheBudget(result) || result.finishReason === 'length')) {
      budget = Math.min(budget * 2, ceiling);
      continue;
    }

    assertAnswered(result, model, budget);
    return result;
  }
}

/**
 * A streamed completion over a full message list.
 *
 * `complete()` is the single-shot, buffered sibling; this is for a conversation, where the
 * reply is long enough that a dead wait reads as a hang. `onDelta` is called with each text
 * fragment as it arrives, and the complete text is returned as well, so a caller that only
 * wants the end result can ignore the callback.
 */
export async function streamCheap(
  env: Env,
  opts: {
    system?: string;
    messages: WireMessage[];
    maxTokens?: number;
    json?: boolean;
    /** See `prepare`: a chat's own settings beat the default preset. */
    settings?: ChatSettings;
    /** See `prepare`: the model the caller chose, overriding the side-channel pair. */
    model?: string;
    /** See `prepare`: the provider that model belongs to. */
    provider?: string;
    /** The consult's reasoning effort; background callers leave it unset (off). */
    reasoningEffort?: ReasoningEffort;
    /** Called with each reasoning/thinking fragment, when the provider sends one. */
    onReasoning?: (text: string) => void;
  },
  onDelta?: (text: string) => void,
): Promise<CompletionResult> {
  const settings = opts.settings ?? (await loadEffectiveSettings(env, null));
  const requested = opts.maxTokens ?? 1024;
  const ceiling = sideChannelCeiling(settings, requested);
  let budget = Math.min(requested, ceiling);

  // Whether anything reached the caller. An escalation is only safe when nothing has, or the
  // retry would make the reader watch the same answer begin again.
  let streamed = false;
  const track = (text: string) => {
    if (text.length === 0) return;
    streamed = true;
    onDelta?.(text);
  };

  for (let attempt = 0; ; attempt += 1) {
    const { provider, model, url, init } = await prepare(env, { ...opts, settings, maxTokens: budget });
    const body = sideChannelBody(init, {
      stream: true,
      json: opts.json,
    });

    const res = await fetchProviderRequest(provider, model, url, {
      ...init,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(provider.readError(res.status, await res.text().catch(() => '')));
    }

    const result = await readResponse(provider, res, onDelta ? track : undefined, opts.onReasoning);
    /**
     * Climb to the ceiling, one doubling at a time — not one doubling and stop.
     *
     * Measured on prod after the ceiling became configurable: a call started at 4,096, emptied,
     * doubled to 8,192, emptied again, and then FAILED at 8,192 while the preset allowed
     * 32,768. The retry was gated on `attempt === 0`, so "raise the max tokens" did nothing
     * beyond the first doubling — the reader's exact complaint.
     *
     * Both shapes of budget failure are covered: an EMPTY reply (a reasoning model spent it all
     * thinking) and a reply CUT OFF mid-document (a card truncated halfway through its JSON),
     * which used to be final because `spentTheBudget` only matches the empty case.
     *
     * The guard is now on whether anything reached the reader, which is the only thing that
     * makes a retry visible. `streamCheap` tracks that itself; a buffered `complete` call has
     * no reader, so it may always retry.
     */
    if (!streamed && budget < ceiling && (spentTheBudget(result) || result.finishReason === 'length')) {
      budget = Math.min(budget * 2, ceiling);
      continue;
    }

    assertAnswered(result, model, budget);
    return result;
  }
}

/**
 * Reads a response into a `CompletionResult`, whichever shape it arrived in.
 *
 * Some providers ignore the `stream` flag and answer the other way, so the content type
 * decides how to read the body rather than the request that was sent. On the JSON path the
 * whole text is reported as a single delta, so a caller never sees a stream that produced
 * no deltas at all.
 */
async function readResponse(
  provider: Provider,
  res: Response,
  onDelta?: (text: string) => void,
  onReasoning?: (text: string) => void,
): Promise<CompletionResult> {
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream') && res.body) {
    return readStreamed(provider, res.body, onDelta, onReasoning);
  }

  const payload = (await res.json()) as {
    choices?: Array<{
      message?: { content?: string; reasoning?: string; reasoning_content?: string };
      finish_reason?: string;
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      cost?: number;
    };
  };

  const result: CompletionResult = {
    text: payload.choices?.[0]?.message?.content ?? '',
    reasoning:
      payload.choices?.[0]?.message?.reasoning ??
      payload.choices?.[0]?.message?.reasoning_content ??
      undefined,
    promptTokens: payload.usage?.prompt_tokens ?? 0,
    completionTokens: payload.usage?.completion_tokens ?? 0,
    costUsd: typeof payload.usage?.cost === 'number' ? payload.usage.cost : null,
    finishReason: payload.choices?.[0]?.finish_reason ?? null,
  };

  onDelta?.(result.text);
  if (result.reasoning) onReasoning?.(result.reasoning);
  return result;
}

/**
 * The most a side-channel call will escalate to when nothing is configured.
 *
 * A reasoning model that ignores `enable_thinking: false` spends the answer's budget on
 * `reasoning_content` and returns empty. Measured on prod: `deepseek-v4-pro` at 1400
 * tokens returned nothing, three attempts in a row, and the memory pipeline stopped for
 * the whole chat.
 *
 * This is a FLOOR on the cap, not the cap itself. `cheapMaxTokens` on the preset raises it,
 * because the two side-channel jobs have different appetites: a summary wants a few hundred
 * tokens while a card rewrite returns a 2,000-token JSON document. Measured on prod with the
 * fixed 4096: a consult asked for the whole card spent 4,096 tokens on one field and answered
 * nothing, then "used all 8192 tokens without producing an answer" once the consult asked for
 * more. The reader's own conclusion was "why not increase the max tokens … so we can use any
 * model", which is exactly right — the ceiling belongs to the job, not to the transport.
 */
const DEFAULT_SIDE_CHANNEL_MAX_TOKENS = 4096;

/**
 * The output ceiling for one side-channel call.
 *
 * A preset's `cheapMaxTokens` is the ceiling when it sets one. When it does not, the
 * transport's own 4096 applies as a floor for small background jobs — but it must not
 * clamp a call that explicitly asked for more. The consultants ask for 8192 because a
 * whole-card reply does not fit in 4096; clamping them to the background default made
 * every consult fail with "used all 4096 tokens without producing an answer" on a model
 * that reasons before answering — observed on SubQ Savant 1.5 at reasoning High, where
 * the hidden reasoning consumed the whole 4096 and no text was ever produced.
 */
function sideChannelCeiling(settings: ChatSettings, requested: number): number {
  return settings.cheapMaxTokens > 0
    ? settings.cheapMaxTokens
    : Math.max(DEFAULT_SIDE_CHANNEL_MAX_TOKENS, requested);
}

/**
 * Whether a reply is a reasoning model eating the allowance rather than an answer.
 *
 * Only the shape counts: empty content AND the provider reporting the length cap. An
 * empty reply that stopped for any other reason is a real failure and must not be retried
 * with more money.
 */
function spentTheBudget(result: CompletionResult): boolean {
  return result.text.trim().length === 0 && result.finishReason === 'length';
}

/**
 * A reply that hit the cap with nothing in it is not a parsing problem and must not be
 * reported as one. This is the shape a reasoning model produces when its budget runs out
 * mid-thought: the whole allowance went to `reasoning_content`, `content` is the empty
 * string, and the caller's JSON.parse reports "Unexpected end of JSON input" — which names
 * the symptom and hides the cause.
 */
function assertAnswered(result: CompletionResult, model: string, maxTokens: number): void {
  if (result.text.trim().length === 0 && result.finishReason === 'length') {
    throw new Error(
      `The ${model} reply used all ${maxTokens} tokens without producing an answer. ` +
        'Raise "Cheap output budget" in the preset, or pick a model that does not reason ' +
        'before answering.',
    );
  }
}

async function readStreamed(
  provider: Provider,
  body: ReadableStream<Uint8Array>,
  onDelta?: (text: string) => void,
  onReasoning?: (text: string) => void,
): Promise<CompletionResult> {
  let text = '';
  let reasoning = '';
  let promptTokens = 0;
  let completionTokens = 0;
  let costUsd: number | null = null;
  let finishReason: string | null = null;

  for await (const event of parseSse(body)) {
    if (event.data === '[DONE]') break;
    const frame = provider.parseFrame(event.data);
    if (!frame) continue;
    if (frame.error) throw new Error(frame.error);
    if (frame.text) {
      text += frame.text;
      onDelta?.(frame.text);
    }
    if (frame.reasoning) {
      reasoning += frame.reasoning;
      onReasoning?.(frame.reasoning);
    }
    if (frame.finishReason) finishReason = frame.finishReason;
    if (frame.usage) {
      promptTokens = frame.usage.promptTokens;
      completionTokens = frame.usage.completionTokens;
      costUsd = frame.usage.costUsd;
    }
  }

  return { text, reasoning, promptTokens, completionTokens, costUsd, finishReason };
}

/**
 * Strips a ```json fence and parses. Models add fences even when told not to, and a
 * fence is a formatting habit rather than a wrong answer — discarding a usable reply
 * over it wastes a call.
 *
 * A reply that fails to parse is repaired once and retried, for the one malformation that
 * is both common and unambiguous: a raw control character inside a string literal. A model
 * writing a multi-line `say` emits a real newline instead of `\n` often enough that it
 * killed a complete consult turn in practice — `JSON.parse` reports it as "Bad control
 * character in string literal". Escaping it is not a guess about intent: a literal newline
 * inside a string can only have meant a newline, and the alternative is throwing away a
 * finished answer. A reply that parses is never touched.
 */
export function parseJsonReply<T>(text: string): T {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/.exec(trimmed);
  const body = fenced ? fenced[1].trim() : trimmed;

  try {
    return JSON.parse(body) as T;
  } catch (error) {
    const repaired = escapeControlCharsInStrings(body);
    if (repaired === body) throw error;
    return JSON.parse(repaired) as T;
  }
}

/**
 * Escapes the control characters that are illegal inside a JSON string, leaving everything
 * outside a string — including the whitespace that makes the document readable — alone.
 *
 * The scan has to track string state rather than regex the whole document: a `"` inside a
 * string is escaped and must not flip the state, and a `\n` between two keys is perfectly
 * legal and must not be rewritten.
 */
function escapeControlCharsInStrings(text: string): string {
  const ESCAPES: Record<number, string> = {
    0x08: '\\b',
    0x09: '\\t',
    0x0a: '\\n',
    0x0c: '\\f',
    0x0d: '\\r',
  };

  let out = '';
  let inString = false;
  let afterBackslash = false;

  for (const char of text) {
    if (afterBackslash) {
      out += char;
      afterBackslash = false;
      continue;
    }

    if (char === '\\') {
      out += char;
      // Only inside a string does a backslash escape the next character.
      afterBackslash = inString;
      continue;
    }

    if (char === '"') {
      inString = !inString;
      out += char;
      continue;
    }

    const code = char.codePointAt(0) ?? 0;
    if (inString && code < 0x20) {
      out += ESCAPES[code] ?? `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }

    out += char;
  }

  return out;
}
