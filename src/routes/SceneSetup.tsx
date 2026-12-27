import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { apiJson } from '../lib/api';
import { messageOf, useAsync } from '../lib/hooks';
import {
  DEFAULT_SCENE_SETUP,
  STATE_MODE_OPTIONS,
  TIME_PACE_OPTIONS,
  type SceneSetup,
} from '../lib/scene/setup';
import { AppBar, BackLink } from '../components/AppBar';
import { Avatar } from '../components/Avatar';
import { OpeningPicker } from '../components/OpeningPicker';
import { useToast } from '../components/Toast';
import type { CharacterCardJson } from '../lib/cards/types';

interface CharacterDetail {
  id: string;
  name: string;
  avatar: string | null;
  card: CharacterCardJson | null;
}

/** The steps, in order. The wizard is short enough that the whole list is the navigation. */
const STEP_LABELS = {
  preset: 'Preset & persona',
  opening: 'Opening',
  datetime: 'Date/Time',
  world: 'World state',
} as const;
type StepKey = keyof typeof STEP_LABELS;

interface PresetRow {
  id: string;
  name: string;
  prompt_count?: number;
  is_default?: number | boolean;
}

interface PersonaRow {
  id: string;
  name: string;
}

/**
 * Starting a scene.
 *
 * Three questions, asked every time, with a Skip that accepts every default. The point is
 * not to collect preferences — it is that the two things which decide how a scene behaves
 * (how fast time moves, and whether anything is tracked at all) are decided ONCE, before
 * the first turn, rather than being discovered from wrong behaviour twenty turns in.
 *
 * Nothing is remembered between chats. The defaults are the answer for most scenes, and a
 * remembered choice would silently apply a setting chosen for a different story — a
 * mistake that is invisible until the clock has drifted.
 */
export default function SceneSetup() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { data, error, loading } = useAsync(
    () => apiJson<CharacterDetail>(`/api/characters/${encodeURIComponent(id)}`),
    [id],
  );

  const [step, setStep] = useState(0);
  const [opening, setOpening] = useState(0);
  const [setup, setSetup] = useState<SceneSetup>({ ...DEFAULT_SCENE_SETUP });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const toast = useToast();

  const presets = useAsync(() => apiJson<PresetRow[]>('/api/presets'), []);
  const personas = useAsync(() => apiJson<PersonaRow[]>('/api/personas'), []);
  const [presetId, setPresetId] = useState<string | null>(null);
  const [presetTouched, setPresetTouched] = useState(false);
  const [personaId, setPersonaId] = useState('');

  /**
   * Picks a preset, applying the prompt-list defaults a prompt-list preset implies:
   * derived world state and no opening seed. Both stay overridable on the World state
   * step — the wizard warns, it does not lock.
   */
  function pickPreset(id: string | null, rows: PresetRow[] = presets.data ?? []) {
    setPresetId(id);
    setPresetTouched(true);
    const picked = id ? rows.find((row) => row.id === id) : undefined;
    if (picked && (picked.prompt_count ?? 0) > 0) {
      setSetup((current) => ({ ...current, stateMode: 'derived', generateOpeningState: false }));
    } else {
      setSetup((current) =>
        current.stateMode === 'derived' ? { ...current, stateMode: 'automatic' } : current,
      );
    }
  }

  // Pre-select the default preset, once, until the reader touches the picker.
  useEffect(() => {
    if (presetTouched || !presets.data) return;
    const fallback = presets.data.find((row) => row.is_default);
    if (fallback) pickPreset(fallback.id, presets.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presets.data, presetTouched]);

  const selectedPreset = presets.data?.find((row) => row.id === presetId);
  const selectedIsPromptList = (selectedPreset?.prompt_count ?? 0) > 0;
  const derivedActive = selectedIsPromptList && setup.stateMode === 'derived';

  // Date/Time exists to set the extractor's epoch; in derived mode FF's header is the
  // clock, so the step is hidden rather than answered pointlessly.
  const steps: StepKey[] = derivedActive
    ? ['preset', 'opening', 'world']
    : ['preset', 'opening', 'datetime', 'world'];
  useEffect(() => {
    if (step >= steps.length) setStep(steps.length - 1);
  }, [step, steps.length]);
  const currentKey = steps[step] ?? 'preset';
  const last = step === steps.length - 1;

  async function start(skip = false) {
    setBusy(true);
    setFailure(null);
    try {
      // Order matters: the chat has to exist before a setup row can reference it — but the
      // setup rides IN the create request rather than following it as a PATCH. The opening
      // seed is fired from creation behind `waitUntil`, so a second request would race it
      // and the seed would read the defaults, leaving the scene's epoch unset. Preset and
      // persona ride along the same way: attached at birth, before the first turn prices
      // the head. Skip discards every pick and sends plain defaults, as it always has.
      const chat = await apiJson<{ id: string }>('/api/chats', {
        method: 'POST',
        body: JSON.stringify(
          skip
            ? { characterId: id, greetingIndex: opening, setup: { ...DEFAULT_SCENE_SETUP } }
            : {
                characterId: id,
                greetingIndex: opening,
                setup,
                ...(presetId ? { presetId } : {}),
                ...(personaId ? { personaId } : {}),
              },
        ),
      });
      toast.success('Scene started.');
      navigate(`/chat/${chat.id}`);
    } catch (cause) {
      setFailure(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  const shown = data?.card?.nickname || data?.name || 'Character';

  return (
    <>
      <AppBar
        lead={<BackLink to="/characters" label="Characters" />}
        title={<span className="bar-title">Start a scene</span>}
      />

      <main className="sheet">
        <div className="sheet-head">
          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            {data && <Avatar src={data.avatar} name={shown} />}
            <div>
              <h1 className="title">{shown}</h1>
              <p className="sheet-sub" style={{ margin: 0 }}>
                Step {step + 1} of {steps.length} · {STEP_LABELS[currentKey]}
              </p>
            </div>
          </div>
        </div>

        {loading && <p className="sheet-sub">Loading…</p>}
        {error && <div className="note danger">{error}</div>}
        {failure && <div className="note danger">{failure}</div>}

        {data && (
          <>
            {currentKey === 'preset' && (
              <section className="section">
                <span className="eyebrow">Preset &amp; persona</span>
                <p className="form-hint" style={{ marginBottom: 10 }}>
                  Chosen now because both shape the first request: a preset decides whose
                  prompt rules the scene, and a persona is fixed for the chat's life. Attaching
                  either later still works, but rewrites the cached head.
                </p>

                <label className="form-row">
                  <span className="form-label">
                    <span>Preset</span>
                    <span className="form-hint">
                      Generation settings and prompt structure for this scene.
                    </span>
                  </span>
                  <select
                    className="field"
                    value={presetId ?? ''}
                    onChange={(event) => pickPreset(event.target.value || null)}
                  >
                    <option value="">None (global settings)</option>
                    {(presets.data ?? []).map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="form-row" style={{ marginTop: 12 }}>
                  <span className="form-label">
                    <span>Persona</span>
                    <span className="form-hint">Who you are in this scene, if anyone.</span>
                  </span>
                  <select
                    className="field"
                    value={personaId}
                    onChange={(event) => setPersonaId(event.target.value)}
                  >
                    <option value="">No persona</option>
                    {(personas.data ?? []).map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.name}
                      </option>
                    ))}
                  </select>
                </label>

                {selectedIsPromptList && (
                  <div className="note" style={{ marginTop: 14 }}>
                    <strong>{selectedPreset?.name}</strong> owns the prompt: the "How it's
                    written" craft settings won't be sent while it's active, and world state
                    is derived from the header it writes each turn — memory still dates
                    facts from that clock. You can change the mode on the World state step.
                  </div>
                )}
              </section>
            )}

            {currentKey === 'opening' && (
              <section className="section">
                <span className="eyebrow">Which opening</span>
                <p className="form-hint" style={{ marginBottom: 10 }}>
                  Which scene this starts from. Chosen now because it is baked into the first
                  message — changing it later means deleting that message.
                </p>
                <OpeningPicker characterId={id} selected={opening} onSelect={setOpening} />
              </section>
            )}

            {currentKey === 'datetime' && (
              <section className="section">
                <span className="eyebrow">How time moves</span>
                <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                  {TIME_PACE_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      className={`pick-row${setup.timePace === option.value ? ' is-active' : ''}`}
                    >
                      <input
                        type="radio"
                        name="timePace"
                        checked={setup.timePace === option.value}
                        onChange={() => setSetup({ ...setup, timePace: option.value })}
                      />
                      <span>
                        <span style={{ color: 'var(--ink)' }}>{option.label}</span>
                        <span className="form-hint" style={{ display: 'block' }}>
                          {option.description}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>

                {/* The epoch. Without it the clock has no origin, so a fact can never be
                    dated — the narrator advances time but nothing records what day the
                    story began on. Free text because the reader may want a period rather
                    than a day, and a value that does not parse is still worth keeping. */}
                <label className="form-row" style={{ marginTop: 18 }}>
                  <span className="form-label">
                    <span>Opening date</span>
                    <span className="form-hint">
                      The in-world date the scene starts on. This is what every later fact is
                      dated against, so a memory can answer "when did that happen". Leave it
                      empty to let the greeting decide.
                    </span>
                  </span>
                  <input
                    className="field"
                    value={setup.startDate}
                    onChange={(event) => setSetup({ ...setup, startDate: event.target.value })}
                    placeholder="Wednesday, 14 April 2026"
                  />
                </label>
              </section>
            )}

            {currentKey === 'world' && (
              <section className="section">
                <span className="eyebrow">World state</span>
                <p className="form-hint" style={{ marginBottom: 10 }}>
                  What the narrator keeps track of — time, place, weather, who is present, what
                  everyone is wearing. It is written after each completed turn and never shown
                  in the prose.
                </p>
                <div style={{ display: 'grid', gap: 8 }}>
                  {STATE_MODE_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      className={`pick-row${setup.stateMode === option.value ? ' is-active' : ''}`}
                    >
                      <input
                        type="radio"
                        name="stateMode"
                        checked={setup.stateMode === option.value}
                        onChange={() => setSetup({ ...setup, stateMode: option.value })}
                      />
                      <span>
                        <span style={{ color: 'var(--ink)' }}>{option.label}</span>
                        <span className="form-hint" style={{ display: 'block' }}>
                          {option.description}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>

                <label
                  className="pick-row"
                  style={{
                    marginTop: 10,
                    opacity: setup.stateMode === 'off' || setup.stateMode === 'derived' ? 0.5 : 1,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={
                      setup.generateOpeningState &&
                      setup.stateMode !== 'off' &&
                      setup.stateMode !== 'derived'
                    }
                    disabled={setup.stateMode === 'off' || setup.stateMode === 'derived'}
                    onChange={(event) =>
                      setSetup({ ...setup, generateOpeningState: event.target.checked })
                    }
                  />
                  <span>
                    <span style={{ color: 'var(--ink)' }}>
                      Set the opening time, place and weather from the greeting
                    </span>
                    <span className="form-hint" style={{ display: 'block' }}>
                      One call when the scene opens, so the first turn already knows where it is.
                      Nothing is invented that the greeting does not say.
                    </span>
                  </span>
                </label>
              </section>
            )}

            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 24, flexWrap: 'wrap' }}>
              {step > 0 && (
                <button type="button" className="btn quiet" onClick={() => setStep(step - 1)} disabled={busy}>
                  Back
                </button>
              )}
              {!last ? (
                <button type="button" className="btn primary" onClick={() => setStep(step + 1)}>
                  Next
                </button>
              ) : (
                <button type="button" className="btn primary" onClick={() => void start()} disabled={busy}>
                  {busy ? 'Starting…' : 'Start scene'}
                </button>
              )}
              {/* Skip accepts every default, which is what most scenes want. It is a peer
                  of the primary action rather than hidden, because "just start it" is a
                  real answer and making it hard to find is how a wizard becomes a toll. */}
              <button
                type="button"
                className="btn quiet"
                onClick={() => void start(true)}
                disabled={busy}
                title="Start with the defaults: the clock is managed for you, state tracked automatically."
              >
                Skip
              </button>
            </div>
          </>
        )}
      </main>
    </>
  );
}
