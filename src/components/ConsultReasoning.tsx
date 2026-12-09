import { useId } from 'react';
import {
  REASONING_EFFORTS,
  parseReasoningEffort,
  type ReasoningEffort,
} from '../lib/reasoning';

/**
 * The consultant's reasoning control.
 *
 * `auto` sends no parameter; `off` suppresses thinking; low/medium/high use the gateway's
 * effort ladder where it has one. The narrator and background jobs stay off; this is a
 * per-consult choice, defaulting to whatever the model would do on its own.
 */
export function readConsultReasoning(surface: 'chat' | 'card'): ReasoningEffort {
  try {
    const value = window.localStorage.getItem(`tessera.consult.reasoning.${surface}`);
    // The previous control stored '1'/'0'. Keep those choices rather than silently
    // resetting everyone to auto.
    if (value === '1') return 'auto';
    if (value === '0') return 'off';
    return parseReasoningEffort(value ?? 'auto');
  } catch {
    return 'auto';
  }
}

export function storeConsultReasoning(
  surface: 'chat' | 'card',
  value: ReasoningEffort,
): void {
  try {
    window.localStorage.setItem(`tessera.consult.reasoning.${surface}`, value);
  } catch {
    // A private-mode browser that refuses storage still gets the in-memory choice.
  }
}

export function ConsultReasoningPicker({
  value,
  onChange,
  disabled = false,
}: {
  value: ReasoningEffort;
  onChange: (value: ReasoningEffort) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        fontSize: 'var(--text-xs)',
        color: 'var(--muted)',
        whiteSpace: 'nowrap',
      }}
      title="How much the model may think before answering. Auto leaves it to the model; Off is fastest."
    >
      <label
        htmlFor={id}
        className="consult-reasoning-label"
        style={{ cursor: disabled ? 'default' : 'pointer' }}
      >
        Reasoning
      </label>
      <select
        id={id}
        className="field"
        aria-label="Reasoning effort"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(parseReasoningEffort(event.target.value))}
        style={{
          width: 'auto',
          minWidth: 76,
          padding: '2px 6px',
          height: 26,
          fontSize: 'var(--text-xs)',
        }}
      >
        {REASONING_EFFORTS.map((entry) => (
          <option key={entry.value} value={entry.value}>
            {entry.label}
          </option>
        ))}
      </select>
    </span>
  );
}
