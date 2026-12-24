import type { Provider } from './types';

/**
 * The reasoning rungs opencode-go destinations use, in increasing order.
 *
 * opencode-go fronts many upstreams, each with its own ladder; the model catalogue
 * advertises them under `capabilities.reasoning.effort`. This union is what ranks a
 * requested effort against an accepted one.
 */
const EFFORT_RANK: Record<string, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/**
 * The ladder a model accepts, learned from its own 400. Keyed by `provider:model` —
 * the name we send, which is the name the next request will use.
 */
const learnedEfforts = new Map<string, string[]>();

/**
 * Models whose destination refuses to have thinking turned off at all, in its own
 * dialect: `[unsupported_value] Thinking cannot be disabled for this model.` No ladder
 * is named in that refusal — the only remedy is omitting `reasoning_effort` entirely
 * and letting the model think at its default. Keyed like `learnedEfforts`.
 */
const thinkingLocked = new Set<string>();

/** Savant-shaped refusal of a disabled-thinking request. */
const THINKING_CANNOT_DISABLE = /thinking cannot be disabled/i;

/**
 * The nearest rung a model accepts for the effort asked for.
 *
 * `off` arrives as "none"; a model whose ladder carries no off rung (muse-ember-1.1
 * starts at "minimal") gets its lowest rung — the quietest it can be — rather than an
 * unsupported value that fails the request. Explicit levels snap to the closest rank,
 * ties going lower because that is the cheaper side. Empty or incomparable ladders
 * return null so the caller drops the parameter instead of guessing.
 */
export function nearestEffort(desired: string, supported: readonly string[]): string | null {
  const wanted = EFFORT_RANK[desired];
  if (wanted === undefined || supported.length === 0) return null;

  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const option of supported) {
    const rank = EFFORT_RANK[option];
    if (rank === undefined) continue;
    const distance = Math.abs(rank - wanted);
    if (distance < bestDistance || (distance === bestDistance && rank < bestRank)) {
      best = option;
      bestDistance = distance;
      bestRank = rank;
    }
  }
  return best;
}

interface UnsupportedEffort {
  model: string;
  supported: string[];
}

/**
 * Reads opencode-go's rejection of a reasoning value:
 * `reasoning_effort 'none' is not supported for model 'muse-ember-1.1'.
 *  Supported values: [minimal, low, medium, high, xhigh, max]`.
 */
const UNSUPPORTED_EFFORT =
  /reasoning_effort ['"]([^'"]+)['"] is not supported for model '([^']+)'\.\s*Supported values:\s*\[([^\]]*)\]/i;

function parseUnsupportedEffort(text: string): UnsupportedEffort | null {
  const match = UNSUPPORTED_EFFORT.exec(text);
  if (!match) return null;
  const supported = match[3]
    .split(',')
    .map((value) => value.trim().replace(/^['"]|['"]$/g, ''))
    .filter((value) => value.length > 0);
  return supported.length > 0 ? { model: match[2], supported } : null;
}

/**
 * Fetch a provider request, healing opencode-go's per-model reasoning ladder once.
 *
 * opencode-go delegates each model to a destination with its own allowed effort
 * values, and a value outside that ladder fails the entire request with a 400
 * (`reasoning_effort 'none' is not supported for model 'muse-ember-1.1'`). Our
 * "reasoning off" spelling is `none`, so a model whose ladder starts at `minimal`
 * rejected every side-channel and narrator call that tried to turn reasoning off.
 *
 * When that specific 400 comes back, the supported ladder is read from the error, the
 * body is re-mapped to the nearest allowed rung, and the request is sent once more.
 * The ladder is remembered per model so later requests start on an allowed value
 * directly — one wasted round-trip per model per process, not one per call.
 *
 * A second refusal shape carries no ladder: a destination whose thinking cannot be
 * disabled at all (`[unsupported_value] Thinking cannot be disabled for this model.`).
 * There the retry omits `reasoning_effort` instead of remapping it, and that too is
 * remembered per model.
 *
 * Every other failure and every other provider passes straight through untouched.
 */
export async function fetchProviderRequest(
  provider: Provider,
  model: string,
  url: string,
  init: RequestInit,
): Promise<Response> {
  if (provider.id !== 'opencode-go' || typeof init.body !== 'string') {
    return fetch(url, init);
  }

  const body = JSON.parse(init.body) as Record<string, unknown>;
  const key = `${provider.id}:${model}`;

  const known = learnedEfforts.get(key);
  if (known && typeof body.reasoning_effort === 'string') {
    const mapped = nearestEffort(body.reasoning_effort, known);
    if (mapped === null) delete body.reasoning_effort;
    else body.reasoning_effort = mapped;
  }
  if (thinkingLocked.has(key) && body.reasoning_effort === 'none') {
    delete body.reasoning_effort;
  }

  const send = (payload: Record<string, unknown>) =>
    fetch(url, { ...init, body: JSON.stringify(payload) });

  const first = await send(body);
  if (first.status !== 400 || typeof body.reasoning_effort !== 'string') return first;

  let text = '';
  try {
    text = await first.clone().text();
  } catch {
    return first;
  }
  const rejected = parseUnsupportedEffort(text);
  if (!rejected) {
    // Savant-shaped refusal: no ladder to remap onto, only "do not ask me to turn
    // thinking off". Retry once with the parameter omitted — the destination's own
    // default — and remember, so later calls skip the wasted 400.
    if (body.reasoning_effort === 'none' && THINKING_CANNOT_DISABLE.test(text)) {
      thinkingLocked.add(key);
      delete body.reasoning_effort;
      return send(body);
    }
    return first;
  }

  learnedEfforts.set(key, rejected.supported);
  const mapped = nearestEffort(String(body.reasoning_effort), rejected.supported);
  if (mapped === null) delete body.reasoning_effort;
  else body.reasoning_effort = mapped;
  return send(body);
}
