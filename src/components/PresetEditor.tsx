import { useEffect, useRef, useState } from 'react';
import { apiJson } from '../lib/api';
import type { ModelInfo } from '../lib/apiTypes';
import { messageOf, useAsync, useUnsavedGuard } from '../lib/hooks';
import { PROVIDERS } from '../lib/providers';
import {
  PRESET_REASONING_EFFORTS,
  type PresetConfig,
  type PresetReasoningEffort,
} from '../lib/presets/presetConfig';
import {
  applyGlmFlashProfile,
  findOutputLengthPrompt,
  parseOutputLength,
  rewriteOutputLength,
  type OutputLengthRange,
} from '../lib/presets/ffImport';
import type { PresetPrompt, PresetPromptOrderEntry } from '../lib/presets/promptList';
import { KnobEditor } from './KnobEditor';
import { PromptListEditor } from './PromptListEditor';
import { useToast } from './Toast';

/** One preset, as `/api/presets/:id` returns it. */
export interface PresetDetail {
  id: string;
  name: string;
  knobs: Record<string, number | string | string[]>;
  /** Always complete: the Worker runs `parsePresetConfig` before it answers. */
  config: PresetConfig;
  created_at: number;
  updated_at: number;
}

/** One row of `/api/presets`. */
export interface PresetSummary {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
  /** `json_each` count over the stored knob map. */
  knob_count: number;
  /** `json_array_length` over `config.prompts`; 0 for an authored preset. */
  prompt_count?: number;
  /** SQLite 0/1, not a boolean — the column is an `(x IS NOT NULL)` expression. */
  has_config: number;
}

function lengthFieldStrings(range: OutputLengthRange | null): Record<keyof OutputLengthRange, string> {
  return {
    minParagraphs: range ? String(range.minParagraphs) : '',
    maxParagraphs: range ? String(range.maxParagraphs) : '',
    minWords: range ? String(range.minWords) : '',
    maxWords: range ? String(range.maxWords) : '',
  };
}

function lengthRangeFromFields(
  fields: Record<keyof OutputLengthRange, string>,
): OutputLengthRange | null {
  const read = (value: string) => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  };
  const minParagraphs = read(fields.minParagraphs);
  const maxParagraphs = read(fields.maxParagraphs);
  const minWords = read(fields.minWords);
  const maxWords = read(fields.maxWords);
  if (minParagraphs === null || maxParagraphs === null || minWords === null || maxWords === null) {
    return null;
  }
  if (minParagraphs > maxParagraphs || minWords > maxWords) return null;
  return { minParagraphs, maxParagraphs, minWords, maxWords };
}

/**
 * The preferred reply length as four numbers, writing back into the stored
 * Total Output Length prompt.
 *
 * The prompt text stays the single source of truth: these fields parse the range it
 * currently states and rewrite its numbers (separators and wording preserved). Editing
 * the prompt in the list above re-parses here, and editing here rewrites there — one
 * stored string, two lenses.
 */
function OutputLengthFields({
  prompts,
  order,
  onPromptsChange,
}: {
  prompts: PresetPrompt[];
  order: PresetPromptOrderEntry[];
  onPromptsChange: (next: PresetPrompt[]) => void;
}) {
  const prompt = findOutputLengthPrompt(prompts);
  const content = prompt?.content ?? '';
  const parsed = prompt ? parseOutputLength(content) : null;
  const [fields, setFields] = useState(() => lengthFieldStrings(parsed));
  const lastWritten = useRef<string | null>(null);

  useEffect(() => {
    if (content !== lastWritten.current) {
      setFields(lengthFieldStrings(parseOutputLength(content)));
    }
  }, [content]);

  if (!prompt) return null;
  const enabled =
    order.find((row) => row.identifier === prompt.identifier)?.enabled ?? true;

  function setField(key: keyof OutputLengthRange, value: string) {
    const next = { ...fields, [key]: value };
    setFields(next);
    const range = lengthRangeFromFields(next);
    if (!range) return;
    const rewritten = rewriteOutputLength(content, range);
    if (rewritten && rewritten !== content) {
      lastWritten.current = rewritten;
      onPromptsChange(
        prompts.map((candidate) =>
          candidate.identifier === prompt!.identifier
            ? { ...candidate, content: rewritten }
            : candidate,
        ),
      );
    }
  }

  const inputs: Array<{ key: keyof OutputLengthRange; label: string }> = [
    { key: 'minParagraphs', label: 'Min paragraphs' },
    { key: 'maxParagraphs', label: 'Max paragraphs' },
    { key: 'minWords', label: 'Min words' },
    { key: 'maxWords', label: 'Max words' },
  ];

  return (
    <div className="space-y-2">
      <span className="eyebrow">Preferred response length</span>
      <p className="form-hint" style={{ marginTop: 0 }}>
        {parsed === null
          ? 'No paragraph/word range found in the Total Output Length prompt — edit its numbers in the prompt text above.'
          : enabled
            ? 'Writes the paragraph and word range into the Total Output Length prompt above. Edit the prompt text manually any time; these fields follow it.'
            : 'The Total Output Length prompt is currently off, so no length rule is sent. These numbers apply if you turn it back on.'}
      </p>
      <div className="flex flex-wrap gap-3">
        {inputs.map((input) => (
          <label key={input.key} className="space-y-1">
            <span className="form-label">
              <span>{input.label}</span>
            </span>
            <input
              className="field"
              type="number"
              min={1}
              inputMode="numeric"
              style={{ width: 110 }}
              value={fields[input.key]}
              disabled={parsed === null}
              aria-label={input.label}
              onChange={(event) => setField(input.key, event.target.value)}
            />
          </label>
        ))}
      </div>
    </div>
  );
}

/**
 * Edits one preset: its sampler knobs and its `PresetConfig`.
 *
 * The two halves are edited together because they are one object to the user, but they
 * are stored in two columns and mean different things. Knobs are sent to the provider
 * and either accepted or refused, so they are gated on the selected model's advertised
 * support — a preset is authored against a model, and a control that cannot take effect
 * is worse than no control. The config is prompt structure, and is independent of the
 * model entirely.
 */
export function PresetEditor({
  preset,
  onSaved,
  onCancel,
}: {
  preset: PresetDetail;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [config, setConfig] = useState<PresetConfig>(preset.config);
  const settings = useAsync(
    () => apiJson<{ provider?: string; model?: string }>('/api/settings'),
    [],
  );
  // The preset's own pair is what it will send with, so knob support is gated on THAT —
  // falling back to whatever the install still carries while it has not been migrated.
  const provider = config.provider || (settings.data?.provider ?? '');
  const model = config.model || (settings.data?.model ?? '');
  const models = useAsync(
    () => (provider ? apiJson<ModelInfo[]>(`/api/models/${provider}`) : Promise.resolve([])),
    [provider],
  );

  const [name, setName] = useState(preset.name);
  // Knob support is decided against the model chosen in Settings, so the editor needs
  // the same provider/model pair the chat will send with. KnobEditor takes the numeric
  // half as JSON text and owns the support gating; this component owns the rest.
  const [knobsJson, setKnobsJson] = useState(() => JSON.stringify(numericKnobs(preset.knobs)));
  const [stopText, setStopText] = useState(() => (preset.config.stopStrings ?? []).join('\n'));
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  // The values the form opened with. `key={preset.id}` on the call site remounts this
  // component when the preset changes, so a plain initial capture is correct — there is
  // no "reload under an open form" case to reconcile.
  const [opened] = useState(() => ({
    name: preset.name,
    knobsJson: JSON.stringify(numericKnobs(preset.knobs)),
    config: preset.config,
    stopText: (preset.config.stopStrings ?? []).join('\n'),
  }));
  const dirty =
    name !== opened.name ||
    knobsJson !== opened.knobsJson ||
    stopText !== opened.stopText ||
    JSON.stringify(config) !== JSON.stringify(opened.config);
  useUnsavedGuard(dirty);

  // The preset's own model list, independent of what the chat is set to: this is the
  // model the preset will force when it is attached.
  const presetModels = useAsync(
    () =>
      config.provider
        ? apiJson<ModelInfo[]>(`/api/models/${config.provider}`)
        : Promise.resolve([]),
    [config.provider],
  );

  // The side-channel pair can name a different provider, so it gets its own list.
  const cheapModels = useAsync(
    () =>
      config.cheapProvider
        ? apiJson<ModelInfo[]>(`/api/models/${config.cheapProvider}`)
        : Promise.resolve([]),
    [config.cheapProvider],
  );

  function applyGlmProfile() {
    const applied = applyGlmFlashProfile(config);
    setConfig(applied.config);
    setKnobsJson(JSON.stringify(applied.knobs));
    toast.success('GLM-5.3 Flash profile applied. Save the preset to keep it.');
  }

  async function save() {
    setBusy(true);
    try {
      const knobs: Record<string, number> = {};
      for (const [key, value] of Object.entries(JSON.parse(knobsJson) as Record<string, number>)) {
        if (typeof value === 'number' && Number.isFinite(value)) knobs[key] = value;
      }

      await apiJson<PresetDetail>(`/api/presets/${encodeURIComponent(preset.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          id: preset.id,
          name,
          knobs,
          config: { ...config, stopStrings: splitStops(stopText) },
        }),
      });
      toast.success('Preset saved.');
      onSaved();
    } catch (cause) {
      toast.failure(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel panel-pad space-y-4">
      <label className="block space-y-1">
        <span className="text-[var(--text-xs)] text-[var(--ink-dim)]">Name</span>
        <input className="field" value={name} onChange={(event) => setName(event.target.value)} />
      </label>

      <KnobEditor
        provider={provider}
        model={model}
        models={models.data ?? []}
        value={knobsJson}
        onChange={setKnobsJson}
      />

      <section className="space-y-3">
        <h3 className="text-[var(--text-sm)] font-semibold uppercase tracking-wide text-[var(--ink-dim)]">
          Model
        </h3>
        <p className="form-hint" style={{ marginTop: 0 }}>
          Sampler values are per-model, so a preset is authored against one. Setting the pair
          here means choosing this preset also chooses the model it was tuned for. Leave it on
          the defaults to use whatever the chat is already set to.
        </p>
        <div className="grid grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="text-[var(--text-xs)] text-[var(--ink-dim)]">Provider</span>
            <select
              className="field"
              value={config.provider ?? ''}
              onChange={(event) => setConfig({ ...config, provider: event.target.value, model: '' })}
            >
              <option value="">— use the chat's —</option>
              {PROVIDERS.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-[var(--text-xs)] text-[var(--ink-dim)]">Model</span>
            <select
              className="field"
              value={config.model ?? ''}
              disabled={!config.provider}
              onChange={(event) => setConfig({ ...config, model: event.target.value })}
            >
              <option value="">— use the chat's —</option>
              {(presetModels.data ?? []).map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name ? `${entry.name} (${entry.id})` : entry.id}
                </option>
              ))}
            </select>
          </label>
        </div>
        {presetModels.error && <p className="note warn">{presetModels.error}</p>}
      </section>

      <section className="space-y-3">
        <h3 className="text-[var(--text-sm)] font-semibold uppercase tracking-wide text-[var(--ink-dim)]">
          Side channel
        </h3>
        <p className="form-hint" style={{ marginTop: 0 }}>
          The cheap model does the work behind the scene: memory summaries, fact
          extraction, world-state patches and the consultant. Empty means "the pair above".
        </p>
        <div className="grid grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="text-[var(--text-xs)] text-[var(--ink-dim)]">Cheap provider</span>
            <select
              className="field"
              value={config.cheapProvider ?? ''}
              onChange={(event) =>
                setConfig({ ...config, cheapProvider: event.target.value, cheapModel: '' })
              }
            >
              <option value="">— same as above —</option>
              {PROVIDERS.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-[var(--text-xs)] text-[var(--ink-dim)]">Cheap model</span>
            <select
              className="field"
              value={config.cheapModel ?? ''}
              disabled={!config.cheapProvider}
              onChange={(event) => setConfig({ ...config, cheapModel: event.target.value })}
            >
              <option value="">— same as above —</option>
              {(cheapModels.data ?? []).map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name ? `${entry.name} (${entry.id})` : entry.id}
                </option>
              ))}
            </select>
          </label>
        </div>
        {cheapModels.error && <p className="note warn">{cheapModels.error}</p>}
        <ConfigNumber
          label="Cheap context budget (0 for no ceiling)"
          value={config.cheapContextBudget}
          onChange={(value) => setConfig({ ...config, cheapContextBudget: value })}
        />
        <ConfigNumber
          label="Cheap output budget (0 for default)"
          value={config.cheapMaxTokens}
          onChange={(value) => setConfig({ ...config, cheapMaxTokens: value })}
        />
        <p className="form-hint" style={{ marginTop: -6 }}>
          How much the side channel may write in one reply. The consultant returns a whole card
          when it rebuilds one, which is thousands of tokens — measured on a 2,000-token card,
          the old fixed 4,096 spent the whole allowance on one field and answered with nothing.
          Zero uses each call&rsquo;s own request as the ceiling (4,096 for background work, 8,192
          for the consultants). Raise this if a rewrite comes back empty, lower it to keep memory
          work cheap.
        </p>
        <label className="flex min-h-10 items-center gap-3">
          <input
            type="checkbox"
            checked={config.reasoning === true}
            onChange={(event) => setConfig({ ...config, reasoning: event.target.checked })}
          />
          <span className="form-label" style={{ margin: 0 }}>
            <span>Let the narrator model reason</span>
            <span className="form-hint">
              Off by default. A scene has no place to show a reasoning trace, so thinking is
              latency and output tokens spent on nothing. Prompt-list presets such as
              Freaky Frankenstein expect this ON.
            </span>
          </span>
        </label>
        <label className="block space-y-1">
          <span className="text-[var(--text-xs)] text-[var(--ink-dim)]">
            Narrator reasoning effort
          </span>
          <select
            className="field"
            value={config.reasoningEffort ?? ''}
            onChange={(event) =>
              setConfig({
                ...config,
                reasoningEffort: event.target.value as PresetReasoningEffort,
              })
            }
          >
            {PRESET_REASONING_EFFORTS.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {entry.label}
              </option>
            ))}
          </select>
          <span className="form-hint">
            Only used when reasoning is on. GLM-5.3 Flash accepts low, high and max (Z.AI
            defaults to max; High is the Freaky Frankenstein recommendation for non-Argon
            models).
          </span>
        </label>
      </section>

      <section className="space-y-3">
        <h3 className="text-[var(--text-sm)] font-semibold uppercase tracking-wide text-[var(--ink-dim)]">
          Prompt structure
        </h3>
        {config.prompts && config.prompts.length > 0 && (
          <div className="space-y-3">
            <PromptListEditor
              prompts={config.prompts}
              order={config.promptOrder ?? []}
              onChange={(promptOrder) => setConfig({ ...config, promptOrder })}
              onPromptsChange={(prompts) => setConfig({ ...config, prompts })}
            />
            <OutputLengthFields
              prompts={config.prompts}
              order={config.promptOrder ?? []}
              onPromptsChange={(prompts) => setConfig({ ...config, prompts })}
            />
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn quiet min-h-10" onClick={applyGlmProfile}>
                Apply GLM-5.3 Flash profile
              </button>
              <span className="form-hint" style={{ margin: 0 }}>
                Sets opencode-go · glm-5.3-flash, 0.9 / 0.95, reasoning high, 16k output,
                128k context, Gemini blocks off, Freaky Mode + Icebreaker + Post-History on.
                {typeof config.regexScripts?.length === 'number' &&
                  ` ${config.regexScripts.length} regex scripts attached.`}
              </span>
            </div>
            <p className="form-hint" style={{ marginTop: 0 }}>
              This preset carries a prompt list: the System prompt and Pre-history
              instructions below are not used — the list's own markers place the character
              card, persona and chat history.
            </p>
          </div>
        )}

        <ConfigText
          label="Author's note"
          hint="In the prompt tail, so it is safe to change every turn. This is where a standing instruction belongs."
          value={config.authorsNote ?? ''}
          onChange={(value) => setConfig({ ...config, authorsNote: value })}
          rows={2}
        />
        <ConfigText
          label="System prompt"
          hint="Used when the card defines none. Part of the cached prefix, so it must not change per turn."
          value={config.systemPrompt ?? ''}
          onChange={(value) => setConfig({ ...config, systemPrompt: value })}
          rows={3}
        />
        <ConfigText
          label="Pre-history instructions"
          hint="Injected before the history. In the cached prefix — anything varying per turn belongs in the author's note instead."
          value={config.preHistoryInstructions ?? ''}
          onChange={(value) => setConfig({ ...config, preHistoryInstructions: value })}
          rows={3}
        />
        <ConfigText
          label="Post-history instructions"
          hint="Replaces the card's when set — one directive, not two competing ones."
          value={config.postHistoryInstructions ?? ''}
          onChange={(value) => setConfig({ ...config, postHistoryInstructions: value })}
          rows={3}
        />
        <ConfigText
          label="Impersonation prompt"
          hint="Used when the reply is written as you."
          value={config.impersonationPrompt ?? ''}
          onChange={(value) => setConfig({ ...config, impersonationPrompt: value })}
          rows={2}
        />
        <ConfigText
          label="Assistant prefill"
          hint="The reply must begin with this. Sent as a trailing assistant turn, which is the only form providers honour."
          value={config.assistantPrefill ?? ''}
          onChange={(value) => setConfig({ ...config, assistantPrefill: value })}
          rows={1}
        />

        <ConfigText
          label="Stop strings"
          hint="One per line. Up to 32; blanks are dropped."
          value={stopText}
          onChange={setStopText}
          rows={3}
        />

        <div className="grid grid-cols-2 gap-3">
          <ConfigNumber
            label="Max output tokens"
            value={config.maxTokens}
            onChange={(value) => setConfig({ ...config, maxTokens: value })}
          />
          <ConfigNumber
            label="Context size"
            value={config.contextSize}
            onChange={(value) => setConfig({ ...config, contextSize: value })}
          />
          <ConfigNumber
            label="Lore scan depth"
            value={config.loreScanDepth}
            onChange={(value) => setConfig({ ...config, loreScanDepth: value })}
          />
          <ConfigNumber
            label="Lore token budget"
            value={config.loreTokenBudget}
            onChange={(value) => setConfig({ ...config, loreTokenBudget: value })}
          />
        </div>

        {/* Reply length is deliberately NOT here.
            It has a second home — the per-chat craft panel — and the two rules competed:
            a preset shipping "short" silently overrode whatever the chat asked for, in a
            slot the reader never looked at. The craft setting is the one that knows the
            scene, so it owns this. `parsePresetConfig` still reads the field, so an
            imported preset keeps its value and nothing fails to load. */}
        <div className="space-y-2">
          <ConfigFlag
            label="Prefix history lines with speaker names"
            checked={config.includeNames === true}
            onChange={(value) => setConfig({ ...config, includeNames: value })}
          />
          <ConfigFlag
            label="Let a matched lore entry trigger further entries"
            checked={config.loreRecursive === true}
            onChange={(value) => setConfig({ ...config, loreRecursive: value })}
          />
        </div>
      </section>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="btn primary min-h-10"
          onClick={() => void save()}
          disabled={busy || name.trim().length === 0}
        >
          {busy ? 'Saving…' : 'Save preset'}
        </button>
        <button type="button" className="btn min-h-10" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </section>
  );
}

/** The numeric subset, which is the part KnobEditor can express. */
function numericKnobs(knobs: Record<string, number | string | string[]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(knobs)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

function splitStops(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function ConfigText({
  label,
  hint,
  value,
  onChange,
  rows,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (next: string) => void;
  rows: number;
}) {
  return (
    <label className="block space-y-1">
      <span className="text-[var(--text-xs)] text-[var(--ink-dim)]">{label}</span>
      <textarea
        className="field"
        rows={rows}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <span className="block text-[var(--text-xs)] text-[var(--ink-faint)]">{hint}</span>
    </label>
  );
}

/**
 * A bounded number.
 *
 * The draft is held as text so a field can be emptied while it is being retyped; an
 * empty or unparseable draft is sent as no value at all, which the Worker turns into the
 * default. The bound itself lives in `presetConfig.ts` and is applied on the server, so
 * the client and the stored row can never disagree about it.
 */
function ConfigNumber({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number | undefined;
  onChange: (next: number | undefined) => void;
}) {
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));

  return (
    <label className="block space-y-1">
      <span className="text-[var(--text-xs)] text-[var(--ink-dim)]">{label}</span>
      <input
        className="field"
        inputMode="numeric"
        value={draft}
        placeholder="default"
        onChange={(event) => {
          const raw = event.target.value;
          setDraft(raw);
          const numeric = Number(raw);
          onChange(raw.trim() !== '' && Number.isFinite(numeric) ? numeric : undefined);
        }}
      />
    </label>
  );
}

function ConfigFlag({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex min-h-10 items-center gap-3">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="h-5 w-5 shrink-0"
      />
      <span className="text-[var(--text-sm)]">{label}</span>
    </label>
  );
}
