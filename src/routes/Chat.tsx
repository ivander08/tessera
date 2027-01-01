import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { apiFetch, apiJson, streamChat, type TurnMode } from '../lib/api';
import type { MessageRow, ProseStatus, Transcript } from '../lib/apiTypes';
import type { WorldState } from '../lib/state/schema';
import { messageOf, useAsync } from '../lib/hooks';
import { BUILTIN_STEERS, parseSteers } from '../lib/steers';
import { enterMakesNewline, handleComposerEnter, refocusesAfterSend } from '../lib/composer';
import { AppBar, BackLink, MenuAction, MenuLabel, MenuSep } from '../components/AppBar';
import { PresetMenu } from '../components/PresetMenu';
import { PersonaMenu } from '../components/PersonaMenu';
import { Turn, type CastVoice, type TurnView } from '../components/Turn';
import { MessageActions } from '../components/MessageActions';
import { Modal } from '../components/Modal';
import { ConsultDock } from '../components/ConsultDock';
import {
  ChatConsultPanel,
  emptyChatConsultSession,
  type ChatConsultSession,
} from '../components/ChatConsultPanel';
import { ConfirmPrompt } from '../components/ConfirmPrompt';
import { useToast } from '../components/Toast';
import { SceneBar } from '../components/SceneBar';
import { CastPanel } from '../components/CastPanel';
import { CraftPanel } from '../components/CraftPanel';
import { SearchPanel } from '../components/SearchPanel';
import { AppearancePanel } from '../components/AppearancePanel';
import StatePanel from './State';
import MemoryPanel from './Memory';

/** How many earlier turns one tap of "show earlier" loads. */
const WINDOW_STEP = 80;

/**
 * How many pages a search jump will load before giving up.
 *
 * Ten pages is 800 turns. Past that, reading the whole conversation to satisfy one tap is
 * the unbounded behaviour this phase exists to remove — so the panel shows the excerpt
 * instead, which is the honest answer rather than a silent no-op.
 */
const JUMP_PAGE_CAP = 10;

/**
 * Scrolls the window to the true bottom of the document.
 *
 * `scrollIntoView` on a sentinel element is the obvious approach and it is wrong here:
 * `block: 'end'` aligns the SENTINEL with the bottom of the viewport, and the transcript
 * carries bottom padding below it plus the descenders of the last line above it, so the
 * last few pixels of prose stay under the composer. Measuring the document and scrolling
 * to its height lands where the reader means.
 *
 * Called after a frame so the new rows have been laid out — the height read in the same
 * tick as the state update is the height BEFORE the reply was appended, which is why an
 * immediate scroll lands short. A second frame follows the first: the first lands on the
 * height before the browser has laid out what changed size in the same commit, which
 * leaves the last line under the composer.
 */
function scrollToBottom(): void {
  const toBottom = () =>
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' });
  requestAnimationFrame(() => {
    toBottom();
    requestAnimationFrame(toBottom);
  });
}

/**
 * What removing a turn costs, in one sentence.
 *
 * `after` is the number of turns written after it, counted from the window the reader is
 * looking at. A version at the position is not a loss — it is already in the database and
 * takes the turn's place — so the sentence only warns about what leaves the scene.
 */
function deleteWarning(after: number, hasVersions: boolean): string {
  if (after === 0) {
    return hasVersions
      ? 'Another version of this reply takes its place.'
      : 'This is the last turn in the scene. Nothing brings it back.';
  }
  const leaving =
    after === 1
      ? 'the turn written after it leaves the scene'
      : `the ${after} turns written after it leave the scene`;
  return hasVersions
    ? `Another version of this reply takes its place, and ${leaving}.`
    : `${leaving[0].toUpperCase()}${leaving.slice(1)}. Nothing brings them back.`;
}

function MemoryGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H10a2 2 0 0 1 2 2v13a1.6 1.6 0 0 0-1.6-1.6H4z" />
      <path d="M20 5.5A1.5 1.5 0 0 0 18.5 4H14a2 2 0 0 0-2 2v13a1.6 1.6 0 0 1 1.6-1.6H20z" />
    </svg>
  );
}

interface Pending {
  mode: TurnMode;
  text: string;
  targetId: string | null;
  /** The user's own text, shown immediately for `send` rather than after the round trip. */
  sent?: string;
  /**
   * The stream is over but the refetch has not landed.
   *
   * Clearing the overlay the instant the last frame arrives puts the OLD text back on
   * screen until `reload()` resolves — a regenerate visibly reverts for a moment before
   * the new reply appears. While settling, the overlay stays and keeps showing what was
   * just written.
   */
  settling?: boolean;
  /** The server's pre-first-token status; shown by the thinking row while text is empty. */
  phase?: 'assembling' | 'waiting' | 'thinking';
}

/**
 * One row of the transcript.
 *
 * Extracted and memoized so a streaming reply does not re-render the whole scene. The
 * overlay's text is passed as a string rather than as the overlay object: the object's
 * identity changes on every delta, so a row that took it would re-render on every frame
 * even though its own content did not change. Every handler is a stable `useCallback` from
 * the parent for the same reason — `memo` on the row is worthless if its props are fresh
 * arrows.
 */
const TurnRow = memo(function TurnRow({
  message,
  name,
  avatar,
  cast,
  macros,
  sceneState,
  isOpening,
  isUser,
  isTarget,
  overlayText,
  truncated,
  editing,
  busy,
  after,
  onContinue,
  onRegenerate,
  onFixProse,
  onEditStart,
  onEditCancel,
  onEditSave,
  onSwipe,
  onDeleteTurn,
  phase,
  fixing,
  proseTimedOut,
  onCheckProse,
  hideProseFlags,
}: {
  message: TurnView;
  /** The server's pre-first-token status, shown while this row is the thinking row. */
  phase?: string;
  name: string;
  avatar?: string | null;
  cast?: CastVoice[];
  macros: { char: string; user: string };
  sceneState?: WorldState | null;
  isOpening: boolean;
  isUser: boolean;
  isTarget: boolean;
  /** The streamed replacement text for this slot, or null when this row is not the target. */
  overlayText: string | null;
  truncated: boolean;
  editing: boolean;
  busy: boolean;
  /** How many turns after this one leave the scene with it. */
  after: number;
  onContinue: (messageId: string) => void;
  onRegenerate: (messageId: string) => void;
  onFixProse?: (messageId: string) => void;
  fixing: boolean;
  /** The repair poll gave up; pending rows offer "check again" instead of a spinner. */
  proseTimedOut: boolean;
  /** Re-checks a stalled repair: reloads the transcript and resumes polling. */
  onCheckProse: () => void;
  /** Global display preference: hide flag-only prose lines. */
  hideProseFlags?: boolean;
  onEditStart: (messageId: string) => void;
  onEditCancel: () => void;
  onEditSave: (messageId: string, content: string) => void;
  onSwipe: (messageId: string, direction: 'prev' | 'next') => void;
  onDeleteTurn: (target: {
    id: string;
    after: number;
    isUser: boolean;
    hasVersions: boolean;
  }) => void;
}) {
  // The turn being redone. Its reply replaces this slot rather than appending, so
  // regenerating an early message shows the new version where the reader is looking
  // instead of at the bottom of a scene they then have to scroll up from. While the
  // new reply is still in its wait/reasoning phase the slot shows the thinking row
  // (dots + phase), exactly like a fresh send — the old reply is not kept on screen.
  if (isTarget && overlayText !== null && !isUser) {
    return overlayText.length === 0 ? (
      <Turn
        message={{ ...message, content: '' }}
        name={name}
        avatar={avatar}
        macros={macros}
        dropCap={isOpening}
        thinking
        phase={phase}
      />
    ) : (
      <Turn
        // `display` must be overridden too: Turn renders `display ?? content`, and a
        // preset with display regexes (FF) stores the old reply's processed text there.
        // Overriding only `content` kept re-rendering the previous reply for the whole
        // stream — measured on a live FF chat, the slot showed the old text until the
        // refetch landed with the new message's own display.
        message={{ ...message, content: overlayText, display: overlayText, prose: undefined }}
        name={name}
        avatar={avatar}
        macros={macros}
        dropCap={isOpening}
        streaming
        hideProseFlags={hideProseFlags}
      />
    );
  }

  const hasVersions = (message.swipes?.length ?? 1) > 1;
  return (
    <Turn
      message={message}
      name={name}
      avatar={avatar}
      cast={cast}
      macros={macros}
      sceneState={sceneState}
      // The marker belongs to the reply that hit the cap, and Continue asks for
      // more of that same reply — the same call an empty send makes.
      truncated={truncated}
      onContinue={truncated ? () => onContinue(message.id) : undefined}
      // In the transcript you are already reading one character, so the portrait has
      // nothing else to do — enlarging it is the only useful action, and it is also how
      // you check an import carried an avatar.
      zoomAvatar
      // The first thing in the scene opens with a drop cap; everything else is body text.
      dropCap={isOpening}
      editing={editing}
      busy={busy}
      onRetryProse={!isUser && onFixProse ? () => onFixProse(message.id) : undefined}
      fixingProse={fixing}
      proseTimedOut={proseTimedOut}
      onCheckProse={onCheckProse}
      hideProseFlags={hideProseFlags}
      onEditStart={() => onEditStart(message.id)}
      onEditCancel={onEditCancel}
      onEditSave={(content) => onEditSave(message.id, content)}
      actions={
        editing ? null : (
          <MessageActions
            canSwipeLeft={(message.swipeIndex ?? 0) > 0}
            canSwipeRight={(message.swipeIndex ?? 0) < (message.swipes?.length ?? 1) - 1}
            swipeIndex={message.swipeIndex ?? 0}
            swipeCount={message.swipes?.length ?? 1}
            onSwipe={(direction) => onSwipe(message.id, direction)}
            onCopy={() => message.content}
            onEdit={() => onEditStart(message.id)}
            // Rows after this one are exactly the turns that go with it: the window ends
            // at the tail of the path, so nothing that follows is missing from it.
            onDelete={() => onDeleteTurn({ id: message.id, after, isUser, hasVersions })}
            onRegenerate={
              // Offered on every reply, not only the newest. Regenerating an earlier one
              // is a branch: the new version takes that position and the turns after it
              // step out of the transcript until you swipe back, which is what makes
              // rewriting a scene's direction possible without losing the scene you had.
              !isUser ? () => onRegenerate(message.id) : undefined
            }
            onFixProse={!isUser && onFixProse ? () => onFixProse(message.id) : undefined}
            proseIssues={
              message.prose?.status === 'issues' ? message.prose.count : undefined
            }
            fixing={fixing}
            busy={busy}
          />
        )
      }
    />
  );
});

export default function Chat() {
  const { id = '' } = useParams();
  const { data, error, loading, reload } = useAsync(
    () => apiJson<Transcript>(`/api/chats/${encodeURIComponent(id)}/messages`),
    [id],
  );

  // The unsent line, kept per chat across reloads and discarded tabs. Mobile Safari
  // kills background tabs, and a draft that only lived in state died with them.
  const [draft, setDraft] = useState(() => {
    try {
      return localStorage.getItem(`tessera:draft:${id}`) ?? '';
    } catch {
      return '';
    }
  });
  useEffect(() => {
    try {
      if (draft.length > 0) localStorage.setItem(`tessera:draft:${id}`, draft);
      else localStorage.removeItem(`tessera:draft:${id}`);
    } catch {
      // Private mode: the draft simply does not survive a reload.
    }
  }, [draft, id]);
  // The one-shot steer for the next turn; see `BUILTIN_STEERS`. Captured by `run` and
  // cleared the moment a turn starts, so it applies exactly once — to this reply and no
  // other.
  const [steer, setSteer] = useState<string | null>(null);

  // Custom chips from the settings row, shown ahead of the built-in six. A settings
  // failure leaves the built-in row: the fetch is decoration on a row that already works,
  // so its error is deliberately unread (`useAsync` requires a reader to surface one).
  const settings = useAsync(() => apiJson<Record<string, string>>('/api/settings'), []);
  const steers = [...parseSteers(settings.data?.steers), ...BUILTIN_STEERS];
  const hideProseFlags = settings.data?.proseFlags === 'hide';

  // Derived/off chats draw neither the scene bar nor the per-turn scene line: FF's own
  // header is the visible clock, and a second line under every reply is the duplication
  // those modes exist to remove. Visibility follows stateMode alone (an automatic chat on
  // an FF preset keeps both lines until its mode is flipped).
  const sceneSetup = useAsync(
    () =>
      apiJson<{ setup: { stateMode: 'automatic' | 'manual' | 'derived' | 'off' } }>(
        `/api/chats/${encodeURIComponent(id)}/scene`,
      ),
    [id],
  );
  const hideScene =
    sceneSetup.data?.setup.stateMode === 'derived' || sceneSetup.data?.setup.stateMode === 'off';

  // Which edges of the chip row hide content, written straight onto the row as data
  // attributes rather than into component state: a scroll handler firing setState on
  // every pixel would re-render the whole transcript for two booleans. The row hides its
  // scrollbar, so without a fade the chips past the fold are invisible and
  // undiscoverable; the mask only covers an edge that actually hides something. The
  // measurement reruns on scroll (the handler), after the custom chips arrive (they
  // change the row's width), and on resize (a rotation can turn overflow off entirely).
  const steerRef = useRef<HTMLDivElement | null>(null);
  const measureSteerFades = useCallback(() => {
    const el = steerRef.current;
    if (!el) return;
    const start = el.scrollLeft > 1;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    const at = `${start ? 's' : ''}${end ? 'e' : ''}`;
    if (el.dataset.fades !== at) {
      el.dataset.fades = at;
      el.dataset.fadeStart = start ? 'true' : 'false';
      el.dataset.fadeEnd = end ? 'true' : 'false';
    }
  }, []);
  useLayoutEffect(() => {
    measureSteerFades();
    window.addEventListener('resize', measureSteerFades);
    return () => window.removeEventListener('resize', measureSteerFades);
  }, [measureSteerFades, steers.length]);

  // Drag to scroll the row, with click suppression for every pointer kind.
  //
  // Mouse: the row is scrolled by hand (manual scrollLeft, pointer captured at the drag
  // threshold). Touch and pen: the row pans ITSELF natively, so the handlers here only
  // track the gesture — once a press has clearly become a horizontal drag (10px and more
  // sideways than down, so a resting thumb or a stray diagonal never counts), the click the
  // browser may still fire at release is swallowed. That is the reported mobile bug: a
  // drag that ended on a chip "snapped" the chip armed even though the reader was scrolling.
  const steerDrag = useRef({ startX: 0, startY: 0, startScrollLeft: 0, moved: false, kind: '' });
  const suppressSteerClick = useRef(false);
  const onSteerPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      suppressSteerClick.current = false;
      steerDrag.current = {
        startX: event.clientX,
        startY: event.clientY,
        startScrollLeft: event.currentTarget.scrollLeft,
        moved: false,
        kind: event.pointerType,
      };
    },
    [],
  );
  const onSteerPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const state = steerDrag.current;
      if (!state) return;
      const dx = event.clientX - state.startX;
      if (!state.moved) {
        const threshold = state.kind === 'mouse' ? 5 : 10;
        if (Math.abs(dx) <= threshold || Math.abs(dx) <= Math.abs(event.clientY - state.startY)) {
          return;
        }
        state.moved = true;
        suppressSteerClick.current = true;
        event.currentTarget.dataset.dragging = 'true';
        if (state.kind !== 'mouse') {
          // Touch and pen pan the row natively — implicit pointer capture keeps these
          // events arriving at the row, and there is nothing to scroll by hand.
          return;
        }
        // Captured here, not on pointerdown: capturing the row retargets the whole
        // pointer stream, so the click generated at release lands on the row instead of
        // the chip under it — capturing from the start turned every chip press into a
        // no-op. Capturing only once a real drag begins keeps an un-dragged press a
        // click, and still keeps tracking once the pointer leaves the row.
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      event.preventDefault();
      event.currentTarget.scrollLeft = state.startScrollLeft - dx;
    },
    [],
  );
  const onSteerPointerEnd = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (steerDrag.current.moved) {
        steerDrag.current.moved = false;
        event.currentTarget.dataset.dragging = 'false';
        measureSteerFades();
      }
      steerDrag.current = { startX: 0, startY: 0, startScrollLeft: 0, moved: false, kind: '' };
    },
    [measureSteerFades],
  );
  const onSteerClickCapture = useCallback((event: React.MouseEvent) => {
    if (!suppressSteerClick.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppressSteerClick.current = false;
  }, []);
  const [pending, setPending] = useState<Pending | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [fixingId, setFixingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // The turn the reader asked to remove when turns after it would leave the scene with it.
  // `after` is the count of rows that go, computed from the window — the window ends at the
  // tail of the path, so every row after this one in it is a row that leaves.
  const [confirmDelete, setConfirmDelete] = useState<
    { id: string; after: number; isUser: boolean; hasVersions: boolean } | null
  >(null);
  const toast = useToast();
  // The id of the reply that hit the provider's output cap, so its own turn can say so.
  // Cleared when the next turn starts: the marker belongs to one reply, not to the chat.
  const [truncatedId, setTruncatedId] = useState<string | null>(null);
  // Which side panel is open over the chat, if any. These used to be separate routes,
  // which meant leaving the scene to read the state it is in.
  const [panel, setPanel] = useState<'state' | 'cast' | 'craft' | 'memory' | 'appearance' | 'search' | null>(null);
  // The chat consultant. Not part of the `panel` union: it is a dock that floats over the
  // scene, not a Modal, because the reader has to see the scene they are asking about.
  const [consultOpen, setConsultOpen] = useState(false);
  const [consultSession, setConsultSession] = useState<ChatConsultSession>(emptyChatConsultSession);

  // Drives the jump-to-latest control. A ref is enough for the auto-follow logic, but the
  // button has to render, so the same fact is mirrored into state on the scroll handler.
  const [atBottom, setAtBottom] = useState(true);
  // CSS cannot reach inside motion's inline styles, so the library has to be told about
  // the reader's preference separately.
  const reduced = useReducedMotion();
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // True from `run` entry to its `finally`. A ref rather than `busy`: `busy` drops the
  // instant an abort resolves, but the transcript has not reconciled yet — this closes
  // that window to a second `run`.
  const turnActive = useRef(false);
  // True from the moment Stop is pressed until the stop→refetch settle finishes (overlay
  // cleared by the refetch, or the 1500 ms fallback). Holds the composer button as Stop so
  // clicks racing the settle cannot become a `continue` at a stale tail.
  const [stopping, setStopping] = useState(false);
  // Whether the reader is at the live end of the transcript. Only then does new text
  // pull the view down; someone who scrolled back to reread a paragraph must not be
  // yanked forward by every token.
  const pinnedToBottom = useRef(true);
  // The row to bring back into view once the refetch lands, for the two actions that do not
  // append. Swiping swaps which row is on the path and deleting promotes a version, so the
  // id to hold is the one the server returns, not the one the reader clicked.
  const keepInView = useRef<string | null>(null);

  /**
   * Streamed text, coalesced to one update per frame.
   *
   * The SSE frames arrive faster than the display refreshes, and each one used to set state
   * — which re-rendered this component, rebuilt the whole `path.map`, and re-lexed every
   * visible message's markdown. The cost of a stream therefore scaled with the length of the
   * chat. Buffering into a ref and flushing once per animation frame makes it one render per
   * painted frame regardless of how many frames the provider sent.
   */
  const deltaBuffer = useRef('');
  const flushHandle = useRef<number | null>(null);
  const flushDelta = useCallback(() => {
    if (flushHandle.current !== null) {
      cancelAnimationFrame(flushHandle.current);
      flushHandle.current = null;
    }
    const buffered = deltaBuffer.current;
    deltaBuffer.current = '';
    if (buffered.length === 0) return;
    setPending((current) => (current ? { ...current, text: current.text + buffered } : current));
  }, []);
  const queueDelta = useCallback(
    (text: string) => {
      deltaBuffer.current += text;
      if (flushHandle.current !== null) return;
      flushHandle.current = requestAnimationFrame(() => {
        flushHandle.current = null;
        flushDelta();
      });
    },
    [flushDelta],
  );

  // A frame scheduled at unmount would fire against a dead component.
  useEffect(
    () => () => {
      if (flushHandle.current !== null) cancelAnimationFrame(flushHandle.current);
    },
    [],
  );

  const messages = useMemo(() => data?.messages ?? [], [data]);

  // A repair can outlive the turn by several seconds — auto runs behind `waitUntil`, and
  // the Fix button returns when its own call settles. While any visible row is still
  // queued or repairing, poll the tiny status endpoint; on the first empty answer reload
  // once so the chips and the repaired swipe arrive together.
  //
  // The loop is keyed on the PENDING SET, not on a boolean: a fresh repair can queue in
  // the reload that settles the previous one, and a boolean never flips in that handoff
  // — the old shape stopped polling there and left the new row spinning until a manual
  // reload. A hidden orphaned row did the same by holding the poll open past the cap.
  //
  // The caps: 1.2s while it is quick, 3s after 20s, 10s after 90s, and a final check at
  // five minutes. Past that the row offers "check again" instead of spinning forever;
  // the server fails truly dead claims at ten minutes, so that path always converges on
  // either the finished repair or a Retry.
  const pendingProseIds = messages
    .filter(
      (message) => message.prose?.status === 'queued' || message.prose?.status === 'repairing',
    )
    .map((message) => message.id)
    .join(',');
  const [prosePollNonce, setProsePollNonce] = useState(0);
  const [proseTimedOut, setProseTimedOut] = useState(false);
  useEffect(() => {
    if (pendingProseIds.length === 0) {
      setProseTimedOut(false);
      return;
    }
    // A new pending set is a new wait: the old timeout belongs to rows that settled.
    setProseTimedOut(false);
    let stopped = false;
    let timer: number | undefined;
    const started = Date.now();

    const poll = async () => {
      if (stopped) return;
      const elapsed = Date.now() - started;
      if (elapsed > 300_000) {
        // One last look before handing the row back to the reader: the repair usually
        // landed a while ago and only the reload is missing.
        try {
          const result = await apiJson<{ pending: unknown[] }>(
            `/api/prose/status?chatId=${encodeURIComponent(id)}`,
          );
          if (stopped) return;
          reload();
          if (result.pending.length > 0) setProseTimedOut(true);
        } catch {
          if (!stopped) setProseTimedOut(true);
        }
        return;
      }
      try {
        const result = await apiJson<{ pending: unknown[] }>(
          `/api/prose/status?chatId=${encodeURIComponent(id)}`,
        );
        if (stopped) return;
        if (result.pending.length === 0) {
          reload();
          return;
        }
      } catch {
        // A failed poll is not a failed repair. Keep trying until the cap; the next
        // transcript fetch is the source of truth either way.
      }
      timer = window.setTimeout(
        () => void poll(),
        elapsed > 90_000 ? 10_000 : elapsed > 20_000 ? 3000 : 1200,
      );
    };

    timer = window.setTimeout(() => void poll(), 1200);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [pendingProseIds, prosePollNonce, id, reload]);
  // Turns fetched from before the first window, oldest-first. The server serves the
  // transcript from the END of the visible path, so these are pages the reader explicitly
  // asked for and they are prepended in front of the newest window.
  const [older, setOlder] = useState<MessageRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);

  // A hand edit from the world-state panel, applied to the transcript before the refetch
  // lands. The panel has already persisted it, so the refetch agrees; this is what makes the
  // scene line and the bar move the instant Save is pressed rather than one round trip
  // later. Cleared when the transcript changes, because the stored rows then carry it.
  const [sceneOverride, setSceneOverride] = useState<{ id: string; state: WorldState } | null>(
    null,
  );
  useEffect(() => {
    setSceneOverride(null);
  }, [data]);

  // Seeded from every transcript the server returns, and `older` is dropped with it.
  // Keyed on `data` because that is what changes on a reload: keeping the pages across a
  // refetch would splice turns the server has since re-windowed — after a turn the newest
  // window has moved forward, so the page boundary no longer meets it, and the reader
  // would see a gap where two turns used to be.
  useEffect(() => {
    if (!data) return;
    setOlder([]);
    setHasMore(data.hasMore);
    setCursor(data.oldestId);
  }, [data]);

  // Advice is about one scene, so it must not follow the reader into another chat: an answer
  // about a location in the last chat reads as an answer about this one.
  useEffect(() => {
    setConsultOpen(false);
    setConsultSession(emptyChatConsultSession());
  }, [id]);

  // What the transcript shows. Regenerating an early reply cuts everything after it
  // immediately, rather than waiting for the server to answer: the turns after that
  // position belong to the version being replaced, so they are already gone the moment
  // the reader asks for a new one. The server persists exactly the same outcome, so the
  // reload that follows agrees with what was on screen the whole time.
  //
  // Only `regenerate` cuts. `continue` carries the same target id but writes a new turn
  // AFTER it, so truncating would hide the very paragraph being continued.
  const path = useMemo(() => {
    const all = older.length > 0 ? [...older, ...messages] : messages;
    const targetId = pending?.mode === 'regenerate' ? pending.targetId : null;
    if (!targetId) return all;
    const at = all.findIndex((message) => message.id === targetId);
    return at === -1 ? all : all.slice(0, at + 1);
  }, [messages, older, pending?.mode, pending?.targetId]);

  // Prepending rows above the viewport pushes everything down by their height. The height
  // is not known until they render, so the scroll offset is corrected in a layout effect
  // — after the DOM is updated, before the browser paints — which is what stops the
  // reader being thrown upward when they ask for earlier turns.
  //
  // This is the ONLY correction: `.transcript` turns the browser's own scroll anchoring
  // off in CSS. Both firing together overshoots by exactly one page, because the native
  // one restores the anchored node's position and this one restores the scroll offset.
  const anchorHeight = useRef<number | null>(null);

  useLayoutEffect(() => {
    const height = anchorHeight.current;
    if (height === null) return;
    anchorHeight.current = null;
    const grew = document.documentElement.scrollHeight - height;
    if (grew > 0) window.scrollBy(0, grew);
  }, [older.length]);

  /**
   * Each turn's effective state, inherited forward from the last snapshot.
   *
   * A row only carries a snapshot when something actually changed, so a row without one
   * was in whatever state the most recent snapshot described. Resolving that here rather
   * than on each turn keeps the inheritance in one place and out of the render path.
   */
  const stateAt = useMemo(() => {
    const out = new Map<string, WorldState | null>();
    let current: WorldState | null = null;
    let overriding = false;
    for (const message of path) {
      if (message.state) current = message.state;
      // The override lands on the row the panel wrote to and inherits forward from there,
      // exactly as a stored snapshot on that row would.
      if (sceneOverride && message.id === sceneOverride.id) overriding = true;
      out.set(message.id, overriding && sceneOverride ? sceneOverride.state : current);
    }
    return out;
  }, [path, sceneOverride]);

  /**
   * Brings a message into the transcript and scrolls to it.
   *
   * A search hit can be anywhere in the scene and only the newest window is loaded, so
   * this pages backwards until the target seq is inside the loaded range. Capped at ten
   * pages: an unbounded loop would read a whole conversation to satisfy one tap, and past
   * that the excerpt in the panel is the honest answer.
   *
   * Deliberately does NOT set the scroll anchor. The anchor exists to keep the reader
   * where they were; here they have asked to go somewhere else, and correcting the offset
   * would cancel the jump they asked for.
   */
  const jumpTo = useCallback(
    async (seq: number): Promise<boolean> => {
      let loaded = older.length > 0 ? older : messages;
      if (seq < (loaded[0]?.seq ?? Infinity)) {
        let pageCursor = cursor;
        let pages = 0;
        let collected: MessageRow[] = [];

        while (pageCursor !== null && pages < JUMP_PAGE_CAP) {
          const page = await apiJson<Transcript>(
            `/api/chats/${encodeURIComponent(id)}/messages?cursor=${encodeURIComponent(pageCursor)}&limit=${WINDOW_STEP}`,
          );
          collected = [...page.messages, ...collected];
          pageCursor = page.oldestId;
          pages += 1;
          // Stop as soon as the target is covered, or there is nothing older to fetch.
          if (seq >= (collected[0]?.seq ?? Infinity) || !page.hasMore) break;
        }

        if (collected.length === 0) return false;

        loaded = [...collected, ...loaded];
        setOlder((current) => [...collected, ...current]);
        setCursor(pageCursor);
        setHasMore(pageCursor !== null);

        // The rows are not in the DOM until React commits, so the scroll waits for a
        // frame. `requestAnimationFrame` is the smallest honest delay: after paint,
        // before the reader could see a jump.
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }

      // Still out of range after the cap, so the caller shows the excerpt instead.
      if (seq < (loaded[0]?.seq ?? Infinity)) return false;

      const node = document.querySelector(`[data-seq="${seq}"]`);
      if (!node) return false;
      node.scrollIntoView({ block: 'center' });
      node.classList.add('is-found');
      window.setTimeout(() => node.classList.remove('is-found'), 2200);
      return true;
    },
    [cursor, id, messages, older],
  );

  /**
   * A global-search hit lands on its turn: `/search` links here with `?seq=`.
   *
   * Consumed with `replace` so the URL returns to the plain scene — the param is a
   * delivery mechanism, not state worth keeping — and `jumpTo` does the rest, paging
   * the transcript back until the target is in range exactly as the in-scene panel does.
   */
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const raw = searchParams.get('seq');
    if (!raw || !data) return;
    const seq = Number(raw);
    if (!Number.isFinite(seq)) return;
    setSearchParams({}, { replace: true });
    void jumpTo(seq);
  }, [searchParams, data, jumpTo, setSearchParams]);

  const loadOlder = useCallback(async () => {
    if (loadingOlder || cursor === null) return;
    setLoadingOlder(true);
    // Captured before the fetch resolves and before the rows are in the DOM.
    anchorHeight.current = document.documentElement.scrollHeight;
    try {
      const page = await apiJson<Transcript>(
        `/api/chats/${encodeURIComponent(id)}/messages?cursor=${encodeURIComponent(cursor)}&limit=${WINDOW_STEP}`,
      );
      // Prepending to whatever arrived while the request was in flight, rather than
      // replacing it: a page that resolves late must not drop an earlier page that
      // already landed.
      setOlder((current) => [...page.messages, ...current]);
      setHasMore(page.hasMore);
      setCursor(page.oldestId);
    } catch (cause) {
      // The anchor is abandoned, so the next successful page does not apply a stale
      // height correction.
      anchorHeight.current = null;
      setSendError(messageOf(cause));
    } finally {
      setLoadingOlder(false);
    }
  }, [cursor, id, loadingOlder]);

  // The overlay comes down when the refetched transcript actually CONTAINS what the
  // overlay is showing — matched on content rather than on the message count, because a
  // regenerate replaces a row without changing the count and a send adds two at once.
  const overlayStored = useMemo(() => {
    if (!pending) return false;
    if (pending.sent && !messages.some((m) => m.role === 'user' && m.content === pending.sent)) {
      return false;
    }
    if (pending.text.length === 0) return true;
    return messages.some((m) => m.content === pending.text);
  }, [pending, messages]);

  useEffect(() => {
    if (pending?.settling && overlayStored) {
      setPending(null);
      setStopping(false);
    }
  }, [pending?.settling, overlayStored]);

  // While settling, the stored copy and the overlay can both be true for one frame
  // before the effect above runs — which would render the reply twice. The overlay is
  // the thing that yields.
  const overlay = pending && !(pending.settling && overlayStored) ? pending : null;

  /**
   * The message the overlay REPLACES, or null when it appends.
   *
   * Only `regenerate` replaces: it re-rolls one reply, so the new text belongs in that
   * slot rather than after it — leaving the old version on screen would read as a second
   * reply arriving at the end of the scene.
   *
   * `continue` carries the same `targetId` but means the opposite: it writes a NEW turn
   * that FOLLOWS the last reply. Treating its target as a slot to replace blanked the
   * paragraph the reader was continuing — the text vanished the moment they asked for
   * more of it, and only came back when the stream finished and the refetch landed.
   */
  const replaceTarget = overlay?.mode === 'regenerate' ? overlay.targetId : null;

  // The scene strip in the bar is derived from the transcript — the state in force at the
  // bottom of the visible path — rather than fetched separately. It must agree with the
  // scene line under the newest reply and with what the panel edits, and the transcript is
  // the one place all three already read. A separate fetch was a second source of truth
  // that a swipe or a hand edit moved out of step with the first.

  // Who is in the scene. Reloaded with the transcript, because a reply can introduce a
  // speaker and the new name has to render on the turn that introduced them.
  const cast = useAsync(
    () => apiJson<{ cast: CastVoice[] }>(`/api/chats/${encodeURIComponent(id)}/cast`),
    [id],
  );
  // Only a cast with more than one member changes how a turn renders, so a
  // single-character scene passes nothing and takes the original path.
  const voices = (cast.data?.cast?.length ?? 0) > 1 ? cast.data!.cast : undefined;
  const castReload = useRef(cast.reload);
  castReload.current = cast.reload;

  const characterName = data?.character?.shownName ?? data?.chat.title ?? 'Character';
  const userName = data?.persona?.name ?? 'You';
  // `{{user}}` in prose resolves to the persona's name. The fallback is `User` rather than
  // the transcript's `You` label because the placeholder appears in possessives —
  // "{{user}}'s face" — where a pronoun reads as a typo. `User` is also the default
  // persona name every other client uses, so a card written elsewhere behaves the same.
  const macroContext = useMemo(
    () => ({ char: characterName, user: data?.persona?.name ?? 'User' }),
    [characterName, data?.persona?.name],
  );

  // Follow the stream. `pending.text` is a dependency rather than `pending` because the
  // object identity changes on every delta and the layout has already been committed by
  // the time this runs, so the caret stays in view as the reply grows.
  //
  // Keyed on `messages.length` — the newest window — and NOT on `path.length`. Loading
  // earlier turns grows the path from the FRONT, and following that would drag a reader
  // who was reading near the bottom all the way down every time they asked for more of
  // the scene. Appending a turn is the only thing that grows the end.
  //
  // A redo streams into the slot it replaces, which is the last row of the truncated
  // path, so following it lands on the new text.
  //
  // Scrolled by measuring the document rather than `scrollIntoView` on the sentinel: the
  // transcript's bottom padding sits below the sentinel, and `block: 'end'` aligns the
  // sentinel to the viewport bottom, leaving that padding — and the last line's
  // descenders — below the fold. Setting `scrollTop` to the full height lands on the real
  // bottom.
  useEffect(() => {
    if (!pinnedToBottom.current) return;
    scrollToBottom();
  }, [messages.length, pending?.text]);

  // A turn ends and the composer is where the reader looks next, so the view is brought
  // to the end even if they had scrolled away while reading back through the scene. The
  // stream above is deliberately conditional; this is the one that must not be, or
  // sending from a scrolled-up position leaves the new reply off screen.
  //
  // Keyed on `busy` rather than on the turn's own completion because `busy` is the single
  // state that brackets the whole operation — request, stream, and the settle that
  // follows it.
  useEffect(() => {
    if (busy) return;
    scrollToBottom();
  }, [busy]);

  // Content that changes size after the scroll — reflowed markdown, the settle swap that
  // replaces the streaming overlay with the stored row — would otherwise land below the
  // fold. Re-pinning while the reader is at the bottom is the same follow rule the stream
  // uses; someone who scrolled back has `pinnedToBottom` false and is left alone.
  //
  // Keyed on `data`, not on nothing: the first render has no transcript to observe — the
  // screen is still the loading placeholder — so an effect that runs once at mount would
  // find no node and never attach. Every reload re-attaches to the same element, which is
  // a disconnect and an observe, not a leak.
  useEffect(() => {
    const node = document.querySelector('.transcript');
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (pinnedToBottom.current) scrollToBottom();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [data]);

  // `block: 'nearest'` rather than `'center'`: the row is usually already on screen, and the
  // reader asked for a different version of it, not for a jump. The ref is cleared either
  // way, so a later reload never applies a stale scroll.
  //
  // Bringing the row into view also stops the follow: the reader's attention is on that
  // row, not on the end of the scene, and the `ResizeObserver` above runs before the
  // scroll handler can notice the new offset — without this it would immediately re-pin to
  // the bottom and undo the scroll it just made. A row that is already fully visible
  // changes nothing, which is the common case for a swipe near the bottom.
  useEffect(() => {
    const id = keepInView.current;
    if (!id || !data) return;
    keepInView.current = null;
    const node = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
    if (!node) return;

    const rect = node.getBoundingClientRect();
    const visible = rect.top >= 0 && rect.bottom <= window.innerHeight;
    if (visible) return;

    node.scrollIntoView({ block: 'nearest' });
    pinnedToBottom.current = false;
    setAtBottom(false);
  }, [data]);

  useEffect(() => {
    function onScroll() {
      const distance =
        document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
      pinnedToBottom.current = distance < 140;
      setAtBottom(distance < 140);
    }
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Two shortcuts, and only two. A chat screen is a text field with a transcript above it,
  // so most keys belong to whatever has focus — the composer, an open editor, a sheet.
  // Anything that fires while the reader is typing is a bug waiting to be reported.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      // The consultant's dock owns Escape itself — no `Modal` is involved, so nothing else
      // will close it. Dismissed before the early return below.
      if (event.key === 'Escape' && consultOpen) {
        setConsultOpen(false);
        return;
      }
      // Escape is left to whatever is open: a sheet, an editor, the lightbox.
      if (event.key === 'Escape') return;

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPanel('search');
        return;
      }

      // `/` opens search, the convention every long document reader already has in their
      // fingers. Only outside a field, or typing a slash would open a panel instead.
      if (event.key === '/' && !typing && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        setPanel('search');
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // `consultOpen` is read above, so the listener is rebuilt when it flips. Rebuilding on a
    // boolean toggle is cheaper than a ref that only exists to keep this list empty.
  }, [consultOpen]);

  const run = useCallback(
    async (mode: TurnMode, content: string, targetId: string | null, sent?: string) => {
      // One turn at a time. `busy` also flips false the instant an abort resolves, while
      // the stop→refetch gap is still reconciling — a second click in that window would
      // otherwise start a new turn whose `targetId` (and whose idea of the tail) predates
      // the refetch. The ref guard is immune to that stale frame.
      if (turnActive.current) return;
      turnActive.current = true;
      // One-shot: captured for THIS request and cleared from the chips immediately, so
      // the next turn starts unsteered whether this one succeeds or fails.
      const thisSteer = steer;
      setSteer(null);
      setStopping(false);
      setBusy(true);
      setSendError(null);
      // A fresh turn supersedes the last reply's marker: it belongs to that reply, and the
      // reader has moved on from it.
      setTruncatedId(null);
      // The reader just acted, so follow the result even if they had scrolled away.
      pinnedToBottom.current = true;
      // `sent` rides on the same state the stream writes into, so the reader's own line
      // is on screen from the first frame instead of after the model finishes.
      setPending({ mode, text: '', targetId, sent });

      const controller = new AbortController();
      abortRef.current = controller;
      // Whether the turn produced nothing to wait for. The settle overlay exists to hold
      // the streamed text on screen until the stored copy arrives; a turn that failed or
      // was stopped has no stored copy coming, so it must not hold one.
      let failed = false;

      try {
        await streamChat(
          id,
          content,
          (frame) => {
            if (frame.type === 'delta') {
              queueDelta(frame.text);
            } else if (frame.type === 'error') {
              failed = true;
              setSendError(frame.message);
            } else if (frame.type === 'phase') {
              // Pre-first-token status: the thinking row shows it until the first delta
              // replaces the dots with text. A stale frame after the overlay is gone is
              // dropped by the `current` guard rather than resurrecting a pending turn.
              setPending((current) => (current ? { ...current, phase: frame.phase } : current));
            } else if (frame.type === 'done') {
              // The buffered text is flushed synchronously before anything else: `done`
              // clears `busy` and the refetch follows, and a frame still queued would land
              // after the overlay was already settled.
              flushDelta();
              if (frame.truncated) setTruncatedId(frame.messageId);
              // The composer unlocks HERE, not when the stream closes. The server holds the
              // stream open a moment longer to write this turn's scene snapshot before
              // `done` would otherwise have let the refetch outrun it (see `runTurn`), and
              // the reply itself is complete the moment this frame arrives. Waiting for the
              // close instead left the reader watching a locked composer for the length of
              // a state call they cannot see.
              setBusy(false);
            }
          },
          { mode, signal: controller.signal, targetId, steer: thisSteer ?? undefined },
        );
      } catch (cause) {
        // An abort is the user pressing stop, not a failure.
        if (!controller.signal.aborted) {
          failed = true;
          setSendError(messageOf(cause));
        }
      } finally {
        abortRef.current = null;
        // Any delta that arrived without a `done` — an abort mid-frame, a transport error —
        // is still the reader's text and must not be dropped.
        flushDelta();
        // Released before the settle timeout: a turn is over the moment its outcome is
        // decided. The guard exists only to stop overlapping starts, not to gate the
        // refetch, which `reload()` runs regardless.
        turnActive.current = false;
        setBusy(false);

        // Three outcomes, and the reader's own line survives all of them: the server wrote
        // it before streaming began, so the refetch below always brings it back. What
        // differs is only what happens to the reply.
        if (controller.signal.aborted) {
          // Stop keeps the partial: the server now persists whatever had arrived, so the
          // streamed text stays on screen as the overlay until the refetch brings back the
          // stored copy of the same words. Blank-then-reappear was the old behaviour and it
          // cost the reader the reply they had already watched arrive. `settling` holds the
          // overlay across that gap exactly as it does on success; the reader's own `sent`
          // line was always safe — the server commits it before the provider is called.
          setPending((current) => (current ? { ...current, settling: true } : null));
          reload();
          window.setTimeout(() => {
            setStopping(false);
            setPending((current) => (current?.settling ? null : current));
          }, 1500);
        } else if (failed) {
          // A failure that produced no reply. The reader's row was still committed up
          // front, so refetch rather than blank the overlay — the same rule as Stop. No
          // cast reload: a failed turn introduced no speaker.
          setPending((current) => (current ? { ...current, settling: true } : null));
          reload();
          window.setTimeout(() => {
            setStopping(false);
            setPending((current) => (current?.settling ? null : current));
          }, 1500);
        } else {
          // Held, not cleared: the refetch below replaces the transcript with the stored
          // version, and clearing first would flash the pre-turn text back on screen.
          setPending((current) => (current ? { ...current, settling: true } : null));
          // One refetch brings back both the prose and the state engine's snapshot onto the
          // new reply, so the scene strip and the newest scene line move together. A
          // separate state fetch used to lag behind here, which is how the panel and the
          // inline line came to disagree ("22:02 inline, 22:23 in the panel").
          reload();
          // The reply may have introduced a speaker, so the cast is stale too.
          castReload.current();
          // A refetch that returns the same transcript never trips the settle check, so the
          // overlay would stay up forever. The timeout is the guarantee that it comes down.
          window.setTimeout(() => {
            setStopping(false);
            setPending((current) => (current?.settling ? null : current));
          }, 1500);
        }
      }
    },
    [id, reload, queueDelta, flushDelta, steer],
  );

  function send() {
    // A roll is the reader's own line: `/roll 4d6+2` becomes the formatted result as the
    // message that goes to the model — dice are something that HAPPENS in the scene, and
    // the transcript is where it should land. Anything that is not a well-formed roll
    // expression is sent exactly as written.
    const roll = draft
      .trim()
      .match(/^\/roll\s+(\d{1,2})d(\d{1,3})(?:\s*([+-])\s*(\d{1,2}))?$/i);
    let content = draft.trim();
    if (roll) {
      const count = Number(roll[1]);
      const sides = Number(roll[2]);
      const modifier = roll[3] ? Number(`${roll[3]}${roll[4]}`) : 0;
      const faces = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides));
      const total = faces.reduce((sum, face) => sum + face, 0) + modifier;
      const modText = roll[3] ? ` ${roll[3]}${roll[4]}` : '';
      content = `🎲 ${count}d${sides}${modText} = ${total} (${faces.join(', ')})`;
    }

    // An empty send continues the last reply. That is the gesture the reader already
    // makes when they want more of the same voice — the button that used to do it was a
    // second, differently-named way to ask for the same thing, and it behaved
    // confusingly (it appended to the previous message's own group, so the result looked
    // like nothing had happened).
    //
    // Now it writes a NEW assistant turn, so two replies in a row is exactly what you
    // get, which is what "continue" means to a reader.
    //
    // The gate is the END OF THE VISIBLE PATH, not the last assistant row. Those differ
    // exactly when a turn was stopped before its reply arrived: the tail is then the
    // reader's own message, and the old check returned without acting — the button
    // rendered but did nothing. The server treats that case as "answer this message", so
    // the reader can always recover a stopped turn.
    if (!content) {
      if (busy || !tailMessage || (tailMessage.role !== 'assistant' && tailMessage.role !== 'user')) {
        return;
      }
      void run('continue', '', tailMessage.id);
      return;
    }

    if (busy) return;
    // Clearing the draft shrinks the box: the layout effect above re-measures on every
    // change, including this one.
    setDraft('');
    void run('send', content, null, content);
  }

  // The composer must be ready for the next line the moment a turn ends: the reader types,
  // presses Send, and types again. `readOnly` above keeps focus through the stream, but a
  // turn can also start from the Send button or from Impersonate, which never had focus in
  // the first place — so the settle is the point at which focus is guaranteed back.
  //
  // A ref, not state: it only has to survive between renders, and state here would re-render
  // the whole transcript on every turn boundary.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy && refocusesAfterSend()) inputRef.current?.focus();
    wasBusy.current = busy;
  }, [busy]);
  // One polite sentence per turn for screen readers. The transcript region mutates
  // every frame while streaming, which would narrate the reply token by token;
  // `aria-busy` on the region holds that off and this announces the landing.
  const [announcement, setAnnouncement] = useState('');
  const announcedBusy = useRef(false);
  useEffect(() => {
    if (busy) {
      announcedBusy.current = true;
      return;
    }
    if (announcedBusy.current) {
      announcedBusy.current = false;
      setAnnouncement(sendError ? `Turn failed: ${sendError}` : 'Reply complete.');
    }
  }, [busy, sendError]);

  /**
   * Puts the consultant's suggestion in the composer, ready to be edited.
   *
   * Never sends: the suggestion is a starting point, and a message the reader has not read
   * yet must not leave the box on their behalf.
   */
  function useAdvice(text: string) {
    setDraft(text);
    inputRef.current?.focus();
  }

  /**
   * Grows the composer to fit its text, capped so a long paste cannot take the screen.
   *
   * A layout effect rather than work in `onChange`, because the draft also arrives from
   * outside — the consultant's Use button — and React has not yet written that value into
   * the DOM when the click handler runs. Measuring there sized the box from the text it was
   * replacing, which left a 2,300-character suggestion showing one clipped line.
   */
  useLayoutEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, window.innerHeight * 0.42)}px`;
  }, [draft]);

  // The composer's real height, published for the things that float above it: the
  // jump-to-latest pill. Measured rather than guessed: the composer wraps to two lines on a
  // narrow phone with a long placeholder, and a constant then buries the pill.
  useEffect(() => {
    const composer = document.querySelector('.composer');
    if (!composer) return;
    const measure = () => {
      const height = composer.getBoundingClientRect().height;
      document.documentElement.style.setProperty('--composer-height', `${Math.round(height)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(composer);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty('--composer-height');
    };
    // `loading`, not `[]`: the first render early-returns before the composer exists
    // (the `loading && !data` return below), so a mount-only effect measures nothing.
  }, [loading]);

  /**
   * The keyboard's covered strip, published as `--kb-inset` on the root.
   *
   * iOS never resizes the layout viewport for the keyboard — the viewport meta
   * attribute only convinces Android — so a bottom-pinned composer otherwise sits
   * behind it. The distance from the layout bottom to the visible bottom is exactly
   * what the composer has to lift by; on Android the layout shrinks instead and the
   * inset computes to zero, so the CSS lift is a no-op there rather than a double
   * compensation.
   */
  useEffect(() => {
    const viewport = window.visualViewport;
    const root = document.documentElement;
    if (!viewport) return;
    const update = () => {
      const inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      const open = inset > 120;
      root.classList.toggle('kb-open', open);
      if (open) root.style.setProperty('--kb-inset', `${Math.round(inset)}px`);
      else root.style.removeProperty('--kb-inset');
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      root.classList.remove('kb-open');
      root.style.removeProperty('--kb-inset');
    };
  }, []);

  const swipe = useCallback(
    async (messageId: string, direction: 'prev' | 'next') => {
      try {
        const result = await apiJson<{ id?: string }>('/api/message/swipe', {
          method: 'POST',
          body: JSON.stringify({ chatId: id, id: messageId, direction }),
        });
        // The version that is now on the path, which is not the row the reader clicked:
        // holding the clicked id would scroll to a row that just left the scene.
        keepInView.current = result?.id ?? messageId;
        reload();
      } catch (cause) {
        setSendError(messageOf(cause));
      }
    },
    [id, reload],
  );

  const saveEdit = useCallback(
    async (messageId: string, content: string) => {
      setEditingId(null);
      try {
        await apiJson('/api/message/edit', {
          method: 'POST',
          body: JSON.stringify({ chatId: id, id: messageId, content }),
        });
        reload();
      } catch (cause) {
        // The composer row is contextual to the turn being edited, so it stays; the toast is
        // added because the row is easy to miss when the edit form has already closed.
        setSendError(messageOf(cause));
        toast.failure(messageOf(cause));
      }
    },
    [id, reload, toast],
  );

  /**
   * The Fix prose button.
   *
   * The server adds the corrected version as the ACTIVE one, so the original stays one
   * swipe away and the text on screen becomes the fix the reader asked for. `keepInView`
   * holds the row because the active row's id changes with the version.
   */
  const fixProse = useCallback(
    async (messageId: string) => {
      setFixingId(messageId);
      try {
        const result = await apiJson<{
          violations: Array<{ detail: string }>;
          id?: string;
          already?: boolean;
          status?: ProseStatus;
          discarded?: boolean;
          noFixable?: boolean;
        }>('/api/prose/fix', {
          method: 'POST',
          body: JSON.stringify({ chatId: id, messageId }),
        });
        // The reply changed under the repair, so there is no version to show. Not a
        // failure of the reader's text; say what happened and re-read the truth.
        if (result.discarded) {
          toast.failure('The reply changed while it was being fixed.', { persist: false });
          reload();
          return;
        }
        // Someone else — auto, or a second click — holds the claim. There is nothing to
        // add; the row's own chip and the status poll show that repair landing.
        if (result.already) {
          if (result.status === 'done') toast.success('Already fixed — swipe to compare.');
          reload();
          return;
        }
        // Real findings, nothing a rewrite may touch — dialogue balance, which the
        // preserve-every-line contract forbids cutting. The row keeps its issues badge;
        // the reader regenerates or trims the quoted lines by hand.
        if (result.noFixable) {
          toast.failure('Flagged only — dialogue balance has no automatic fix.', {
            persist: false,
          });
          reload();
          return;
        }
        if (result.id) {
          const count = result.violations.length;
          toast.success(
            count === 0
              ? 'Rewritten version added.'
              : `Fixed version added (${count} issue${count === 1 ? '' : 's'}).`,
          );
          keepInView.current = result.id;
        } else {
          // No version was written. The guard is off, or the server had nothing to do —
          // either way, do not claim a rewrite that did not happen.
          toast.success('No prose issues found.');
        }
        reload();
      } catch (cause) {
        // Transient: the server records a failed repair before it answers, so the row
        // shows the reason and a Retry under the reply — the toast is the duplicate.
        toast.failure(messageOf(cause), { persist: false });
        reload();
      } finally {
        setFixingId(null);
      }
    },
    [id, reload, toast],
  );

  /**
   * "Check again" under a stalled repair.
   *
   * The poll loop gave up at its cap but the row is still pending — usually a slow
   * provider, rarely a dead worker (the server fails those at ten minutes). Bumping the
   * nonce restarts the loop even though the pending set did not change, and the reload
   * fetches whatever settled while nobody was watching.
   */
  const onCheckProse = useCallback(() => {
    setProsePollNonce((nonce) => nonce + 1);
    reload();
  }, [reload]);

  /**
   * Removes one version of a turn.
   *
   * `holdId` is where to leave the view when the server names no successor — the position
   * emptied, so the turn is gone and the row above it is the one the reader is looking at.
   * The server's own `id` wins when it has one: deleting the active version promotes a
   * survivor, and that is the row now on the path.
   */
  const remove = useCallback(
    async (messageId: string, holdId: string | null) => {
      try {
        const result = await apiJson<{ id?: string }>('/api/message/delete', {
          method: 'POST',
          body: JSON.stringify({ chatId: id, id: messageId }),
        });
        keepInView.current = result?.id ?? holdId;
        reload();
      } catch (cause) {
        setSendError(messageOf(cause));
      }
    },
    [id, reload],
  );

  // Stable identities for the transcript's rows. `Turn` is memoized, and a fresh arrow on
  // every render would defeat it for every turn in the scene — which is exactly the cost
  // this phase exists to remove.
  const onEditStart = useCallback((messageId: string) => setEditingId(messageId), []);
  const onEditCancel = useCallback(() => setEditingId(null), []);
  const onEditSave = useCallback(
    (messageId: string, content: string) => void saveEdit(messageId, content),
    [saveEdit],
  );
  const onContinue = useCallback(
    (messageId: string) => void run('continue', '', messageId),
    [run],
  );
  const onRegenerate = useCallback(
    (messageId: string) => void run('regenerate', '', messageId),
    [run],
  );
  const onDeleteTurn = useCallback(
    (target: { id: string; after: number; isUser: boolean; hasVersions: boolean }) =>
      setConfirmDelete(target),
    [],
  );

  /**
   * Downloads the export.
   *
   * A plain `<a href>` cannot work: the endpoint is behind the same bearer auth as
   * everything else, and a browser navigation carries no `Authorization` header — so the
   * Worker would correctly answer 401 and the reader would get a page of JSON error text.
   * The bytes are fetched with the token and handed to a blob URL instead, the same way
   * `Avatar` fetches an authenticated image.
   */
  async function download(format: 'md' | 'json') {
    setSendError(null);
    try {
      const res = await apiFetch(`/api/chats/${encodeURIComponent(id)}/export?format=${format}`);
      if (!res.ok) throw new Error(`Export failed (${res.status}).`);

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const name =
        res.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ??
        `scene.${format}`;

      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Revoked on the next tick: revoking synchronously can beat the download in some
      // browsers, and the URL is dead either way once the navigation has started.
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (cause) {
      setSendError(messageOf(cause));
    }
  }

  function stop() {
    // Only the abort, so `run`'s `finally` owns every state transition. Clearing `pending`
    // here is what removed the reader's line before the server's own copy — written before
    // streaming began — had been refetched.
    //
    // `stopping` holds the composer through the settle: the abort resolves in milliseconds,
    // but the transcript is stale until the refetch lands, and a click in that gap used to
    // land on a freshly-mounted Continue button and fire a `continue` at the old tail.
    setStopping(true);
    abortRef.current?.abort();
  }

  // Only the FIRST load gets a placeholder. `reload()` also sets `loading`, and swapping
  // the transcript for "Loading…" after every turn is what made sending feel like the
  // page was reloading and jumping to the top.
  if (loading && !data) {
    return (
      <>
        <AppBar lead={<BackLink to="/" label="All chats" />} title={<span className="bar-title">…</span>} />
        <div className="sheet">
          <p className="sheet-sub">Loading…</p>
        </div>
      </>
    );
  }

  if (error || !data) {
    return (
      <>
        <AppBar lead={<BackLink to="/" label="All chats" />} title={<span className="bar-title">Chat</span>} />
        <div className="sheet">
          <div className="note danger">{error ?? 'Chat not found.'}</div>
        </div>
      </>
    );
  }

  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');

  // What an empty send continues: the end of the visible path, which is the row the next
  // turn would answer. NOT the newest assistant row in the window — after a regenerate or
  // an edit that row can belong to a branch the reader is not looking at, and continuing it
  // would append a paragraph to a version that is off screen.
  const tailMessage = path[path.length - 1];

  // The scene as of the bottom of the visible path — the same value the newest scene line
  // renders and the same document the next turn reads. Undefined on an empty chat.
  const sceneNow = tailMessage ? (stateAt.get(tailMessage.id) ?? undefined) : undefined;

  // A hand edit is persisted by the panel before this runs; the override makes the bar and
  // the newest scene line move immediately, and the refetch below replaces it with the same
  // stored value.
  function onStateSaved(next: WorldState): void {
    const anchor = [...path].reverse().find((message) => message.role === 'assistant') ?? tailMessage;
    if (anchor) setSceneOverride({ id: anchor.id, state: next });
    reload();
  }


  return (
    <>
      <AppBar
        title={<span className="bar-title">{characterName}</span>}
        trailing={
          <button
            type="button"
            className="icon-btn"
            onClick={() => setPanel('memory')}
            title="Memory"
            aria-label="Memory"
          >
            <MemoryGlyph />
          </button>
        }
        scoped={
          <>
            <MenuLabel>This chat</MenuLabel>
            <PersonaMenu chatId={id} current={data.persona?.id ?? null} onChanged={reload} />
            <MenuSep />
            <PresetMenu chatId={id} onChanged={reload} />
            <MenuSep />
            <MenuAction label="World state" onClick={() => setPanel('state')} />
            <MenuAction label="Cast" onClick={() => setPanel('cast')} />
            <MenuAction label="Ask about this scene" onClick={() => setConsultOpen(true)} />
            <MenuAction label="How it's written" onClick={() => setPanel('craft')} />
            <MenuAction label="Memory" onClick={() => setPanel('memory')} />
            <MenuAction label="Appearance" onClick={() => setPanel('appearance')} />
            <MenuSep />
            <MenuAction label="Find in this scene" onClick={() => setPanel('search')} />
            <MenuAction label="Export as Markdown" onClick={() => void download('md')} />
            <MenuAction label="Export as JSON" onClick={() => void download('json')} />
            {lastAssistant?.cached_tokens != null && lastAssistant.prompt_tokens != null && (
              <>
                <MenuSep />
                {/* Moved off the transcript: a percentage pinned under every reply reads
                    as a billing screen. It still matters, so it lives one tap away — and as
                    a label, not a button, because there is nothing to press. */}
                <MenuLabel>
                  Last turn{' '}
                  {Math.round(
                    (lastAssistant.cached_tokens / Math.max(1, lastAssistant.prompt_tokens)) * 100,
                  )}
                  % cached
                  {lastAssistant.cost_usd != null && ` · $${lastAssistant.cost_usd.toFixed(4)}`}
                </MenuLabel>
              </>
            )}
          </>
        }
      />

      {/* The scene, always visible. This is the one fact about a roleplay scene you want
          while reading rather than by opening something — it is what tells you the
          narrator has drifted. Replaces the chip that only said "Set the scene". */}
      {!hideScene && <SceneBar state={sceneNow} onOpen={() => setPanel('state')} />}

      {/* `role="log"` so a screen reader knows this is the transcript; `aria-busy`
          while a turn streams so it does not narrate every frame, and one polite
          sentence when the turn lands instead. */}
      <main
        className="transcript"
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-label="Transcript"
        aria-busy={busy || pending !== null}
      >
        <p role="status" className="sr-only">{announcement}</p>
        {hasMore && (
          <div className="transcript-earlier">
            <button
              type="button"
              className="btn quiet"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {loadingOlder ? 'Loading…' : `Show ${WINDOW_STEP} earlier turns`}
            </button>
          </div>
        )}
        {path.map((message, index) => (
          <TurnRow
            key={message.id}
            message={message as TurnView}
            name={message.role === 'user' ? userName : characterName}
            avatar={
              message.role === 'user' ? data.persona?.avatar : data.character?.avatar
            }
            cast={message.role === 'user' ? undefined : voices}
            macros={macroContext}
            sceneState={hideScene ? null : stateAt.get(message.id)}
            // The cap belongs to the scene's opening, which is the first row of the whole
            // path. Index 0 is the whole path's first row only once nothing older is left
            // to fetch — while `hasMore` is true, index 0 is just the top of the window.
            isOpening={!hasMore && index === 0}
            isUser={message.role === 'user'}
            isTarget={replaceTarget === message.id}
            overlayText={replaceTarget === message.id && overlay ? overlay.text : null}
            phase={replaceTarget === message.id ? overlay?.phase : undefined}
            truncated={truncatedId === message.id}
            editing={editingId === message.id}
            busy={busy}
            onContinue={onContinue}
            onRegenerate={onRegenerate}
            onFixProse={data.chat.proseGuard === 'off' ? undefined : fixProse}
            fixing={fixingId === message.id}
            proseTimedOut={proseTimedOut}
            onCheckProse={onCheckProse}
            hideProseFlags={hideProseFlags}
            onEditStart={onEditStart}
            onEditCancel={onEditCancel}
            onEditSave={onEditSave}
            onSwipe={swipe}
            onDeleteTurn={onDeleteTurn}
            after={path.length - 1 - index}
          />
        ))}

        {/* The reader's own line, before the server has answered. */}
        {overlay?.sent && (
          <Turn
            message={{ id: 'pending-user', role: 'user', content: overlay.sent }}
            name={userName}
            avatar={null}
            macros={macroContext}
          />
        )}

        {/* A new turn streams at the end, because that is where it belongs. A redo
            streams in the slot above, so this covers the modes that append — including
            `continue`, which carries a target id but writes a NEW turn after it. */}
        {overlay && !replaceTarget && overlay.mode !== 'impersonate' && overlay.text.length === 0 && (
          <Turn
            message={{ id: 'pending-thinking', role: 'assistant', content: '' }}
            name={characterName}
            avatar={data.character?.avatar}
            macros={macroContext}
            thinking
            phase={overlay.phase}
          />
        )}
        {overlay && !replaceTarget && overlay.text.length > 0 && (
          <Turn
            message={{
              id: 'pending',
              role: overlay.mode === 'impersonate' ? 'user' : 'assistant',
              content: overlay.text,
            }}
            name={overlay.mode === 'impersonate' ? userName : characterName}
            avatar={overlay.mode === 'impersonate' ? data.persona?.avatar : data.character?.avatar}
            macros={macroContext}
            streaming
          />
        )}

        {/* Only when there is somewhere to go. A permanently visible control would sit on
            top of the last line of prose, which is the one line the reader is reading. */}
        <AnimatePresence>
          {!atBottom && (
            <motion.button
              type="button"
              className="jump-latest"
              onClick={() => {
                pinnedToBottom.current = true;
                setAtBottom(true);
                scrollToBottom();
              }}
              aria-label="Jump to the latest turn"
              // The pill is centred by a transform, which motion owns — so the centring
              // moves into `x` here and out of the CSS rule. Dropping it drifts the pill
              // to the left edge.
              initial={{ opacity: 0, y: 6, x: '-50%' }}
              animate={{ opacity: 1, y: 0, x: '-50%' }}
              exit={{ opacity: 0, y: 6, x: '-50%' }}
              transition={{ duration: reduced ? 0 : 0.16, ease: [0.22, 0.68, 0.36, 1] }}
            >
              Latest
            </motion.button>
          )}
        </AnimatePresence>

      </main>

      {panel && (
        <Modal
          title={
            panel === 'state'
              ? 'World state'
              : panel === 'cast'
                ? 'Cast'
                : panel === 'craft'
                  ? "How it's written"
                  : panel === 'memory'
                    ? 'Memory'
                    : panel === 'search'
                      ? 'Find in this scene'
                      : 'Appearance'
          }
          subtitle={
            panel === 'state'
              ? 'What the narrator believes right now. Written automatically after each completed turn.'
              : panel === 'cast'
                ? 'Everyone who has spoken in this scene, and what they are called.'
                : panel === 'craft'
                  ? 'Content policy, prose register, and how the NPCs behave. Per chat, so one scene can be a thriller and another a romance.'
                  : panel === 'memory'
                    ? 'What this chat carries forward. Written automatically as the scene runs.'
                    : panel === 'search'
                      ? 'Every turn in this scene, ranked by how well it matches.'
                      : 'Type, colour and layout. Applies as you change it, on every device.'
          }
          onClose={() => setPanel(null)}
        >
          {panel === 'state' && <StatePanel embedded onSaved={onStateSaved} />}
          {panel === 'cast' && <CastPanel chatId={id} onChanged={castReload.current} />}
          {panel === 'craft' && <CraftPanel chatId={id} />}
          {panel === 'memory' && <MemoryPanel embedded />}
          {panel === 'search' && (
            <SearchPanel
              chatId={id}
              onJump={async (seq) => {
                // The panel closes on a successful jump so the reader lands on the turn
                // rather than on it behind a dialog.
                const reached = await jumpTo(seq);
                if (reached) setPanel(null);
                return reached;
              }}
            />
          )}
          {panel === 'appearance' && <AppearancePanel onClose={() => setPanel(null)} />}
        </Modal>
      )}

      {confirmDelete && (
        <ConfirmPrompt
          title={confirmDelete.isUser ? 'Delete your message' : 'Delete this reply'}
          message={deleteWarning(confirmDelete.after, confirmDelete.hasVersions)}
          confirmLabel="Delete"
          danger
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => {
            const target = confirmDelete;
            setConfirmDelete(null);
            void remove(target.id, null);
          }}
        />
      )}

      {sendError && (
        <div className="composer" style={{ borderTop: 0, paddingBottom: 0 }}>
          <div className="composer-inner">
            <div className="note danger" style={{ flex: 1 }}>
              {sendError}
            </div>
          </div>
        </div>
      )}

      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        {/* One tap, one turn: the chip lights while armed, and `run` captures and clears
            it the moment the request starts. Inside the form so the measured composer
            height (consult dock, jump pill) carries the row with it. */}
        <div
          ref={steerRef}
          onScroll={measureSteerFades}
          onPointerDown={onSteerPointerDown}
          onPointerMove={onSteerPointerMove}
          onPointerUp={onSteerPointerEnd}
          onPointerCancel={onSteerPointerEnd}
          onClickCapture={onSteerClickCapture}
          className="steer-row"
          role="group"
          aria-label="Steer the next reply"
        >
          {steers.map((chip) => (
            <button
              key={chip.label}
              type="button"
              className="steer-chip"
              aria-pressed={steer === chip.text}
              onClick={() => setSteer((current) => (current === chip.text ? null : chip.text))}
            >
              {chip.label}
            </button>
          ))}
        </div>
        <div className="composer-inner">
          {/* Impersonate sits to the LEFT of the field, where it reads as a modifier of
              what you are about to write rather than a peer of Send.
              The continue button that used to sit beside it is gone: an empty send does
              the same thing and says so in the placeholder, so the gesture the reader
              already makes is the one that works. */}
          <div className="composer-actions">
            <button
              type="button"
              className="icon-btn"
              disabled={busy}
              title="Write my next line for me"
              aria-label="Impersonate"
              onClick={() => void run('impersonate', '', null)}
            >
              <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="8" r="3.2" />
                <path d="M5.5 20a6.5 6.5 0 0 1 13 0" />
              </svg>
            </button>
          </div>

          <textarea
            ref={inputRef}
            className="composer-input"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // Enter sends on a keyboard; on a phone it makes a newline and the Send button
              // sends, because a soft keyboard has no Shift. See `handleComposerEnter`.
              handleComposerEnter(event, send);
            }}
            rows={1}
            placeholder={
              busy
                ? 'Streaming…'
                : draft.length === 0 && lastAssistant
                  ? 'Send empty to continue'
                  : `Write as ${userName}`
            }
            readOnly={busy}
            aria-label="Message"
            enterKeyHint={enterMakesNewline() ? 'enter' : 'send'}
          />

          {/*
              One button, two jobs: Stop while a turn streams, Send/Continue when idle.
              It must stay the SAME element: mounting a `type="submit"` button the instant
              `busy` drops put a submit button under a cursor that was pressing Stop — a
              second click of a fast double-click submitted the empty composer, which fired
              a `continue` at a transcript tail that had not reconciled yet.

              "Stopping" extends past `busy`: the abort resolves immediately, but the
              transcript stays unsettled until the refetch lands and the overlay comes
              down. A click in that window is still a Stop click — the reader has not yet
              seen their line settle — so the label holds and the click is absorbed.
          */}
          <button
            type="button"
            className={busy || stopping ? 'btn' : 'btn primary'}
            onClick={() => {
              if (busy || stopping) {
                // Absorb extra clicks: aborting again is harmless, but falling through
                // to `send` here re-fires the stale-tail `continue`.
                stop();
                return;
              }
              send();
            }}
          >
            {busy || stopping
              ? 'Stop'
              : draft.trim().length === 0 && lastAssistant
                ? 'Continue'
                : 'Send'}
          </button>
        </div>
      </form>

      {/* A dock, not a Modal: on a desktop it floats over the scene (`z-index: 40` against
          the composer's 15) so the reader keeps the scene they are asking about in view, and
          on a phone it takes the screen. The card consultant's own frame is reused. */}
      {consultOpen && (
        <ConsultDock label="Scene consultant">
          {(dragHandlers) => (
            <ChatConsultPanel
              chatId={id}
              session={consultSession}
              onSession={setConsultSession}
              onUse={useAdvice}
              onChanged={reload}
              onClose={() => setConsultOpen(false)}
              dragHandlers={dragHandlers}
            />
          )}
        </ConsultDock>
      )}
    </>
  );
}
