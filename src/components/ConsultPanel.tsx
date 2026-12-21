import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { type ConsultPhase, streamConsult, type ConsultFrame } from '../lib/api';
import type { CharacterCardJson, GreetingState, ParsedCard } from '../lib/cards/types';
import { messageOf } from '../lib/hooks';
import { handleComposerEnter } from '../lib/composer';
import { estimateTokens } from '../lib/tokenEstimate';
import { diffText, summarizeDiff, type DiffLine } from '../lib/text/diff';
import { Markdown } from './Markdown';
import { decodeConsultChoice } from '../lib/consultChoice';
import { ConsultModelPicker, readConsultModel, storeConsultModel } from './ConsultModelPicker';
import { ConsultReasoningPicker, readConsultReasoning, storeConsultReasoning } from './ConsultReasoning';
import type { ReasoningEffort } from '../lib/reasoning';
import { useToast } from './Toast';

/** One turn of the conversation, as the client holds it. Mirrors `ConsultMessage`. */
export interface ConsultMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** One edit the reply carried. Mirrors `CardEdit` in `worker/src/forge/consult.ts`. */
export interface CardEdit {
  field: string;
  op: 'replace' | 'append' | 'add' | 'remove';
  index?: number;
  value?: unknown;
}

/** One question a turn asks. Mirrors `ConsultQuestion` in `worker/src/forge/consult.ts`. */
export interface ConsultQuestion {
  text: string;
  options: string[];
  recommended: number;
}

/**
 * The parsed reply. Mirrors `ConsultTurn` in `worker/src/forge/consult.ts`.
 *
 * `questions` is the authoritative list — one turn may ask one to three questions, which the
 * reader answers one by one before the next turn runs. The wire also still carries the
 * singular `question` from the earlier contract, so `questionsOf` below normalizes both.
 */
export interface ConsultTurn {
  say: string;
  questions: ConsultQuestion[];
  question: ConsultQuestion | null;
  card: ParsedCard | null;
  /** The edits the reply carried, before they were applied. */
  changes?: CardEdit[];
  /** How many edits could not be applied. */
  dropped?: number;
  /** Why a returned card was refused, when one was. */
  refused?: string;
}

/** The turn's questions, from either wire shape. */
function questionsOf(turn: { questions?: ConsultQuestion[]; question?: ConsultQuestion | null }) {
  if (Array.isArray(turn.questions)) return turn.questions;
  return turn.question ? [turn.question] : [];
}

/**
 * The part of the consultant's state that outlives the pane.
 *
 * Owned by the parent so closing the consultant and reopening it continues the conversation
 * instead of starting a new one — which is what closing a panel should mean. The transient
 * parts of the conversation deliberately do NOT live here: a stream in flight when the pane
 * closes is abandoned, and a failure message belongs to the turn that produced it.
 */
export interface ConsultSession {
  messages: ConsultMessage[];
  /** The questions or proposed card awaiting answers, if any. */
  turn: ConsultTurn | null;
  /**
   * Answers already given to `turn.questions`, in order. A batch is answered here, one by
   * one, and reaches the model together on the turn that completes it.
   */
  answers: string[];
  /** A half-typed answer, kept so closing mid-sentence does not lose it. */
  answer: string;
  /** The opening premise in draft mode, kept for the same reason. */
  brief: string;
}

/** A session with nothing in it, for a fresh consult. */
export function emptyConsultSession(): ConsultSession {
  return { messages: [], turn: null, answers: [], answer: '', brief: '' };
}

/** The permanent fields, which is what the token summary is about. */
const PERMANENT: Array<keyof CharacterCardJson> = ['name', 'description', 'personality', 'scenario'];

/**
 * The card's text fields, in the order the editor presents them. `tags` and the greetings are
 * handled separately below because they are lists rather than a one-line diff.
 *
 * `name` and `nickname` are here because the consultant may rename a card — "call her Syd,
 * not Sydney" is a change a reader asks for — and a rename that is not shown in the diff is
 * the most alarming kind of silent edit.
 */
const TEXT_FIELDS: Array<{ key: keyof CharacterCardJson; label: string }> = [
  { key: 'name', label: 'name' },
  { key: 'nickname', label: 'shown name' },
  { key: 'description', label: 'description' },
  { key: 'personality', label: 'personality' },
  { key: 'scenario', label: 'scenario' },
  { key: 'systemPrompt', label: 'system_prompt' },
  { key: 'mesExample', label: 'mes_example' },
  { key: 'postHistoryInstructions', label: 'post_history_instructions' },
  { key: 'firstMes', label: 'first_mes' },
  { key: 'creatorNotes', label: 'creator_notes' },
];

/** The three fields of one opening's scene, as the editor labels them. */
const GREETING_STATE_FIELDS = ['time', 'location', 'weather'] as const;

/**
 * How the openings are named in a diff.
 *
 * The editor labels them "Opening 1", "Opening 2" — the first is `first_mes` and the rest are
 * alternates — so the diff uses the same words. `alternate_greetings[1]` is the wire name and
 * means nothing to a reader looking at a form that says "Opening 2".
 */
function openingLabel(index: number): string {
  return `Opening ${index + 1}`;
}

/** One changed field, with the diff that describes it. */
interface FieldChange {
  label: string;
  /** The text diff, when the field is prose. Absent for a list or a scene change. */
  diff?: ReturnType<typeof diffText>;
  /** A one-line before/after, for values too short to warrant a diff (tags, a scene field). */
  before?: string;
  after?: string;
  /** A list of before/after rows, for tags and greeting states. */
  rows?: Array<{ label: string; before: string; after: string }>;
  /** True when the whole value was added or removed rather than edited. */
  whole?: 'added' | 'removed';
}

/**
 * How long the wait for the first token has been running.
 *
 * Some models think for a minute or more before their first content token and stream
 * no thinking frames through the gateway, so before this the wait was three dots and
 * no evidence anything was happening — readers resend, and each resend queues another
 * silent call behind the first. Mounted only while nothing has arrived, so it starts
 * at zero per turn and unmounts the moment prose or thinking appears.
 */
function WaitingElapsed() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(id);
  }, []);
  const minutes = Math.floor(seconds / 60);
  const rest = String(seconds % 60).padStart(2, '0');
  return <span>Waiting on model · {minutes}:{rest}</span>;
}

/**
 * The consultant: an interview that ends in a card.
 *
 * One component serves both situations, because they are the same conversation with a
 * different starting point. In `draft` mode there is no card and the user's premise is the
 * first turn; in `consult` mode the card is supplied and the user asks about it.
 *
 * Rendered as a PANE, not a dialog. A modal covers the card the user is asking about, and
 * the whole point of consult mode is to look at a field and talk about it at the same time.
 * `ConsultPane` places it beside the form on a wide screen and as a sticky sheet below it on
 * a narrow one.
 *
 * The conversation lives in this component's state and nowhere else. It is a dozen turns of
 * short text, so resending it per turn is cheaper than a session store, and the consequence
 * — a reload loses the interview — matches how the rest of the screen behaves.
 */
export function ConsultPanel({
  mode,
  card,
  onApply,
  onDone,
  onClose,
  session,
  onSession,
  dragHandlers,
}: {
  mode: 'draft' | 'consult';
  /** The card being discussed. Consult mode only. */
  card?: CharacterCardJson | null;
  /** Consult mode: the user accepted a proposed card. */
  onApply?: (card: ParsedCard) => void;
  /** Draft mode: a card was drafted and the user asked to keep it. */
  onDone?: (card: ParsedCard) => void;
  /** Consult mode: dismiss the pane. Absent in draft mode, where it is the whole screen. */
  onClose?: () => void;
  /**
   * The conversation so far, owned by the parent so it survives this pane unmounting. The
   * component writes back through `onSession`, and reads it on mount — which is what makes
   * close-then-reopen continue the interview rather than restart it.
   */
  session: ConsultSession;
  onSession: (session: ConsultSession) => void;
  /**
   * Drag handlers for the header, supplied by `ConsultDock` when this panel floats. The header
   * is the grab bar, so the handlers belong here rather than on a second header rendered by
   * the dock — one header, one place it can drift.
   */
  dragHandlers?: {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  };
}) {
  const { messages, turn, answers: answersState, answer, brief } = session;
  const [pending, setPending] = useState('');
  const [busy, setBusy] = useState(false);
  /**
   * Which part of the reply is being written.
   *
   * The prose arrives in a few seconds and the card in the same reply can take twenty more,
   * so without this the pane looks finished while it is still working — the reported bug
   * was "there's no indicator that the AI is currently cooking up the diff". `say` is
   * required to be the first key, so the appearance of `question` or `card` is exactly the
   * moment the prose stops and the part the user is waiting for starts.
   */
  const [phase, setPhase] = useState<ConsultPhase>('say');
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /**
   * The model this consult runs on, chosen in the pane.
   *
   * Seeded from what this surface last chose, NOT from the preset: `null` means "the
   * configured side-channel pair", and the picker labels it that way. Reading it here rather
   * than in the picker keeps the value and the request in one place.
   */
  const [model, setModel] = useState<string | null>(() => readConsultModel('card'));
  const [reasoning, setReasoning] = useState<ReasoningEffort>(() => readConsultReasoning('card'));
  const [thinking, setThinking] = useState('');
  // The stream in flight. The transport has always accepted a signal; nothing passed one, so
  // a consultant answer could not be stopped and ran to completion even after the pane was
  // closed — the reader paid for the rest of a reply they had walked away from.
  const abortRef = useRef<AbortController | null>(null);
  const toast = useToast();
  const bottomRef = useRef<HTMLDivElement | null>(null);

  /**
   * Writes the durable part back to the parent.
   *
   * Every call takes the whole session rather than a patch: the parent's copy is the only
   * copy, and a partial write would let a field set by one handler be clobbered by a stale
   * read in another. `pending` is deliberately not here — a stream in flight when the pane
   * closes is abandoned, and re-showing half a sentence on reopen would misrepresent it as a
   * finished reply.
   */
  const setSession = onSession;
  // The latest session, read by `patch`. The streaming callbacks below outlive the render
  // that started them, so reading the fields straight from the closure re-wrote a cleared
  // composer (and the premise box) with the text that had just been sent.
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const patch = (next: Partial<ConsultSession>) => {
    const merged = { ...sessionRef.current, ...next };
    sessionRef.current = merged;
    setSession(merged);
  };

  const transcriptRef = useRef<HTMLDivElement | null>(null);

  /**
   * Pins the transcript to its foot.
   *
   * `scrollTop` is set to `scrollHeight` rather than calling `scrollIntoView` on a sentinel:
   * the sentinel scroll is animated and can land short when the content above it is still
   * settling (a long streamed reply, a card whose height changes as it renders), which is
   * the reported "it stops above the card". The assignment is instant and exact.
   *
   * Two frames are needed when the content just changed: the first fires before the new
   * layout is measurable, the second after it. Harmless when the first already landed.
   */
  function scrollToBottom() {
    const box = transcriptRef.current;
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    requestAnimationFrame(() => {
      box.scrollTop = box.scrollHeight;
    });
  }

  // Follow the reply as it streams. The text is the progress indicator, so it must stay in
  // view without the user scrolling after it. `failure` is in the list for the same reason: a
  // card that failed to arrive renders its message at the foot of the transcript, and a
  // failure the reader has to scroll to find reads as "nothing happened".
  useEffect(() => {
    scrollToBottom();
  }, [pending, messages.length, turn, answersState, failure, busy, thinking]);

  /**
   * Sends a completed turn to the model.
   *
   * The user's turn is appended BEFORE the request so the transcript shows what was asked
   * while the answer streams, rather than after it.
   */
  async function send(content: string) {
    const text = content.trim();
    if (busy || text.length === 0) return;

    const next = [...messages, { role: 'user' as const, content: text }];
    patch({ messages: next, answer: '', turn: null, answers: [] });
    setPending('');
    setFailure(null);
    setThinking('');
    setPhase('say');
    setBusy(true);

    let streamed = '';
    // Whether a terminal frame arrived. Read in `finally` instead of the `pending` state,
    // which is captured stale by this closure — checking it there re-showed the streamed text
    // after the turn frame had already committed the same words to the transcript.
    let settled = false;
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await streamConsult(
        {
          mode,
          messages: next,
          card: card ?? undefined,
          // The pane's own choice; absent means the preset's side-channel pair. The value
          // names its gateway, because the same model id can exist on two of them.
          model: model ? decodeConsultChoice(model).model : undefined,
          provider: model ? decodeConsultChoice(model).provider ?? undefined : undefined,
          reasoning,
        },
        (frame: ConsultFrame) => {
          if (frame.type === 'delta') {
            streamed = frame.text;
            setPending(frame.text);
            return;
          }
          if (frame.type === 'phase') {
            setPhase(frame.phase);
            return;
          }
          if (frame.type === 'reasoning') {
            setThinking((previous) => previous + frame.text);
            return;
          }
          if (frame.type === 'error') {
            settled = true;
            setFailure(frame.message);
            return;
          }
          const parsed = frame.turn as ConsultTurn;
          settled = true;
          patch({
            messages: [...next, { role: 'assistant', content: parsed.say }],
            turn: { ...parsed, questions: questionsOf(parsed) },
            answers: [],
          });
          setPending('');
        },
        { signal: controller.signal },
      );
    } catch (cause) {
      settled = true;
      // An abort is the reader pressing Stop, not a failure to report.
      if (!controller.signal.aborted) setFailure(messageOf(cause));
    } finally {
      abortRef.current = null;
      // A stream that ended without a terminal frame still showed the user something; the
      // partial text stays on screen rather than vanishing, which is what makes the failure
      // readable.
      if (!settled && streamed.length > 0) setPending(streamed);
      setBusy(false);
    }
  }

  // Closing the pane mid-answer stops the request rather than letting it finish unseen.
  useEffect(() => () => abortRef.current?.abort(), []);

  /**
   * Records one answer to the turn's active question.
   *
   * A batch is answered locally: each answer is stored in the session and the next question
   * becomes active, and only the LAST answer sends anything — one model turn carrying every
   * question with its answer, the way a task agent collects a batch of clarifications. A
   * single question sends its answer alone, exactly as the one-question contract always did,
   * so nothing about a one-question turn changes on the wire.
   */
  function recordAnswer(value: string): void {
    const questions = turn?.questions ?? [];
    if (busy || questions.length === 0) return;
    const text = value.trim();
    if (text.length === 0) return;

    const answers = [...answersState, text];
    if (answers.length < questions.length) {
      patch({ answers });
      return;
    }
    const content =
      questions.length === 1
        ? text
        : questions
            .map(
              (question, index) =>
                `Q${index + 1}: ${question.text}\nA${index + 1}: ${answers[index] ?? ''}`,
            )
            .join('\n\n');
    void send(content);
  }

  async function save(card: ParsedCard) {
    if (!onDone) return;
    setSaving(true);
    try {
      await onDone(card);
    } catch (cause) {
      toast.failure(messageOf(cause));
    } finally {
      setSaving(false);
    }
  }

  const proposed = turn?.card ?? null;
  const changes = currentChanges(card ?? null, proposed);

  /**
   * Applies the proposal.
   *
   * Extracted because TWO controls now do it: the card's own button and the sticky bar, which
   * exists so the decision is reachable without scrolling past a long diff. One handler means
   * the two cannot disagree about what applying does.
   */
  function applyProposal(): void {
    if (!proposed) return;
    if (mode === 'draft') {
      void save(proposed);
      return;
    }
    onApply?.(proposed);
    // The proposed card is spent once applied; the transcript stays, so the user can keep
    // asking about the card they just changed.
    patch({ turn: null, answers: [] });
    toast.success('Applied to the form — nothing is saved until you press Save.');
  }
  // Deliberately NOT gated on `busy`: the row holds the Stop button, and hiding it the
  // instant a stream starts is exactly when the reader wants it.
  const canType = messages.length > 0 || mode === 'consult';

  // The turn's question batch, as the interview state holds it: what is answered, which
  // question is active, and what is still waiting behind it.
  const queue = turn?.questions ?? [];
  const answeredCount = answersState.length;
  const activeQuestion = answeredCount < queue.length ? queue[answeredCount] : null;
  const upcomingQuestions = queue.slice(answeredCount + 1);

  return (
    <section className="consult-pane">
      <header className="consult-pane-head" {...dragHandlers}>
        <span className="eyebrow">
          {mode === 'draft' ? 'New character' : 'Consulting this card'}
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ConsultModelPicker
            value={model}
            disabled={busy}
            onChange={(next) => {
              setModel(next);
              storeConsultModel('card', next);
            }}
          />
          <ConsultReasoningPicker
            value={reasoning}
            disabled={busy}
            onChange={(next) => {
              setReasoning(next);
              storeConsultReasoning('card', next);
            }}
          />
          {mode === 'consult' && (
            <span className="form-hint">changes apply to the form, not saved</span>
          )}
          {onClose && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Close the consultant"
              title="Close the consultant"
              onClick={onClose}
            >
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
                aria-hidden="true"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              >
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          )}
        </span>
      </header>

      <div className="consult-transcript" ref={transcriptRef}>
        {mode === 'draft' && messages.length === 0 && (
          <div className="space-y-2">
            <label className="block space-y-1">
              <span className="form-label">
                <span>What are you making?</span>
              </span>
              <span className="form-hint" style={{ display: 'block', marginBottom: 5 }}>
                One line is enough — the consultant asks what it needs, a few questions at a
                time, and writes the card.
              </span>
              <textarea
                className="field"
                rows={2}
                value={brief}
                onChange={(event) => patch({ brief: event.target.value })}
                placeholder="A retired cartographer who refuses to admit the maps are wrong."
              />
            </label>
            <button
              type="button"
              className="btn primary min-h-10"
              onClick={() => void send(brief)}
              disabled={busy}
            >
              {busy ? 'Starting…' : 'Start the interview'}
            </button>
            <p className="form-hint" style={{ margin: 0 }}>
              Or send it empty and let the consultant ask first.
            </p>
          </div>
        )}

        {messages.map((message, index) =>
          message.role === 'user' ? (
            <p key={index} className="consult-asked">
              {message.content}
            </p>
          ) : (
            <div key={index} className="prose">
              <Markdown content={message.content} />
            </div>
          ),
        )}

        {thinking.length > 0 && (
          <details className="panel panel-pad" style={{ marginTop: 8 }}>
            <summary
              style={{
                cursor: 'pointer',
                color: 'var(--muted)',
                fontSize: 'var(--text-xs)',
                userSelect: 'none',
              }}
            >
              Thinking
            </summary>
            <div className="prose" style={{ marginTop: 6 }}>
              <Markdown content={thinking} />
            </div>
          </details>
        )}

        {pending.length > 0 && (
          <div className="prose">
            <Markdown content={pending} />
            <span className="caret" aria-hidden="true" />
          </div>
        )}

        {/* The prose is done and the card is still being written. Without this the pane
            looks finished the moment `say` stops streaming, while the model is still
            composing the part the user is actually waiting for. */}
        {busy && pending.length > 0 && phase !== 'say' && (
          <p className="consult-working" role="status">
            <span className="thinking" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {phase === 'card' ? 'Writing the card…' : 'Writing the question…'}
          </p>
        )}

        {/* Before the first token there is nothing to read, so the wait itself is drawn —
            the same three rising dots the chat uses, so a wait reads the same everywhere. */}
        {busy && pending.length === 0 && (
          <p className="consult-working" role="status">
            <span className="thinking" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <WaitingElapsed />
          </p>
        )}

        {queue.length > 0 && !busy && (
          <div className="panel panel-pad">
            {/* Already answered: kept visible with their answers, so the reader can see how
                far through the batch they are and what will be sent. */}
            {answeredCount > 0 && (
              <ol className="consult-queue">
                {queue.slice(0, answeredCount).map((question, index) => (
                  <li key={index} className="consult-queue-done">
                    <span className="consult-question-label">{question.text}</span>
                    <span className="consult-queue-answer">{answersState[index]}</span>
                  </li>
                ))}
              </ol>
            )}

            {activeQuestion && (
              <>
                <p className="consult-question">
                  <span className="consult-question-label">{activeQuestion.text}</span>
                </p>
                <div className="consult-options">
                  {activeQuestion.options.map((option, index) => {
                    const recommended = index === activeQuestion.recommended;
                    return (
                      <button
                        key={index}
                        type="button"
                        className={`btn consult-option${recommended ? ' primary' : ''}`}
                        onClick={() => recordAnswer(option)}
                      >
                        <span>{option}</span>
                        {recommended && <span className="consult-badge">best</span>}
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {upcomingQuestions.length > 0 && (
              <ol className="consult-queue" start={answeredCount + 2}>
                {upcomingQuestions.map((question, index) => (
                  <li key={index}>{question.text}</li>
                ))}
              </ol>
            )}
          </div>
        )}

        {failure && <div className="note danger">{failure}</div>}

        {/* A turn that shipped neither a question nor a change is the failure the prompt
            forbids and a cheap model does anyway: the prose says "added" and there is no
            diff, no Apply. Rather than leaving the reader to notice, offer the one action
            that resolves it. */}
        {!busy && mode === 'consult' && turn && queue.length === 0 && !proposed && (
          <div className="panel panel-pad">
            <span className="eyebrow">No change proposed</span>
            <p style={{ margin: '6px 0 10px', fontSize: 'var(--text-sm)' }}>
              {turn.refused
                ? `The reply was not applied: ${turn.refused}. Ask again, or pick a different model.`
                : turn.changes && turn.changes.length > 0 && (turn.dropped ?? 0) > 0
                  ? 'The proposed edit could not be applied to this card. Ask again, or say which field you mean.'
                  : 'The consultant described the card but did not change it. Ask it to apply the change.'}
            </p>
            <button
              type="button"
              className="btn primary"
              onClick={() =>
                // Edits only, one per field. Measured on prod: offering the whole-card shape
                // here made the model choose it, and the card shape is what fails — `hy4`
                // returned nothing usable, `glm-5-3` returned a card with no name. Given the
                // edits-only wording, `hy4` returned exactly the three edits that were wanted.
                void send(
                  'Apply it now. Return the edits that make this change — one "replace" edit per ' +
                    'field, each with that field\'s complete new text. Do not return a card. ' +
                    'Do not ask anything else. If it cannot be done, say why in one sentence.',
                )
              }
            >
              Do it
            </button>
          </div>
        )}

        {proposed && (
          <ProposedCard
            card={proposed}
            current={card ?? null}
            mode={mode}
            edits={turn?.changes}
            dropped={turn?.dropped}
          />
        )}

        <div ref={bottomRef} />
      </div>

      {/* The decision, pinned.
          The card's own Apply sits at the foot of a transcript that can be several screens
          long, so on a phone the button a reader came here to press is the one they have to
          hunt for. This bar is outside the scroll area: the count says what it would do, and
          the button is always one thumb away. */}
      {proposed && !busy && (
        <div className="consult-commit">
          <span className="consult-commit-count">
            {mode === 'draft'
              ? 'Draft ready'
              : changes.length > 0
                ? `${changes.length} field${changes.length === 1 ? '' : 's'} change`
                : 'No field differs'}
          </span>
          <button
            type="button"
            className="btn primary"
            disabled={saving || (mode === 'consult' && changes.length === 0)}
            onClick={applyProposal}
          >
            {mode === 'draft' ? (saving ? 'Saving…' : 'Save and edit') : saving ? 'Applying…' : 'Apply'}
          </button>
        </div>
      )}

      {/* Every question is answerable in the user's own words. The options are a shortcut,
          so the box is present whenever there is anything to answer — and in consult mode it
          is also the only way in, since there is no premise box to open with. While a batch
          is pending, the box answers the ACTIVE question and the turn sends when the batch
          is complete. */}
      {canType && (
        <div className="consult-compose">
          {/* A textarea, not an `input`: a premise, a pasted character description or a
              long answer is routinely several lines, and an `input` cannot hold a newline
              at all. `rows={1}` keeps the one-line look until the text wraps. */}
          <textarea
            className="field"
            rows={1}
            value={answer}
            disabled={busy}
            onChange={(event) => patch({ answer: event.target.value })}
            onKeyDown={(event) => {
              // Enter sends on a keyboard; on a phone it makes a newline and the Send button
              // sends, because a soft keyboard has no Shift. See `handleComposerEnter`.
              handleComposerEnter(event, () => {
                if (answer.trim().length === 0) return;
                if (activeQuestion) recordAnswer(answer);
                else void send(answer);
              });
            }}
            placeholder={
              activeQuestion
                ? `Answer ${answeredCount + 1} of ${queue.length} in your own words…`
                : mode === 'consult'
                  ? 'Ask about the card…'
                  : 'Say anything else…'
            }
          />
          <button
            type="button"
            className={busy ? 'btn' : 'btn primary'}
            onClick={() => {
              // The same one-button Stop the chat composer uses: the abort resolves the
              // stream, and the partial text stays on screen.
              if (busy) {
                abortRef.current?.abort();
                return;
              }
              if (activeQuestion) {
                recordAnswer(answer);
                return;
              }
              void send(answer);
            }}
            disabled={!busy && answer.trim().length === 0}
          >
            {busy ? 'Stop' : activeQuestion ? 'Answer' : 'Send'}
          </button>
        </div>
      )}
    </section>
  );
}

/**
 * The changes a proposal makes, or an empty list when there is nothing to compare against.
 *
 * The sticky bar counts these, so the number it shows is the number of fields the diff below
 * actually displays — computed once, from the same function, rather than the bar inventing a
 * count from the edits the model claimed.
 */
function currentChanges(
  current: CharacterCardJson | null,
  proposed: ParsedCard | null,
): FieldChange[] {
  return current && proposed ? collectChanges(current, proposed) : [];
}

/**
 * Builds the list of changes between the card in the form and the card proposed.
 *
 * The diff is the interesting part in consult mode: a wall of text the user has already read
 * tells them nothing about what changed, and "apply" is a decision about the change. Every
 * text field is diffed; the lists and the opening scenes get a before/after row each, because
 * a one-line change to a time does not need a paragraph of context around it.
 */
function collectChanges(current: CharacterCardJson, proposed: ParsedCard): FieldChange[] {
  const changes: FieldChange[] = [];

  for (const field of TEXT_FIELDS) {
    const before = String(current[field.key] ?? '');
    const after = String(proposed[field.key] ?? '');
    if (before === after) continue;
    const diff = diffText(before, after);
    if (diff.hunks.length === 0) continue;
    changes.push({ label: field.label, diff });
  }

  const beforeTags = current.tags.join(', ');
  const afterTags = proposed.tags.join(', ');
  if (beforeTags !== afterTags) {
    changes.push({ label: 'tags', before: beforeTags, after: afterTags });
  }

  // Each opening is diffed on its own, so "change the time of the second alternate" shows up
  // as a change to that opening rather than as an edit somewhere in a joined blob.
  const beforeOpenings = [current.firstMes ?? '', ...current.alternateGreetings];
  const afterOpenings = [proposed.firstMes, ...proposed.alternateGreetings];
  for (let index = 0; index < Math.max(beforeOpenings.length, afterOpenings.length); index++) {
    const before = beforeOpenings[index] ?? '';
    const after = afterOpenings[index] ?? '';
    if (before === after) continue;
    const diff = diffText(before, after);
    if (diff.hunks.length === 0) continue;
    changes.push({ label: openingLabel(index), diff });
  }

  // The scene each opening starts in. Reported per field, because the reader asked for a
  // time and a paragraph of diff around one word would bury it.
  const beforeStates: GreetingState[] = current.greetingStates ?? [];
  const afterStates: GreetingState[] = proposed.greetingStates ?? [];
  for (let index = 0; index < Math.max(beforeStates.length, afterStates.length); index++) {
    const before = beforeStates[index] ?? {};
    const after = afterStates[index] ?? {};
    const rows = GREETING_STATE_FIELDS.filter((key) => (before[key] ?? '') !== (after[key] ?? '')).map(
      (key) => ({ label: key, before: before[key] ?? '', after: after[key] ?? '' }),
    );
    if (rows.length === 0) continue;
    changes.push({ label: `${openingLabel(index)} · scene`, rows });
  }

  return changes;
}

/** One changed line, with the changed columns highlighted. */
function DiffLineRow({ line }: { line: DiffLine }) {
  const mark = line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' ';

  // An edited line is drawn once, with the changed span marked. Splitting it into
  // before/after halves would double the height of the diff and lose the reading position.
  if (line.span && line.replaced !== undefined) {
    const { span } = line;
    return (
      <div className="diff-line diff-line-edited">
        <span className="diff-gutter">{line.afterLine ?? ''}</span>
        <span className="diff-mark">{mark}</span>
        <span className="diff-text">
          {line.text.slice(0, span.afterStart)}
          <mark className="diff-change">{line.text.slice(span.afterStart, span.afterEnd)}</mark>
          {line.text.slice(span.afterEnd)}
        </span>
      </div>
    );
  }

  return (
    <div className={`diff-line diff-line-${line.kind}`}>
      <span className="diff-gutter">{line.afterLine ?? line.beforeLine ?? ''}</span>
      <span className="diff-mark">{mark}</span>
      <span className="diff-text">{line.text.length > 0 ? line.text : '\u00a0'}</span>
    </div>
  );
}

/** One field's change: a header, then either a diff or a pair of before/after rows. */
function ChangeBlock({ change }: { change: FieldChange }) {
  const diff = change.diff;
  const stat = diff ? summarizeDiff(diff) : '';

  return (
    <div className="consult-field">
      <span className="eyebrow consult-field-label">
        {change.label}
        {stat && <span className="diff-stat">{stat}</span>}
      </span>

      {diff &&
        diff.hunks.map((hunk, hunkIndex) => (
          <div key={hunkIndex} className="diff">
            {hunk.lines.map((line, lineIndex) => (
              <DiffLineRow key={lineIndex} line={line} />
            ))}
          </div>
        ))}

      {change.rows?.map((row) => (
        <div key={row.label} className="diff-pair">
          <span className="diff-pair-label">{row.label}</span>
          <p className="consult-before">{row.before.length > 0 ? row.before : '— empty —'}</p>
          <p className="consult-after">{row.after.length > 0 ? row.after : '— empty —'}</p>
        </div>
      ))}

      {change.before !== undefined && change.after !== undefined && (
        <div className="diff-pair">
          <p className="consult-before">{change.before.length > 0 ? change.before : '— empty —'}</p>
          <p className="consult-after">{change.after.length > 0 ? change.after : '— empty —'}</p>
        </div>
      )}
    </div>
  );
}

/**
 * The card the consultant wants to write.
 *
 * In consult mode the interesting part is the DIFF: a wall of text the user has already read
 * tells them nothing about what changed, and "apply" is a decision about the change. In draft
 * mode there is nothing to compare against, so the fields are listed.
 */
function ProposedCard({
  card,
  current,
  mode,
  edits,
  dropped,
}: {
  card: ParsedCard;
  current: CharacterCardJson | null;
  mode: 'draft' | 'consult';
  /** What the reply actually asked for. Shown above the diff so the change has a name. */
  edits?: CardEdit[];
  dropped?: number;
}) {
  const permanent = PERMANENT.reduce((sum, field) => sum + estimateTokens(String(card[field] ?? '')), 0);
  const changes = current ? collectChanges(current, card) : [];

  return (
    <div className="panel panel-pad">
      <span className="eyebrow" style={{ display: 'block' }}>
        {mode === 'draft' ? 'Proposed card' : 'Proposed revision'}
      </span>
      <p style={{ margin: '8px 0 12px', fontSize: 'var(--text-sm)' }}>
        <span className="data" style={{ color: 'var(--brass)' }}>
          {permanent}
        </span>{' '}
        permanent tokens — paid on every turn, forever.
      </p>

      {/* The edits, in the model's own terms. The diff below is the evidence; this is the
          claim, and giving the reader both means a rewrite cannot hide behind a hunk. */}
      {edits && edits.length > 0 && (
        <p className="form-hint" style={{ marginTop: -4, marginBottom: 10 }}>
          {edits.map(describeEdit).join(' · ')}
          {dropped !== undefined && dropped > 0 && ` · ${dropped} edit(s) could not be applied`}
        </p>
      )}

      {current && changes.length === 0 && (
        <p className="form-hint" style={{ margin: 0 }}>
          Nothing differs from the card in the form.
        </p>
      )}

      {current && changes.map((change) => <ChangeBlock key={change.label} change={change} />)}

      {!current && (
        <>
          <p style={{ margin: 0, fontSize: 'var(--text-sm)' }}>
            <span className="eyebrow consult-field-label">name</span>
            {card.name}
          </p>
          {TEXT_FIELDS.map((field) => {
            const text = String(card[field.key] ?? '');
            if (text.length === 0) return null;
            return (
              <div key={String(field.key)} className="consult-field">
                <span className="eyebrow consult-field-label">{field.label}</span>
                <p style={{ margin: 0, fontSize: 'var(--text-sm)', whiteSpace: 'pre-wrap' }}>{text}</p>
              </div>
            );
          })}
          {card.tags.length > 0 && (
            <p className="form-hint" style={{ marginTop: 10 }}>
              tags · {card.tags.join(', ')}
            </p>
          )}
        </>
      )}

      {/* The button lives in the sticky bar now — see `consult-commit`. A second one here
          would be the same action twice, with the scrolling one the harder to reach. */}
    </div>
  );
}

/** One edit as a short phrase: "description · appended". */
function describeEdit(edit: CardEdit): string {
  const where =
    edit.index === undefined ? edit.field : `${edit.field}[${edit.index}]`;
  return edit.op === 'replace'
    ? `${where} · replaced`
    : edit.op === 'append'
      ? `${where} · appended`
      : edit.op === 'add'
        ? `${where} · added “${String(edit.value ?? '')}”`
        : `${where} · removed “${String(edit.value ?? '')}”`;
}
