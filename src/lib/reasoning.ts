/**
 * The consult's reasoning choice.
 *
 * `auto` means "send no reasoning parameter and let the model/gateway default stand"; it is
 * the default because it preserves the behaviour a model already had. `off` is the only
 * level every provider can honour exactly; low/medium/high are sent where the gateway
 * exposes an effort ladder and degrade to the provider default where it does not.
 */
export type ReasoningEffort = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'max';

export const REASONING_EFFORTS: ReadonlyArray<{
  value: ReasoningEffort;
  label: string;
}> = [
  { value: 'auto', label: 'Auto' },
  { value: 'off', label: 'Off' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'max', label: 'Max' },
];

/** Accept the old boolean body as well as the current string. */
export function parseReasoningEffort(value: unknown): ReasoningEffort {
  if (value === true) return 'auto';
  if (value === false) return 'off';
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'none') return 'off';
    if (
      normalized === 'auto' ||
      normalized === 'off' ||
      normalized === 'low' ||
      normalized === 'medium' ||
      normalized === 'high' ||
      normalized === 'max'
    ) {
      return normalized;
    }
  }
  return 'auto';
}
