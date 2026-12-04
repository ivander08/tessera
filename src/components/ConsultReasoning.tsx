import { useId } from 'react';

/**
 * The consultant's reasoning switch.
 *
 * The narrator runs with reasoning off because the reader watches the prose, not a trace.
 * A consultant is different: it is asked to diagnose a long chat, and the model's own
 * thinking is often where the cause is found. This is a per-surface choice, not a preset
 * edit, and it defaults on so a fresh install gets the better answer.
 */
export function readConsultReasoning(surface: 'chat' | 'card'): boolean {
  try {
    const value = window.localStorage.getItem(`tessera.consult.reasoning.${surface}`);
    return value === null ? true : value === '1';
  } catch {
    return true;
  }
}

export function storeConsultReasoning(surface: 'chat' | 'card', value: boolean): void {
  try {
    window.localStorage.setItem(
      `tessera.consult.reasoning.${surface}`,
      value ? '1' : '0',
    );
  } catch {
    // A private-mode browser that refuses storage still gets the in-memory choice.
  }
}

export function ConsultReasoningToggle({
  value,
  onChange,
  disabled = false,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      title="Let the model think before answering. Slower, but better at diagnosing a long chat."
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        fontSize: 'var(--text-xs)',
        color: 'var(--muted)',
        cursor: disabled ? 'default' : 'pointer',
        userSelect: 'none',
        whiteSpace: 'nowrap',
      }}
    >
      <input
        id={id}
        type="checkbox"
        checked={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        style={{ margin: 0 }}
      />
      Reasoning
    </label>
  );
}
