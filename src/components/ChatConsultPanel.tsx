import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { apiJson, streamChatConsult, type ConsultPhase } from '../lib/api';
import { messageOf } from '../lib/hooks';
import { handleComposerEnter } from '../lib/composer';
import { Markdown } from './Markdown';
import { decodeConsultChoice } from '../lib/consultChoice';
import { ConsultModelPicker, readConsultModel, storeConsultModel } from './ConsultModelPicker';
import { ConsultReasoningPicker, readConsultReasoning, storeConsultReasoning } from './ConsultReasoning';
import type { ReasoningEffort } from '../lib/reasoning';
import type { DiagnoseFinding, DiagnoseFix, DiagnoseTurn } from '../lib/diagnoseTypes';

/** One turn of the conversation, as the client holds it. Mirrors `ChatConsultMessage`. */
export interface ChatConsultMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** The parsed reply. Mirrors `ChatConsultTurn` in `worker/src/chatConsult.ts`. */
export interface ChatConsultTurn {
  say: string;
  question: {
    text: string;
    options: string[];
    recommended: number;
  } | null;
}

/**
 * The part of the chat consultant's state that outlives the dock.
 *
 * Owned by the chat screen so closing the dock and reopening it continues the conversation
 * instead of starting a new one — which is what closing a panel should mean. The transient
 * parts deliberately do NOT live here: a stream in flight when the dock closes is abandoned,
 * and a failure belongs to the turn that produced it.
 */
export interface ChatConsultSession {
  /** Next-line advice, or a diagnostic investigation. */
  mode: 'advise' | 'diagnose';
  messages: ChatConsultMessage[];
  /** The suggestions from the last reply, if it offered any. */
  question: ChatConsultTurn['question'];
  /** A half-typed question, kept so closing mid-sentence does not lose it. */
  answer: string;
  /** The latest diagnosis's checkable claims. */
  findings: DiagnoseFinding[];
  /** The latest diagnosis's proposed fixes, before the reader applies any. */
  fixes: DiagnoseFix[];
  /** What the reader has applied, newest first. */
  changes: string[];
}

/** A session with nothing in it, for a fresh chat. */
export function emptyChatConsultSession(): ChatConsultSession {
  return {
    mode: 'advise',
    messages: [],
    question: null,
    answer: '',
    findings: [],
    fixes: [],
    changes: [],
  };
}

function fixKey(fix: DiagnoseFix): string {
  return `${fix.kind}:${'id' in fix ? fix.id : fix.label}`;
}

/**
 * The consultant, as a floating dock over the chat.
 *
 * Modelled on `ConsultPanel` — the same classes, the same streaming and transcript handling,
 * so the two behave identically — but it is deliberately NOT a variant of it. `ConsultPanel`
 * is built around `mode: 'draft' | 'consult'`, a character prop, and a whole diff/apply tail;
 * none of that exists here, and extracting a shared core would mean parameterising every
 * one of those seams.
 *
 * The one thing it adds is `onUse`: a suggestion — the advice itself, or one of the
 * numbered options — can be dropped into the chat composer, left there to be edited, and
 * sent by the reader when they are ready. The dock stays open, so a second suggestion can
 * replace the first.
 */
export function ChatConsultPanel({
  chatId,
  session,
  onSession,
  onUse,
  onChanged,
  onClose,
  dragHandlers,
}: {
  chatId: string;
  session: ChatConsultSession;
  onSession: (session: ChatConsultSession) => void;
  /** Puts text in the chat composer. Never sends it. */
  onUse: (text: string) => void;
  /** Re-reads the chat after an applied fix changed the transcript or memory. */
  onChanged: () => void;
  onClose: () => void;
  /**
   * Drag handlers for the header, supplied by `ConsultDock`. The header is the grab bar, so
   * the handlers belong here rather than on a second header rendered by the dock — one
   * header, one place it can drift.
   */
  dragHandlers?: {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  };
}) {
  const { mode, messages, question, answer, findings, fixes, changes } = session;
  const [pending, setPending] = useState('');
  const [busy, setBusy] = useState(false);
  /**
   * Which part of the reply is being written. Only `say` and `question` are reachable here:
   * this consultant answers about the scene and never edits anything, and the prompt says so.
   * The type is the wire's own union rather than a narrowed copy of it.
   */
  const [phase, setPhase] = useState<ConsultPhase>('say');
  const [failure, setFailure] = useState<string | null>(null);
  /**
   * The model this dock runs on, chosen in the dock. `null` is "the configured
   * side-channel pair", which is today's behaviour and the default the picker labels.
   */
  const [model, setModel] = useState<string | null>(() => readConsultModel('chat'));
  const [reasoning, setReasoning] = useState<ReasoningEffort>(() => readConsultReasoning('chat'));
  const [thinking, setThinking] = useState('');
  const [applying, setApplying] = useState<string | null>(null);
  // The stream in flight, so the reader can stop it and so closing the dock does not leave
  // it running to completion unseen.
  const abortRef = useRef<AbortController | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  /**
   * Writes the durable part back to the parent.
   *
   * Every call takes the whole session rather than a patch: the parent's copy is the only
   * copy, and a partial write would let a field set by one handler be clobbered by a stale
   * read in another. `pending` is not here — a stream in flight when the dock closes is
   * abandoned, and re-showing half a sentence on reopen would present it as a finished reply.
   */
  const setSession = onSession;
  // The latest session, read by `patch`. The streaming callbacks below outlive the render
  // that started them, so reading the fields straight from the closure re-wrote a cleared
  // composer with the text that had just been sent.
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const patch = (next: Partial<ChatConsultSession>) => {
    const merged = { ...sessionRef.current, ...next };
    sessionRef.current = merged;
    setSession(merged);
  };

  /**
   * Pins the transcript to its foot.
   *
   * `scrollTop` is assigned rather than `scrollIntoView`-ed on a sentinel: the sentinel
   * scroll is animated and can land short when the content above it is still settling, which
   * leaves the newest line above the fold. The assignment is instant and exact. Two frames
   * are needed when the content just changed — the first fires before the new layout is
   * measurable, the second after it. Harmless when the first already landed.
   */
  function scrollToBottom() {
    const box = transcriptRef.current;
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    requestAnimationFrame(() => {
      box.scrollTop = box.scrollHeight;
    });
  }

  // The text is the progress indicator, so it must stay in view without the reader scrolling
  // after it. `failure` is in the list for the same reason: a failure below the fold reads
  // as "nothing happened".
  useEffect(() => {
    scrollToBottom();
  }, [pending, messages.length, failure, busy, findings.length, fixes.length, changes.length, thinking]);


  /** Switch between next-line advice and a chat diagnosis. Starts a fresh transcript. */
  function switchMode(next: 'advise' | 'diagnose') {
    if (next === mode) return;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setPending('');
    setFailure(null);
    setThinking('');
    setPhase('say');
    patch({
      mode: next,
      messages: [],
      question: null,
      answer: '',
      findings: [],
      fixes: [],
      changes: [],
    });
  }

  /**
   * Apply one proposed fix.
   *
   * The model proposed it; this is the reader's click. The server re-validates the object
   * and re-scopes every id to this chat, then returns what actually changed. The fix is
   * removed from the list so it cannot be applied twice, and the change stays visible in
   * the dock.
   */
  async function applyFix(fix: DiagnoseFix) {
    const key = fixKey(fix);
    setApplying(key);
    setFailure(null);
    try {
      const result = await apiJson<{ change: { label: string; after: string } }>(
        `/api/chats/${encodeURIComponent(chatId)}/diagnose/apply`,
        { method: 'POST', body: JSON.stringify({ fix }) },
      );
      const label = result.change?.label ?? fix.label;
      const after = result.change?.after ?? 'applied';
      patch({
        fixes: sessionRef.current.fixes.filter((entry) => fixKey(entry) !== key),
        changes: [`${label}: ${after}`, ...sessionRef.current.changes].slice(0, 10),
      });
      onChanged();
    } catch (cause) {
      setFailure(messageOf(cause));
    } finally {
      setApplying(null);
    }
  }

  async function send(content: string) {
    const text = content.trim();
    if (busy || text.length === 0) return;

    // The reader's turn is appended BEFORE the request so the transcript shows what was
    // asked while the answer streams, rather than after it.
    const next = [...messages, { role: 'user' as const, content: text }];
    patch({ messages: next, answer: '', question: null, findings: [], fixes: [] });
    setPending('');
    setFailure(null);
    setThinking('');
    setPhase('say');
    setBusy(true);

    let streamed = '';
    // Whether a terminal frame arrived. Read in `finally` instead of the `pending` state,
    // which this closure captures stale — checking it there re-showed the streamed text after
    // the turn frame had already committed the same words to the transcript.
    let settled = false;
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await streamChatConsult<ChatConsultTurn | DiagnoseTurn>(
        chatId,
        {
          messages: next,
          mode,
          reasoning,
          // The picker value names its gateway; the worker takes the two separately.
          model: model ? decodeConsultChoice(model).model : undefined,
          provider: model ? decodeConsultChoice(model).provider ?? undefined : undefined,
        },
        (frame) => {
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
          settled = true;
          if (mode === 'diagnose') {
            const diagnosis = frame.turn as DiagnoseTurn;
            patch({
              messages: [...next, { role: 'assistant', content: diagnosis.say }],
              question: null,
              findings: diagnosis.findings,
              fixes: diagnosis.fixes,
            });
          } else {
            const advice = frame.turn as ChatConsultTurn;
            patch({
              messages: [...next, { role: 'assistant', content: advice.say }],
              question: advice.question ?? null,
              findings: [],
              fixes: [],
            });
          }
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
      // A stream that ended without a terminal frame still showed the reader something; the
      // partial text stays on screen rather than vanishing, which is what makes the failure
      // readable.
      if (!settled && streamed.length > 0) setPending(streamed);
      setBusy(false);
    }
  }

  // Closing the dock mid-answer stops the request rather than letting it finish unseen.
  useEffect(() => () => abortRef.current?.abort(), []);

  const phaseLabel =
    mode === 'diagnose'
      ? phase === 'planning'
        ? 'Planning the investigation…'
        : phase === 'reading'
          ? 'Reading memory and transcript…'
          : 'Writing the diagnosis…'
      : phase === 'question'
        ? 'Writing the question…'
        : 'Writing the advice…';

  return (
    <section className="consult-pane">
      <header className="consult-pane-head" {...dragHandlers}>
        <span className="eyebrow">Consultant</span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ConsultModelPicker
            value={model}
            disabled={busy}
            onChange={(next) => {
              setModel(next);
              storeConsultModel('chat', next);
            }}
          />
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
        </span>
      </header>

      <div
        className="consult-modes"
        role="tablist"
        aria-label="Consultant mode"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '0 12px 10px',
          flexWrap: 'wrap',
        }}
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'advise'}
          className={mode === 'advise' ? 'btn primary' : 'btn quiet'}
          disabled={busy}
          onClick={() => switchMode('advise')}
        >
          Next move
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'diagnose'}
          className={mode === 'diagnose' ? 'btn primary' : 'btn quiet'}
          disabled={busy}
          onClick={() => switchMode('diagnose')}
        >
          Diagnose
        </button>
        <span style={{ marginLeft: 'auto' }}>
          <ConsultReasoningPicker
            value={reasoning}
            disabled={busy}
            onChange={(next) => {
              setReasoning(next);
              storeConsultReasoning('chat', next);
            }}
          />
        </span>
      </div>

      <div className="consult-transcript" ref={transcriptRef}>
        {/* Nothing has been asked yet. One line saying what this is for, and no other chrome:
            the composer below is the only thing there is to do. */}
        {messages.length === 0 && !busy && (
          <div>
            <p className="form-hint" style={{ margin: 0 }}>
              {mode === 'advise'
                ? 'Ask what to do next, or how to raise the stakes.'
                : 'Describe what is wrong: repetition, a stale callback, pacing, a setting. The consultant reads the transcript, memories, settings and prompt, then proposes fixes you approve.'}
            </p>
            {mode === 'diagnose' && (
              <div className="consult-options" style={{ marginTop: 10 }}>
                {[
                  'Why is she repeating herself?',
                  'Why does she keep bringing up an old detail?',
                  'Is the memory hurting the prose?',
                ].map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="btn quiet consult-use"
                    onClick={() => void send(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {messages.map((message, index) =>
          message.role === 'user' ? (
            <p key={index} className="consult-asked">
              {message.content}
            </p>
          ) : (
            <div key={index} className="consult-answer">
              <div className="prose">
                <Markdown content={message.content} />
              </div>
              {/* The advice, usable as written. It is a whole reply rather than a line, so it
                  lands in the composer to be edited down before it is sent. A diagnosis is
                  not a line to send; its actions are the Apply buttons below. */}
              {mode === 'advise' && (
                <button
                  type="button"
                  className="btn quiet consult-use"
                  onClick={() => onUse(message.content)}
                >
                  Use this
                </button>
              )}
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

        {/* The prose is done and the question is still being written. Without this the dock
            looks finished the moment `say` stops streaming. */}
        {busy && pending.length > 0 && phase !== 'say' && (
          <p className="consult-working" role="status">
            <span className="thinking" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {phaseLabel}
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
            {phaseLabel}
          </p>
        )}

        {question && !busy && (
          <div className="panel panel-pad">
            {question.text.length > 0 && (
              <p className="consult-question">
                <span className="consult-question-label">{question.text}</span>
              </p>
            )}
            <div className="consult-options">
              {question.options.map((option, index) => {
                const recommended = index === question.recommended;
                return (
                  <div key={index} className="consult-suggestion">
                    <span className="consult-suggestion-text">{option}</span>
                    {/* The suggestion itself is text, not a button: pressing it does not
                        answer the question, it puts the words in the composer. Answering is
                        what the composer below is for. */}
                    <span className="consult-suggestion-actions">
                      {recommended && <span className="consult-badge">best</span>}
                      <button
                        type="button"
                        className="btn quiet consult-use"
                        onClick={() => onUse(option)}
                      >
                        Use
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {mode === 'diagnose' && !busy && findings.length > 0 && (
          <div className="panel panel-pad">
            <span className="eyebrow">Findings</span>
            {findings.map((finding, index) => (
              <div key={`${index}-${finding.claim}`} style={{ marginTop: 8 }}>
                <p style={{ margin: 0 }}>{finding.claim}</p>
                <p className="form-hint" style={{ margin: 0 }}>
                  {finding.evidence}
                  {finding.confidence ? ` · ${finding.confidence} confidence` : ''}
                </p>
              </div>
            ))}
          </div>
        )}

        {mode === 'diagnose' && !busy && fixes.length > 0 && (
          <div className="panel panel-pad">
            <span className="eyebrow">Proposed fixes</span>
            {fixes.map((fix) => {
              const key = fixKey(fix);
              const working = applying === key;
              return (
                <div
                  key={key}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 10,
                    marginTop: 8,
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <p style={{ margin: 0 }}>{fix.label}</p>
                    {fix.detail && (
                      <p className="form-hint" style={{ margin: 0 }}>
                        {fix.detail}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={applying !== null}
                    onClick={() => void applyFix(fix)}
                  >
                    {working ? 'Applying…' : 'Apply'}
                  </button>
                </div>
              );
            })}
            <p className="form-hint" style={{ marginTop: 10, marginBottom: 0 }}>
              Every fix is a proposal until you press Apply. The change is reported here and
              the chat reloads.
            </p>
          </div>
        )}

        {mode === 'diagnose' && changes.length > 0 && (
          <div className="panel panel-pad">
            <span className="eyebrow">Applied</span>
            {changes.map((change, index) => (
              <p key={`${index}-${change}`} className="form-hint" style={{ margin: '6px 0 0' }}>
                {change}
              </p>
            ))}
          </div>
        )}

        {failure && <div className="note danger">{failure}</div>}

        <div ref={bottomRef} />
      </div>

      <div className="consult-compose">
        {/* A textarea, not an `input`: a question about the scene is routinely several lines,
            and an `input` cannot hold a newline at all. `rows={1}` keeps the one-line look
            until the text wraps. */}
        <textarea
          className="field"
          rows={1}
          value={answer}
          disabled={busy}
          onChange={(event) => patch({ answer: event.target.value })}
          onKeyDown={(event) => {
            // Enter sends on a keyboard; on a phone it makes a newline and the Send button
            // sends, because a soft keyboard has no Shift. See `handleComposerEnter`.
            handleComposerEnter(event, () => void send(answer));
          }}
          placeholder={
            mode === 'diagnose' ? 'Describe what’s wrong…' : 'Ask about this scene…'
          }
        />
        <button
          type="button"
          className={busy ? 'btn' : 'btn primary'}
          onClick={() => {
            // The same one-button Stop the chat composer uses.
            if (busy) {
              abortRef.current?.abort();
              return;
            }
            void send(answer);
          }}
          disabled={!busy && answer.trim().length === 0}
        >
          {busy ? 'Stop' : mode === 'diagnose' ? 'Diagnose' : 'Ask'}
        </button>
      </div>
    </section>
  );
}
