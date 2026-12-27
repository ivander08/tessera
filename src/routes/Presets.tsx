import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { AppBar, BackLink, CrumbSep } from '../components/AppBar';
import { ConfirmPrompt } from '../components/ConfirmPrompt';
import { useToast } from '../components/Toast';
import { apiJson } from '../lib/api';
import { messageOf, useAsync } from '../lib/hooks';
import type { PresetDetail, PresetSummary } from '../components/PresetEditor';

/**
 * Preset management.
 *
 * A preset is a document the user authors: a system prompt, pre- and post-history
 * instructions, an assistant prefill, stop strings, and the sampler values and model it
 * was tuned for. Attach one to a chat from that chat's menu.
 *
 * A SillyTavern / Freaky Frankenstein chat-completion preset can be imported as a whole
 * prompt list (plus its regex suite). Importing stores every prompt verbatim; the
 * optional GLM-5.3 Flash profile fills in model, samplers, reasoning and FF's non-Gemini
 * toggle state without editing any prompt text.
 */
export default function Presets() {
  const { data, error, loading, reload } = useAsync(
    () => apiJson<PresetSummary[]>('/api/presets'),
    [],
  );
  const navigate = useNavigate();

  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [applyGlmProfile, setApplyGlmProfile] = useState(true);
  const toast = useToast();
  // The preset the reader has asked to delete, held until they confirm.
  const [confirming, setConfirming] = useState<PresetSummary | null>(null);

  /**
   * Imports a SillyTavern / Freaky Frankenstein preset file.
   *
   * The file is read as text and posted as parsed JSON; the server validates and bounds
   * every field. No prompt content is edited on either side.
   */
  async function importFile(file: File) {
    setImporting(true);
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        throw new Error('that file is not valid JSON');
      }
      const created = await apiJson<{
        id: string;
        name: string;
        imported?: { promptCount?: number; regexCount?: number; warnings?: string[] };
      }>('/api/presets/import', {
        method: 'POST',
        body: JSON.stringify({
          preset: parsed,
          name: file.name.replace(/\.[^.]+$/, ''),
          profile: applyGlmProfile ? 'glm-5.3-flash' : '',
        }),
      });
      const warnings = created.imported?.warnings ?? [];
      toast.success(
        `Imported "${created.name}" (${created.imported?.promptCount ?? 0} prompts, ${
          created.imported?.regexCount ?? 0
        } regex).${warnings.length > 0 ? ` ${warnings.length} warning(s).` : ''}`,
      );
      navigate(`/presets/${created.id}`);
    } catch (cause) {
      toast.failure(messageOf(cause));
    } finally {
      setImporting(false);
    }
  }

  /**
   * A preset with nothing in it, opened straight in the editor.
   *
   * That is the only reason to make a blank one, so there is no intermediate list row to
   * click through.
   */
  async function createBlank() {
    setCreating(true);
    try {
      const created = await apiJson<{ id: string }>('/api/presets', {
        method: 'POST',
        body: JSON.stringify({ name: 'New preset' }),
      });
      navigate(`/presets/${created.id}`);
    } catch (cause) {
      toast.failure(messageOf(cause));
    } finally {
      setCreating(false);
    }
  }

  async function duplicate(id: string) {
    setBusy(true);
    try {
      const copy = await apiJson<PresetDetail>('/api/presets/duplicate', {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      toast.success(`Copied to "${copy.name}".`);
      reload();
    } catch (cause) {
      toast.failure(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  async function remove(preset: PresetSummary) {
    setBusy(true);
    try {
      await apiJson(`/api/presets/${encodeURIComponent(preset.id)}`, { method: 'DELETE' });
      toast.success(`Deleted "${preset.name}".`);
      setConfirming(null);
      reload();
    } catch (cause) {
      toast.failure(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <AppBar
        lead={<BackLink to="/" label="Scenes" />}
        title={
          <>
            <CrumbSep />
            <span className="bar-title">Presets</span>
          </>
        }
      />

      <main className="sheet">
      <div className="sheet-head">
        <div>
          <h1 className="title">Presets</h1>
          <p className="sheet-sub" style={{ marginTop: 8 }}>
            A preset is a whole generation configuration — sampler values, prompt structure,
            stop strings, prefill, and the model they were tuned for. Attach one to a chat from
            that chat&rsquo;s menu; every preset is available in every chat.
          </p>
        </div>
      </div>
      <hr className="rule-fade" style={{ marginBottom: 18 }} />

      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn primary min-h-10"
            onClick={() => void createBlank()}
            disabled={creating}
          >
            {creating ? 'Creating…' : 'New preset'}
          </button>
          <label className="btn min-h-10" style={{ cursor: importing ? 'default' : 'pointer' }}>
            {importing ? 'Importing…' : 'Import FF preset (.json)'}
            <input
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              disabled={importing}
              onChange={(event) => {
                const file = event.target.files?.[0];
                // Reset so choosing the same file again still fires onChange.
                event.target.value = '';
                if (file) void importFile(file);
              }}
            />
          </label>
          <label className="flex min-h-10 items-center gap-2 text-[var(--text-xs)] text-[var(--ink-dim)]">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={applyGlmProfile}
              onChange={(event) => setApplyGlmProfile(event.target.checked)}
            />
            Apply GLM-5.3 Flash profile
          </label>
        </div>
        <p className="form-hint" style={{ marginTop: 0 }}>
          Imports SillyTavern / Freaky Frankenstein chat-completion presets. Prompt text is
          kept verbatim; the GLM-5.3 Flash profile sets opencode-go · glm-5.3-flash,
          0.9 / 0.95, reasoning high, 16k output, 128k context, and FF's non-Gemini toggles.
        </p>
      </section>

      {loading && <p className="sheet-sub">Loading…</p>}
      {error && <div className="note danger">{error}</div>}

      {data && data.length === 0 && (
        <p className="sheet-sub">
          No presets yet. A preset overrides the sampler, prompt and stop-string settings
          for the chats that use it.
        </p>
      )}

      <div className="section">
        {data?.map((preset) => (
          <div key={preset.id} className="panel panel-pad" style={{ marginBottom: 12 }}>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
              <div className="min-w-0 flex-1">
                <p className="row-title">{preset.name}</p>
                <p className="row-sub" style={{ marginTop: 7, whiteSpace: 'normal' }}>
                  {preset.knob_count} knob{preset.knob_count === 1 ? '' : 's'}
                  {(preset.prompt_count ?? 0) > 0 &&
                    ` · ${preset.prompt_count} prompt${preset.prompt_count === 1 ? '' : 's'}`}
                  {preset.has_config === 1 && ' · config'}
                </p>
                <p className="form-hint" style={{ marginTop: 7 }}>
                  created {new Date(preset.created_at).toLocaleDateString()}
                  {preset.updated_at > preset.created_at &&
                    ` · edited ${new Date(preset.updated_at).toLocaleDateString()}`}
                </p>
              </div>
              {/* Below the metadata on a phone, beside it on a wider screen: three
                  buttons plus the name do not fit across 390px, and squeezing them
                  truncates the one thing the row exists to show. The rule keeps the
                  stacked buttons from reading as a fourth line of metadata. */}
              <div className="row-actions border-t border-[var(--line)] pt-3 sm:border-t-0 sm:pt-0" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <Link to={`/presets/${preset.id}`} className="btn">
                  Edit
                </Link>
                <button
                  type="button"
                  className="btn quiet"
                  onClick={() => void duplicate(preset.id)}
                  disabled={busy}
                >
                  Duplicate
                </button>
                <button
                  type="button"
                  className="btn quiet danger"
                  onClick={() => setConfirming(preset)}
                  disabled={busy}
                >
                  Delete
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
      </main>

      {confirming && (
        <ConfirmPrompt
          title="Delete this preset"
          message={`Delete "${confirming.name}"? Chats using it fall back to the global settings.`}
          confirmLabel="Delete"
          busy={busy}
          danger
          onConfirm={() => void remove(confirming)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </>
  );
}
