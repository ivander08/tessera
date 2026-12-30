import { useEffect, useRef, useState, type ReactNode } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { Markdown } from './Markdown';
import { Avatar } from './Avatar';
import { MessageActions } from './MessageActions';
import { SPEAKER_LINE, splitSpeakers } from '../lib/transcript/speakers';
import { substituteHead, type MacroContext } from '../lib/prompt/macros';
import type { WorldState } from '../lib/state/schema';
import type { MessageProse } from '../lib/apiTypes';

/**
 * How long the wait can sit on "waiting" before it honestly becomes "thinking".
 *
 * The server names the phase `thinking` when reasoning frames actually arrive, but a
 * gateway can also swallow them (or hold its first frame while the model reasons), in
 * which case the label would sit on "waiting" for the whole CoT. Three seconds without
 * a first token on this gateway is reasoning, not connection setup — past that, the
 * label says so.
 */
export const THINKING_AFTER_MS = 3000;

export function thinkingLabel(
  phase: string | undefined,
  elapsedMs: number,
): string | undefined {
  if (phase === 'waiting' && elapsedMs >= THINKING_AFTER_MS) return 'thinking';
  return phase;
}

/** The phase word under the thinking dots, ageing from waiting to thinking on its own. */
function ThinkingPhase({ phase }: { phase: string | undefined }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (phase !== 'waiting') return;
    const started = Date.now();
    const id = window.setInterval(() => setElapsed(Date.now() - started), 250);
    return () => window.clearInterval(id);
  }, [phase]);
  if (!phase) return null;
  return <span className="thinking-phase">{thinkingLabel(phase, elapsed)}</span>;
}

export interface TurnView {
  id: string;
  /** Per-chat row order. Used to find a turn the reader jumped to from search. */
  seq?: number;
  role: 'system' | 'user' | 'assistant';
  content: string;
  /**
   * Reader-facing rendering after the preset's display-side regex scripts. Absent when
   * there are none or they changed nothing; the editor and export keep `content`.
   */
  display?: string | null;
  swipes?: string[];
  swipeIndex?: number;
  prompt_tokens?: number | null;
  cached_tokens?: number | null;
  cost_usd?: number | null;
  /** Who wrote this row; null or absent means the chat's own character. */
  speaker?: string | null;
  /** `'prose'` when the prose guard wrote this version; null for the model's own text. */
  source?: string | null;
  /** The prose guard's verdict on this reply. Absent when it never inspected the row. */
  prose?: MessageProse;
  /** The world state as of this turn, when one was recorded. */
  state?: WorldState | null;
}

/** A speaker's name and voice colour, from the chat's cast. */
export interface CastVoice {
  name: string;
  /** A `--voice-N` token name, or null to fall back to the theme's own speaker colour. */
  color: string | null;
}

export interface TurnProps {
  message: TurnView;
  /** What to call this speaker. The character's shown name, or the persona's. */
  name: string;
  avatar?: string | null;
  streaming?: boolean;
  /** Request sent, no text back yet: the speaker is composing. */
  thinking?: boolean;
  /** What the wait is doing while there is no text yet — "Waiting for the model…". */
  phase?: string;
  /** Set a drop cap on the first paragraph. Only the opening turn of a scene gets one. */
  dropCap?: boolean;
  /** Open the speaker's portrait full size when it is clicked. */
  zoomAvatar?: boolean;
  /**
   * The chat's cast, when it has more than one member. Absent means a single-speaker
   * scene, which renders exactly as it did before casts existed.
   */
  cast?: CastVoice[];
  /**
   * Names for `{{user}}` and `{{char}}` inside the turn's text.
   *
   * Applied when rendering, never when storing: the row keeps whatever the model wrote,
   * and a persona attached after the reply was generated still resolves. Without this a
   * reply that echoed a literal `{{user}}` — which happens whenever the chat had no
   * persona at prompt time, because the head deliberately leaves the placeholder visible
   * — displayed the placeholder verbatim forever.
   */
  macros: MacroContext;
  /**
   * The scene as of THIS turn — the state in force at this row, inherited from the last
   * snapshot. Not the previous row's own snapshot: a row only carries one when something
   * changed, so the raw value is absent on most turns and the line would vanish.
   */
  sceneState?: WorldState | null;
  /** The reply hit the provider's output cap and stops mid-sentence. */
  truncated?: boolean;
  /** Appends another turn continuing this one. Omitted when the turn cannot be continued. */
  onContinue?: () => void;
  /** Retry a failed prose repair. Omitted when the guard is off. */
  onRetryProse?: () => void;
  /** True while this row's repair is in flight, including a retry. */
  fixingProse?: boolean;
  /** The repair poll gave up waiting; a pending row offers "check again" instead. */
  proseTimedOut?: boolean;
  /** Re-checks a stalled repair: reloads the transcript and resumes polling. */
  onCheckProse?: () => void;
  /**
   * Hides the flag-only "Flagged · …" line (a global display preference). Fixing,
   * fixed and failed states still show: those need the reader's attention or action.
   */
  hideProseFlags?: boolean;
  busy?: boolean;
  editing?: boolean;
  onEditStart?: () => void;
  onEditCancel?: () => void;
  onEditSave?: (content: string) => void;
  actions?: ReactNode;
  children?: ReactNode;
}

/**
 * One turn in the transcript.
 *
 * The speaker's name sits in small caps above the prose rather than in a bubble, and the
 * prose is set in the serif — this is a manuscript, not a chat log, and the type is what
 * says so. Colour distinguishes the voices: brass for the character, verdigris for the
 * reader, and a palette slot for each member of a cast. That is the only place saturated
 * colour appears, which is what makes it read as information rather than decoration.
 *
 * A group reply is one turn containing several speakers. It is split into segments so each
 * gets its own name and colour, rather than being shown as one block of prose with names
 * buried in it — which is what makes a three-way scene readable at all.
 */
export function Turn({
  message,
  name,
  avatar,

  streaming = false,
  thinking = false,
  phase,
  dropCap = false,
  zoomAvatar = false,
  cast,
  macros,
  sceneState,
  truncated = false,
  onContinue,
  onRetryProse,
  fixingProse = false,
  proseTimedOut = false,
  onCheckProse,
  hideProseFlags = false,
  editing = false,
  onEditStart,
  onEditCancel,
  onEditSave,
  actions,
  children,
}: TurnProps) {
  const isUser = message.role === 'user';
  const reduced = useReducedMotion();

  // Every use of the content below is a display use: the drop cap, the speaker split and
  // the markdown all render what the reader sees. `TurnEditor` deliberately keeps
  // `message.content` so an edit cannot bake a resolved name into the row.
  const display = substituteHead(message.display ?? message.content, macros);

  // A drop cap only makes sense on prose that opens with a letter. Cards routinely open
  // with `*action beats*`, em-dashes or quotes, and a floated punctuation mark is just a
  // stray glyph in the margin.
  //
  // The leading markdown is stripped before testing, because `::first-letter` matches the
  // first letter of the RENDERED line — `*Quill looks up.*` renders as "Quill looks up."
  // inside an `<em>`, so the cap lands on the Q. Testing the raw source would refuse
  // every card that opens with an action beat, which is most of them.
  const opening = display.trimStart().replace(/^[*_`~\-—–"'(<\s]+/, '');
  const cap = dropCap && /^[\p{L}\p{N}]/u.test(opening) ? ' drop-cap' : '';

  // Splitting happens only when the cast actually has more than one member. A
  // single-character scene takes the original path untouched, which is what keeps every
  // existing scene pixel-identical — and a reply that happens to contain a `Name:` line
  // is not retroactively reinterpreted.
  const segments = !isUser && cast && cast.length > 1 ? splitSpeakers(display) : null;
  const multi = segments !== null && segments.some((segment) => segment.speaker !== null);

  // A row's own speaker overrides the chat's character when it is set. Null is the
  // ordinary case — every row in a single-character scene — so the fallback is the name
  // the caller passed.
  const rowName = message.speaker ?? name;
  const head = multi ? segments![0].speaker ?? rowName : rowName;

  return (
    <article
      className={`turn ${isUser ? 'turn-user' : 'turn-assistant'}`}
      data-message-id={message.id}
      data-seq={message.seq}
      data-streaming={streaming || undefined}
      data-thinking={thinking || undefined}
    >
      <Avatar src={avatar} name={head} className="turn-avatar" zoomable={zoomAvatar} />

      <div className="turn-body">
        {editing ? (
          <>
            <div className="turn-head">
              <span className="turn-speaker">{rowName}</span>
              {actions}
            </div>
            <TurnEditor
              initial={message.content}
              onCancel={() => onEditCancel?.()}
              onSave={(content) => onEditSave?.(content)}
            />
          </>
        ) : thinking ? (
          <>
            <div className="turn-head">
              <span className="turn-speaker">{rowName}</span>
              {actions}
            </div>
            {/* Before the first token there is nothing to read, so the wait itself is
                drawn. The ellipsis is styled in the speaker's own colour, which is what
                ties it to the character rather than to a generic spinner.
                `role="status"`: an `aria-label` on a bare `span` is ignored by assistive
                technology — a span is not a landmark, a widget, or a live region, so there
                is nothing for the name to attach to. With a phase the label carries it,
                so the announcement says what the wait is, not only that there is one. */}
            <div className="prose">
              <span
                className="thinking"
                role="status"
                aria-label={phase ? `${rowName}: ${phase}` : `${rowName} is writing`}
              >
                <i />
                <i />
                <i />
              </span>
              <ThinkingPhase phase={phase} />
            </div>
          </>
        ) : multi ? (
          segments!.map((segment, index) => {
            // A speaker with nothing to say yet renders their name alone rather than
            // being dropped: the next reply may continue them, and a name that vanishes
            // reads as a bug rather than as a beat.
            const text = segment.speaker
              ? segment.text.replace(SPEAKER_LINE, '').trimStart()
              : segment.text;
            const voice = voiceOf(segment.speaker, cast!, name);
            return (
              // A three-speaker reply reads as voices arriving in turn rather than as one
              // block appearing. Capped at index 4: a twelve-segment reply must not take
              // 720ms to finish appearing.
              <motion.div
                className="turn-segment"
                key={`${index}-${segment.speaker ?? 'narration'}`}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: reduced ? 0 : 0.16, delay: reduced ? 0 : Math.min(index, 4) * 0.06 }}
              >
                <div className="turn-head">
                  <span
                    className="turn-speaker"
                    style={voice.color ? { color: `var(${voice.color})` } : undefined}
                  >
                    {voice.name}
                  </span>
                  {/* The tools ride on the FIRST segment, so they stay on the turn's own
                      header line rather than appearing again beside every speaker. */}
                  {index === 0 ? actions : null}
                </div>
                {index === 0 && (
                  <ProseNote
                    prose={message.prose}
                    fixing={fixingProse}
                    timedOut={proseTimedOut}
                    onCheck={onCheckProse}
                    onRetry={onRetryProse}
                    hideFlagged={hideProseFlags}
                  />
                )}
                {text.length > 0 && (
                  <div className={`prose${index === 0 ? cap : ''}`}>
                    <Markdown content={text} />
                    {streaming && index === segments!.length - 1 && (
                      <span className="caret" aria-hidden="true" />
                    )}
                  </div>
                )}
              </motion.div>
            );
          })
        ) : (
          <>
            <div className="turn-head">
              <span className="turn-speaker">{rowName}</span>
              {message.source === 'prose' && (
                <span className="turn-fixed" title="Corrected by the prose guard">
                  fixed
                </span>
              )}
              {actions}
            </div>
            <ProseNote
              prose={message.prose}
              fixing={fixingProse}
              timedOut={proseTimedOut}
              onCheck={onCheckProse}
              onRetry={onRetryProse}
              hideFlagged={hideProseFlags}
            />
            {/* Double-click edits on a pointer device. There is deliberately no single-tap
                handler: on a touch screen it fired on every tap, so reading a message meant
                accidentally opening the editor for it. The pencil in `MessageActions` is the
                way in, on every device. */}
            <div className={`prose${cap}`} onDoubleClick={onEditStart}>
              <Markdown content={display} />
              {streaming && <span className="caret" aria-hidden="true" />}
            </div>
          </>
        )}

        {children}
        {truncated && (
          <p className="turn-truncated">
            Stopped at the output limit.{' '}
            {onContinue && (
              <button type="button" className="app-link" onClick={onContinue}>
                Continue
              </button>
            )}
          </p>
        )}
        <TurnState message={message} state={sceneState} />
        <TurnMeta message={message} />
      </div>
    </article>
  );
}

/**
 * The prose guard's line under a turn.
 *
 * Only the states the reader can act on are drawn. `clean` says nothing — a badge on every
 * clean reply would make the quiet case loud — and `issues` in button mode is carried by
 * the sparkle's count instead, so the reader sees which replies need attention without a
 * second line under every turn.
 */
function ProseNote({
  prose,
  fixing,
  timedOut,
  onCheck,
  onRetry,
  hideFlagged = false,
}: {
  prose?: MessageProse;
  fixing: boolean;
  timedOut: boolean;
  onCheck?: () => void;
  onRetry?: () => void;
  /** The reader opted out of flag-only lines; actionable states still draw. */
  hideFlagged?: boolean;
}) {
  if (!prose) return null;

  const issues = prose.count === 1 ? '1 issue' : `${prose.count} issues`;

  if (fixing || prose.status === 'queued' || prose.status === 'repairing') {
    // The poll loop gave up but the row is still pending — a slow provider, or a dead
    // worker the server has not swept yet. A spinner with no recourse is what stranded
    // readers before; "check again" reloads and resumes polling, and the Fix button in
    // the row's tools can steal the claim outright past the stale window.
    if (!fixing && timedOut && onCheck) {
      return (
        <p className="turn-prose" role="status">
          Still fixing…{' '}
          <button type="button" className="app-link" onClick={onCheck}>
            Check again
          </button>
        </p>
      );
    }
    const label = prose.count > 0 ? 'Fixing prose' : 'Rewriting prose';
    return (
      <p className="turn-prose" role="status">
        <span className="turn-prose-dot" aria-hidden="true" />
        {label}…{prose.count > 0 ? ` (${issues})` : ''}
      </p>
    );
  }

  if (prose.status === 'done') {
    return (
      <p className="turn-prose">
        {prose.count > 0 ? `Fixed · ${issues}` : 'Rewritten'} · swipe to compare
      </p>
    );
  }

  if (prose.status === 'issues') {
    // Opted out globally: the sparkle badge still counts these replies, the line is gone.
    if (hideFlagged) return null;
    // Flag-only findings — dialogue balance, ellipsis-led speech — are never rewritten,
    // so the note itself is the whole surface: it has to say what was found, or the
    // badge count is a number with nothing behind it.
    const details = (prose.violations ?? []).map((violation) => violation.detail);
    return (
      <p className="turn-prose">
        Flagged · {details.length > 0 ? details.join(' · ') : issues}
      </p>
    );
  }

  if (prose.status === 'failed') {
    const reason = prose.error ? ` — ${prose.error.replace(/\.$/, '')}` : '';
    return (
      <p className="turn-prose turn-prose-failed">
        Couldn't fix prose{reason}.
        {onRetry && (
          <>
            {' '}
            <button type="button" className="app-link" onClick={onRetry}>
              Retry
            </button>
          </>
        )}
      </p>
    );
  }

  return null;
}

/**
 * Where and when this turn happened.
 *
 * The scene bar shows the state as it is NOW; this shows what it was at THIS turn, which
 * is the only way to answer "where was I when that happened" — the live document has been
 * overwritten many times since.
 *
 * Rendered from the state in force at the row, on every one of the character's replies. A
 * line that appeared only when the scene had moved was indistinguishable from a line
 * attached to the wrong turn, which is what it was reported as: the reader saw `16:36` on
 * one reply and nothing on the next, and read the second as misplaced rather than as
 * unchanged.
 */
function TurnState({
  message,
  state,
}: {
  message: TurnView;
  state?: WorldState | null;
}) {
  // Only the character's replies carry a scene line. The reader's own line is a prompt,
  // not a scene report, and repeating the same line under it doubles the noise.
  if (message.role !== 'assistant') return null;
  if (!state) return null;

  // Only the fields that move. Conditions change constantly and would make this line
  // unusable.
  const parts = [state.location, state.time, state.weather]
    .map((part) => part?.trim())
    .filter((part): part is string => !!part && part.length > 0);
  if (parts.length === 0) return null;

  return (
    <p className="turn-state" title="The scene as it stood at this turn">
      {parts.join(' · ')}
    </p>
  );
}

/**
 * The name and colour for one segment.
 *
 * A segment with no speaker is narration, which belongs to the character the scene is
 * written from — so it keeps their name rather than being labelled "narration", which
 * would be a label the reader never asked for.
 */
function voiceOf(
  speaker: string | null,
  cast: CastVoice[],
  fallback: string,
): { name: string; color: string | null } {
  if (speaker === null) return { name: fallback, color: null };

  const match = cast.find((member) => member.name.trim().toLowerCase() === speaker.trim().toLowerCase());
  return match ? { name: match.name, color: match.color } : { name: speaker, color: null };
}

function TurnEditor({
  initial,
  onSave,
  onCancel,
}: {
  initial: string;
  onSave: (content: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.focus();
    // Caret at the end rather than a full selection: a stray keystroke replacing the
    // whole message is the worst possible default.
    node.setSelectionRange(node.value.length, node.value.length);
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight}px`;
  }, []);

  return (
    <div>
      <textarea
        ref={ref}
        className="field"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          const node = event.currentTarget;
          node.style.height = 'auto';
          node.style.height = `${node.scrollHeight}px`;
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            if (value.trim().length > 0) onSave(value.trim());
          }
        }}
        rows={3}
        aria-label="Edit message"
      />
      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', marginTop: 6 }}>
        <button type="button" className="btn quiet" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={value.trim().length === 0}
          onClick={() => onSave(value.trim())}
        >
          Save
        </button>
      </div>
    </div>
  );
}

/**
 * Per-turn accounting.
 *
 * The cache figure lives in the chat menu rather than under every reply: a percentage
 * pinned to the end of each turn reads as a billing screen, and it is not something you
 * act on mid-scene. What stays here is the cost, and only when the provider actually
 * reported one — which is also the only case where it is information rather than noise.
 */
function TurnMeta({ message }: { message: TurnView }) {
  const { cost_usd: cost } = message;
  if (cost == null) return null;

  return (
    <div className="turn-meta">
      <span>${cost.toFixed(4)}</span>
    </div>
  );
}

export { MessageActions };
