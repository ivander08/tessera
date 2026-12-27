import { useMemo, useState } from 'react';
import type {
  PresetPrompt,
  PresetPromptOrderEntry,
} from '../lib/presets/promptList';

/**
 * The toggle list for an imported SillyTavern / Freaky Frankenstein prompt stack.
 *
 * `enabled` flags are edited here, and so is the prompt text itself when the caller
 * passes `onPromptsChange`: FF's own prompts invite tweaking (its Total Output Length
 * toggle says so in its opening comment), and the stored stack is the reader's copy to
 * edit. Without the callback the text stays read-only, as it was when this editor only
 * previewed entries. Rows keep the preset's own order, and a search box is provided
 * because FF 5.6 has 65 entries.
 */
export function PromptListEditor({
  prompts,
  order,
  onChange,
  onPromptsChange,
}: {
  prompts: PresetPrompt[];
  order: PresetPromptOrderEntry[];
  onChange: (next: PresetPromptOrderEntry[]) => void;
  onPromptsChange?: (next: PresetPrompt[]) => void;
}) {
  const [filter, setFilter] = useState('');
  const [preview, setPreview] = useState<string | null>(null);

  const byIdentifier = useMemo(
    () => new Map(prompts.map((prompt) => [prompt.identifier, prompt])),
    [prompts],
  );

  // Complete the order in memory when an older row predates a prompt: every prompt stays
  // reachable, and the order stays the authority.
  const rows = useMemo(() => {
    const seen = new Set(order.map((row) => row.identifier));
    const missing = prompts
      .filter((prompt) => !seen.has(prompt.identifier))
      .map((prompt) => ({ identifier: prompt.identifier, enabled: false }));
    return [...order, ...missing].filter((row) => byIdentifier.has(row.identifier));
  }, [order, prompts, byIdentifier]);

  const enabledCount = rows.filter((row) => row.enabled).length;
  const query = filter.trim().toLowerCase();
  const visible = query.length === 0
    ? rows
    : rows.filter((row) => {
        const prompt = byIdentifier.get(row.identifier);
        if (!prompt) return false;
        return (
          prompt.name.toLowerCase().includes(query) ||
          prompt.identifier.toLowerCase().includes(query) ||
          prompt.content.toLowerCase().includes(query)
        );
      });

  function setEnabled(identifier: string, enabled: boolean) {
    onChange(
      rows.map((row) => (row.identifier === identifier ? { ...row, enabled } : row)),
    );
  }

  function setAll(enabled: boolean) {
    onChange(rows.map((row) => ({ ...row, enabled })));
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[var(--text-sm)] font-semibold uppercase tracking-wide text-[var(--ink-dim)]">
          Prompt list
        </h3>
        <span className="text-[var(--text-xs)] text-[var(--ink-faint)]">
          {rows.length} entries · {enabledCount} on
        </span>
      </div>
      <p className="form-hint" style={{ marginTop: 0 }}>
        Imported from the preset file. Toggling changes only whether an entry is sent
        {onPromptsChange
          ? ' — open an entry to edit its text; edits save with the preset.'
          : ' — the prompt text is kept verbatim.'}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <input
          className="field"
          style={{ maxWidth: 260 }}
          placeholder="Filter prompts…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <button type="button" className="btn quiet min-h-10" onClick={() => setAll(true)}>
          All on
        </button>
        <button type="button" className="btn quiet min-h-10" onClick={() => setAll(false)}>
          All off
        </button>
      </div>

      <div className="space-y-2">
        {visible.map((row) => {
          const prompt = byIdentifier.get(row.identifier);
          if (!prompt) return null;
          const badges: string[] = [];
          if (prompt.marker) badges.push('marker');
          if (prompt.injectionPosition === 1) {
            badges.push(`in-chat @ depth ${prompt.injectionDepth ?? 4}`);
          }
          if (prompt.systemPrompt) badges.push('main');
          if (prompt.content.length === 0) badges.push('empty');
          const open = preview === row.identifier;

          return (
            <div key={row.identifier} className="panel panel-pad" style={{ padding: '10px 12px' }}>
              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-1 h-5 w-5 shrink-0"
                  checked={row.enabled}
                  aria-label={`Enable ${prompt.name}`}
                  onChange={(event) => setEnabled(row.identifier, event.target.checked)}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-[var(--text-sm)]">{prompt.name}</div>
                  <div className="text-[var(--text-xs)] text-[var(--ink-faint)]">
                    {prompt.role}
                    {badges.length > 0 && ` · ${badges.join(' · ')}`}
                    {` · ${prompt.content.length} chars`}
                  </div>
                </div>
                {prompt.content.length > 0 && (
                  <button
                    type="button"
                    className="btn quiet min-h-8"
                    onClick={() => setPreview(open ? null : row.identifier)}
                  >
                    {open ? 'Hide' : 'View'}
                  </button>
                )}
              </div>
              {open &&
                (onPromptsChange ? (
                  <textarea
                    className="field"
                    aria-label={`Edit ${prompt.name} prompt text`}
                    rows={12}
                    style={{
                      marginTop: 8,
                      width: '100%',
                      fontFamily: 'var(--font-data)',
                      fontSize: 'var(--text-xs)',
                      lineHeight: 1.5,
                    }}
                    value={prompt.content}
                    onChange={(event) =>
                      onPromptsChange(
                        prompts.map((candidate) =>
                          candidate.identifier === prompt.identifier
                            ? { ...candidate, content: event.target.value }
                            : candidate,
                        ),
                      )
                    }
                  />
                ) : (
                  <pre
                    className="md-pre"
                    style={{ marginTop: 8, maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap' }}
                  >
                    {prompt.content}
                  </pre>
                ))}
            </div>
          );
        })}
        {visible.length === 0 && (
          <p className="form-hint">No prompt matches “{filter}”.</p>
        )}
      </div>
    </section>
  );
}
