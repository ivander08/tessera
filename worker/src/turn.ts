import { getChat } from './db';
import { loadEffectiveSettings } from './effective';
import { loadProviderKey, keyErrorMessage } from './keys';
import { getProvider } from './providers';
import { fetchProviderRequest } from './providers/request';
import type { NormalizedUsage, Provider } from './providers/types';
import { badRequest, notFound, readJson } from './http';
import { buildPrompt, send } from './prompt';
import { insertUserMessage, persistTurn, reserveUserMessage } from './persist';
import {
  addAlternativeRow,
  lastActiveMessage,
  loadMessage,
  type MessageRow,
} from './messages';
import { tailId } from './branch';
import { parseSse } from '../../src/lib/sse';
import type { Role } from '../../src/lib/prompt/types';
import { estimateChatTokens } from '../../src/lib/tokenEstimate';
import { maybeUpdateState } from './scene';
import { recordSpeakers } from './cast';
import { scheduleMemory } from './memory/schedule';
import { inspectReply, lastViolationSteer, maybeGuardProse, type Inspection } from './prose/repair';
import { setProseStatus } from './prose/state';
import type { ChatRow } from './db';

/**
 * Continuation modes. All three share one pipeline — assemble, stream, persist — and
 * differ only in what they put at the end of the prompt and which role the reply takes.
 *
 *  - `send`        a normal turn. The user's message becomes the tail.
 *  - `regenerate`  re-roll the LAST assistant message. Nothing is appended to history;
 *                  the reply lands as a new alternative in that message's swipe group,
 *                  which is why swiping back is free.
 *  - `impersonate` the model writes the USER's next line. The reply is stored as a user
 *                  message, so the chat advances as if the user had typed it.
 *  - `continue`    extend the last assistant message. The reply is appended to that
 *                  message's own group rather than starting a new turn, so the prose
 *                  flows on without a seam.
 */
export type TurnMode = 'send' | 'regenerate' | 'impersonate' | 'continue';

interface TurnBody {
  chatId?: string;
  content?: string;
  mode?: TurnMode;
  /** The message a `regenerate` or `continue` acts on. See `resolveTarget`. */
  targetId?: string | null;
  /** One-shot reader steering for this turn only ("more conflict"); never persisted. */
  steer?: string;
}

export async function handleTurn(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson<TurnBody>(req);
  if (!body?.chatId) return badRequest('chatId required');

  const mode: TurnMode = body.mode ?? 'send';
  // Only `send` carries text from the user; the other modes are driven by the chat's own
  // last message, so requiring content would force the client to send a placeholder.
  if (mode === 'send' && (typeof body.content !== 'string' || body.content.length === 0)) {
    return badRequest('content required');
  }

  const chat = await getChat(env, body.chatId);
  if (!chat) return notFound('chat not found');

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        await runTurn(
          controller,
          env,
          ctx,
          chat,
          mode,
          body.content ?? '',
          body.targetId ?? null,
          typeof body.steer === 'string' ? body.steer.trim().slice(0, 600) : null,
          // The client's own abort. Pressing Stop cancels the fetch, which aborts this
          // signal — and that is the ONLY way the server can tell "the reader pressed Stop"
          // from "the connection dropped", which want different behaviour. See `pipeStream`.
          req.signal,
        );
      } catch (error) {
        try {
          send(controller, { type: 'error', message: messageOf(error), code: 'internal' });
        } catch {
          // controller already closed by the client
        }
      } finally {
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}

async function runTurn(
  controller: ReadableStreamDefaultController<Uint8Array>,
  env: Env,
  ctx: ExecutionContext,
  chat: ChatRow,
  mode: TurnMode,
  content: string,
  requestedTargetId: string | null,
  /** The reader's one-shot steering for this turn; see `TurnBody.steer`. */
  steer: string | null,
  /** Aborted when the client goes away — Stop, or a closed tab. */
  signal: AbortSignal,
): Promise<void> {
  // Preset layered over global settings: a preset exists to override the defaults, so
  // it wins for anything it defines.
  const settings = await loadEffectiveSettings(env, chat.preset_id);
  const provider = settings.provider ? getProvider(settings.provider) : null;
  if (!settings.provider || !settings.model || !provider) {
    return fail(controller, 'No provider or model configured. Open /settings.', 'unconfigured');
  }

  const apiKey = await loadProviderKey(env, settings.provider);
  if (!apiKey.ok) {
    return fail(controller, keyErrorMessage(settings.provider, apiKey.reason), 'no_key');
  }

  // Resolve what this turn attaches to, and where its output goes.
  //
  // The client names the message for the modes that act on one, and that name wins. It
  // is the only side that knows which turn the button was pressed on: after a stopped or
  // failed turn the chat's last row is the user's own message, so inferring "the last
  // message" would refuse to redo a reply that is plainly on screen.
  //
  // The id is verified to belong to this chat rather than trusted, so a stale or forged
  // one cannot reach into another conversation.
  let target: MessageRow | null = null;
  if (mode !== 'send') {
    target = requestedTargetId
      ? await loadMessage(env, chat.id, requestedTargetId)
      : await lastActiveMessage(env, chat.id);
  }
  if (mode !== 'send' && !target) {
    return fail(controller, 'There is no message to work from yet.', 'empty_chat');
  }
  if (mode === 'regenerate' && target?.role !== 'assistant') {
    return fail(controller, 'The last message is not one of mine to redo.', 'wrong_role');
  }
  if (mode === 'continue' && target?.role !== 'assistant' && target?.role !== 'user') {
    return fail(controller, 'The last message is not one of mine to continue.', 'wrong_role');
  }

  // A `continue` whose target is a USER row is the recovery case, not a misuse.
  //
  // A turn that stopped before the reply arrived — the reader pressed Stop in the first
  // second, the provider died, or the connection dropped — leaves the reader's own
  // message as the end of the visible path, with no assistant row after it. "Continue"
  // there means "answer it". The row is REUSED rather than duplicated, so the reader's
  // text is not written twice, and no cleanup on the abort path has to be reliable for
  // the chat to become usable again.
  const answeringPendingUser = mode === 'continue' && target?.role === 'user';

  // The end of the visible path, which is what a step forward attaches to. Resolved for
  // every mode, not just the ones that use it directly: `resolveAttachment` falls back to it
  // for a `continue` with no target, and a null there would root a row at the opening.
  const tail = await tailId(env, chat.id);

  // The world state this turn is written against. See `statePointFor` for the rule; the
  // tail's seq is the anchor every forward mode reads from.
  const tailSeq = tail
    ? await env.DB.prepare('SELECT seq FROM messages WHERE id = ?')
        .bind(tail)
        .first<{ seq: number }>()
        .then((row) => row?.seq ?? null)
    : null;
  const statePoint = statePointFor(mode, target, tailSeq, answeringPendingUser);

  // Where a new row attaches, and where the model's output attaches. Both are decided by
  // one pure function so the rules can be asserted without a provider.
  const { parentId, replyParentId } = resolveAttachment(mode, target, tail);

  // The reader's message is written BEFORE the provider is called, and the reply is written
  // after. The ordering is the whole contract: the reader's own text must survive whatever
  // happens to the turn it started.
  //
  // It has to be written now rather than at the end because a Worker cannot do database work
  // after the client disconnects — the isolate is torn down mid-write and the row is lost
  // with "Network connection lost". Anything not already committed when the connection drops
  // is gone, which is exactly how a reader's long message used to vanish along with the reply
  // it never got. Stop and a dropped connection both land here with the row already durable.
  //
  // The reply is the opposite case: it is written on the success path only, because a reply
  // the reader discarded is not debris they then have to delete.
  //
  // The exception is a `continue` recovering a stopped turn: that reader row already exists
  // and is the target, so it is reused rather than reserved — and `send` is the only mode
  // that carries new reader text, so only `send` reserves and inserts.
  const reserved = mode === 'send' ? reserveUserMessage() : null;
  const userId = reserved?.id ?? null;

  // The seq of the row that was just written, for the history cutoff. `send` is the only
  // mode that writes a reader row here; the other modes pass it as null and keep the
  // cutoff the modes themselves derive.
  let newReaderSeq: number | null = null;
  if (userId) {
    newReaderSeq = await insertUserMessage(env, chat.id, { id: userId, content, parentId });
  }
  // The history window must stop where the transcript stops. For a `send` the transcript
  // stops at the row just written: the walk would otherwise include the reader's own new
  // row, and the same text also arrives as `userContent` in the tail — the message
  // reaching the model twice. For a recovery `continue` the reader's row is the tail
  // rather than history, and for a `regenerate` the target and everything after it are
  // being replaced. See `historyCutoffFor`.
  const historyCutoff = historyCutoffFor(mode, target, answeringPendingUser) ?? newReaderSeq;

  // The reply answers the reader's message when there is one, so it is that row's child
  // rather than the position the reader's message occupies.
  const outputParentId = userId ?? replyParentId;

  // The reader's row is committed; a failure from here on simply reports itself. There is
  // nothing to clean up: the reader's text is the reader's, and the next Continue answers it.
  const failTurn = (message: string, code: string): void => fail(controller, message, code);

  try {
    // Before the wait, not after it: a phase frame while the context is built (memory
    // recall, state, the window) tells the reader the silence is the app working rather
    // than a frozen composer. The frames are transport, never prompt — they cannot touch
    // the cached prefix by construction.
    send(controller, { type: 'phase', phase: 'assembling' });
    // The last reply's guard findings ride the steer slot, dead last before the
    // reader's message: history outranks prefix rules, so the correction has to sit
    // where the habit lives. Detection only — a failure here costs the steer, never
    // the turn (the helper already degrades to '').
    const guardSteer =
      mode === 'send' || mode === 'regenerate'
        ? await lastViolationSteer(env, chat.id)
        : '';
    const prompt = await buildPrompt(env, chat, settings, {
      mode,
      historyCutoff,
      // A `send`'s cutoff excludes only the row it just wrote, so its view is still the
      // full path and its window anchor must be persisted. `regenerate` and a recovery
      // `continue` stop at the target: their anchor belongs to the full path, which only a
      // forward turn sees.
      forward: !(mode === 'regenerate' || answeringPendingUser),
      statePoint,
      // A recovery `continue` has no new text, but the prompt's tail needs the reader's
      // message — that is what the reply is answering. Without it the model would be
      // asked to continue a conversation whose last user turn it cannot see.
      userContent: answeringPendingUser ? target!.content : content,
      // The recovery case is an ordinary reply, not a continuation: the last thing on the
      // path is the READER's message, so "carry it forward as the same speaker" would ask
      // the model to write more of the reader's own text. It answers instead.
      tailExtra: answeringPendingUser
        ? ''
        : mode === 'impersonate'
          ? settings.presetImpersonation || IMPERSONATE_INSTRUCTION
          : mode === 'continue'
            ? CONTINUE_INSTRUCTION
            : '',
        steer: [guardSteer, steer ?? ''].filter((part) => part.length > 0).join('\n') || undefined,
    });

    const request = provider.buildRequest(
      {
        model: settings.model,
        messages: prompt.messages,
        stream: true,
        // The preset's own budget is the only output cap. The craft length controls the
        // paragraph COUNT now, not how much each paragraph fills: a two-paragraph reply
        // may run as long as the beat needs, and the guard checks the count afterwards.
        maxTokens: settings.maxTokens,
        // Stop strings come from the preset; without them the model runs past where the
        // preset author intended the reply to end.
        knobs: settings.stopStrings.length > 0
          ? { ...settings.knobs, stop: settings.stopStrings }
          : settings.knobs,
        sessionId: chat.session_id,
        disableReasoning: settings.disableReasoning,
        // A prompt-list preset (e.g. Freaky Frankenstein on GLM-5.3 Flash) can ask for
        // an explicit reasoning effort. '' keeps the legacy boolean behavior.
        ...(settings.presetReasoningEffort === ''
          ? {}
          : { reasoningEffort: settings.presetReasoningEffort }),
      },
      apiKey.key,
    );

    // Context is built; the wait now is the provider's first token, and naming it is the
    // difference between a frozen composer and one that says what it is waiting on.
    send(controller, { type: 'phase', phase: 'waiting' });

    let response: Response;
    try {
      // The client's abort is wired into the request itself, not just checked per frame in
      // `pipeStream`. Without it, Stop on a quiet provider was only noticed when the next
      // frame arrived — so a slow model kept generating for the rest of the reply, and a
      // later Continue answered a turn that was still being written.
      response = await fetchProviderRequest(provider, settings.model, request.url, {
        ...request.init,
        signal,
      });
    } catch (error) {
      return failTurn(messageOf(error), 'network');
    }

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      return failTurn(provider.readError(response.status, text), 'provider_http');
    }

    const {
      text: assistantText,
      usage,
      error,
      finishReason,
      aborted,
    } = await pipeStream(controller, provider, response.body, signal);

    // Stop keeps what had already arrived. The partial crossed the wire and the reader
    // watched it appear — blanking it on abort cost them something they had already seen
    // and paid for, and it is what every other client (and Apple's HIG) does. An abort
    // with NO text still returns silently: there is nothing to keep, and Stop is not a
    // failure — the reader's own line, committed before the provider was called, stays
    // either way.
    //
    // From here the partial is an ordinary reply: it persists, the state snapshot reads
    // it (the scene on screen contains it, so the world must too), memory cadence counts
    // it, and the client's refetch finds exactly the text its overlay is holding.
    if (aborted && assistantText.length === 0) return;

    if (assistantText.length === 0) {
      return failTurn(error ?? 'The provider returned no content.', 'stream');
    }

    const costUsd = resolveCost(usage);

    // Where the text lands depends on the mode.
    //
    // `regenerate` adds a VARIANT of an existing position, so the conversation keeps exactly
    // one active row per position and swiping back recovers the previous attempt. The
    // variant has no children, so the scene below it is shorter until it grows its own —
    // that is the model working as designed, not a defect.
    //
    // Everything else writes a new step in the scene. The reader's own row is already
    // committed — only the reply lands here.
    const messageId =
      mode === 'regenerate'
        ? await addAlternativeRow(env, chat.id, target!.id, assistantText)
        : (
            await persistTurn(env, chat.id, {
              content: assistantText,
              parentId: outputParentId,
              role: mode === 'impersonate' ? 'user' : 'assistant',
              usage,
              costUsd,
            })
          ).replyId;

    // The seq of the row just written. Provenance for anything derived from this reply —
    // cast members, and the fact range below — needs the turn's own coordinate, and `seq`
    // is only assigned by the insert.
    const replyRow = await env.DB.prepare('SELECT seq FROM messages WHERE id = ?')
      .bind(messageId)
      .first<{ seq: number }>();
    const replySeq = replyRow?.seq ?? 0;

    // State advances on any completed turn that writes the character's prose, including a
    // regenerate. The reply that was just written IS the scene now — the version it
    // replaced became a swipe alternative — and a version that carries no snapshot shows
    // the PREVIOUS turn's clock on its scene line, which was reported as "I wrote 'On
    // Thursday evening' and it still says Friday 22:38" while swiping through the variants.
    //
    // The recovery `continue` completes the turn that was stopped, so it is the `send` it
    // stands in for. `impersonate` writes the READER's line and changes nothing about the
    // world; the reply to it is what advances state.
    //
    // This runs BEFORE the `done` frame, and that ordering is load-bearing. The turn's own
    // scene line is the snapshot this writes onto `messageId`, and the client refetches the
    // transcript the moment it sees `done`. Run behind `waitUntil` (which is where it used
    // to be) the update takes ~3s against the live cheap model, the refetch found
    // `state_json` still null, and the newest reply inherited the PREVIOUS turn's clock —
    // while the state panel, fetched later from the live document, showed the new one.
    // Reported exactly that way: "22:02 inline, 22:23 in the panel".
    //
    // `maybeUpdateState` never throws — every failure path returns `{ applied: false }` —
    // so a provider problem costs the snapshot, not the turn.
    if (stateAdvancesOn(mode, answeringPendingUser)) {
      // A regenerate answers the reader's row the target replied to; that exchange is what
      // the state engine must read, because `content` is empty for this mode.
      const stateUser = answeringPendingUser
        ? target!.content
        : mode === 'regenerate'
          ? await answeredUserText(env, chat.id, target!)
          : content;
      try {
        await maybeUpdateState(
          env,
          chat.id,
          { user: stateUser, assistant: assistantText },
          messageId,
          statePoint,
        );
      } catch (err: unknown) {
        console.warn(`[state] update failed for chat=${chat.id}: ${messageOf(err)}`);
      }
    }

    // The prose guard is inspected BEFORE `done`, so the transcript the client fetches on
    // the back of that frame already carries the outcome. Detection is local, deterministic
    // and cheap; only a repair needs a model call, and that stays behind `waitUntil`.
    //
    // The status is the whole point of Phase 1: `clean` and `issues` are final answers,
    // `queued` is a promise whose progress the client polls. Waiting until after `done`
    // (the old shape) meant the transcript could only ever show the PREVIOUS state of the
    // world, and a failed repair left no trace at all.
    let prose: Inspection | null = null;
    // Every mode that writes an assistant row is guardable, `continue` included: a
    // continuation is a new reply on screen, and skipping it meant an empty send's text
    // was never checked, never got a status, and could not be fixed. `impersonate` writes
    // the reader's own line, so there is no assistant text to inspect there.
    const guardable = mode === 'send' || mode === 'regenerate' || mode === 'continue';
    if (guardable) {
      try {
        prose = await inspectReply(env, chat.id, messageId);
        const status =
          prose.setup.proseGuard === 'off'
            ? null
            : prose.violations.length === 0
              ? 'clean'
              : prose.setup.proseGuard === 'auto'
                ? 'queued'
                : 'issues';
        if (status) await setProseStatus(env, messageId, status, prose.violations);
      } catch (err: unknown) {
        // A failed inspection costs the status, never the turn.
        console.warn(`[prose] inspection failed for chat=${chat.id}: ${messageOf(err)}`);
      }
    }

    // The guard's state is folded into the transcript now, so the `done` frame carries
    // nothing about it. Inspection above is where the status is decided and persisted; the
    // client refetches on this frame and reads the row's own `prose` field.
    send(controller, {
      type: 'done',
      messageId,
      usage: usage ?? {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        costUsd,
      },
      costUsd,
      // `length` is the provider's own word for "I hit the cap". The reply is kept as it
      // arrived — rewriting it would be a second call the reader did not ask for — but the
      // transcript says so, because a sentence that stops mid-clause otherwise looks like
      // the model failing rather than the budget doing its job.
      truncated: finishReason === 'length',
    });

    if (usage) await calibrate(env, settings.model, usage.promptTokens, prompt.messages);

    // The prose guard is not memory: it also runs on a regenerate, which writes a new
    // assistant row. It is bookkeeping either way — the reply is already delivered — so it
    // never delays the turn.
    if (prose && guardable) {
      ctx.waitUntil(
        maybeGuardProse(env, chat.id, messageId, prose).catch((err: unknown) => {
          console.warn(
            `[prose] guard scheduling failed for chat=${chat.id}: ${messageOf(err)}`,
          );
        }),
      );
    }

    if (mode === 'send' || answeringPendingUser) {
      // Memory runs on the same trigger and for the same reason: the turn is already
      // delivered and persisted, so bookkeeping must not delay it. `scheduleMemory`
      // decides whether enough has accumulated; most turns it does nothing.
      ctx.waitUntil(scheduleMemory(env, chat.id));

      // Anyone the narrator introduced. Behind `waitUntil` for the same reason: the reply
      // is already delivered, so a cast member must never delay it — and a failure here
      // costs a cast entry, not a turn.
      ctx.waitUntil(
        recordSpeakers(env, chat.id, assistantText, replySeq).catch((err: unknown) => {
          console.warn(`[cast] speaker detection failed for chat=${chat.id}: ${messageOf(err)}`);
        }),
      );
    }
  } catch (error) {
    return failTurn(messageOf(error), 'internal');
  }
}

/**
 * The fallback when the attached preset sets no `impersonationPrompt`. A preset's own
 * instruction wins when present — it is the author's statement of how their model should
 * write the reader's line, and the built-in text is only a generic approximation.
 */
const IMPERSONATE_INSTRUCTION =
  'Write the next message from the perspective of the other participant in this scene. ' +
  'Write only their words and actions, in the same style as their previous messages. ' +
  'Do not narrate for anyone else.';

/**
 * Where a turn's rows attach, as a pure function so the rules can be asserted directly.
 *
 * This is the decision that broke a real chat. Two different questions live here, and
 * conflating them put a reader's own line at the top of their scene:
 *
 *  - **Where does the reader's message go?** `send` and `impersonate` both produce the NEXT
 *    message in the scene, so their parent is the end of the visible path. `impersonate` is
 *    the model writing the reader's next line — a step forward like any other. Parenting it
 *    to the target's parent made it a SIBLING of the message it was meant to follow.
 *    Measured on a real chat: an impersonated line landed with `parent_id = NULL`, an
 *    alternative OPENING, so the path walk was `ROOT → that line` and the entire scene
 *    disappeared from view.
 *
 *    `regenerate` produces another VARIANT of one position, so its parent is the target's
 *    own parent. A variant is not a replacement: the original keeps its children, so a new
 *    variant shows a shorter scene until it grows its own continuation. That is the model
 *    working as designed, not a defect.
 *
 *  - **Where does the model's output go?** `send` answers the reader's message, so the reply
 *    is that row's child — parenting it to the reader's parent instead would make it a
 *    sibling of the message it answers, and the walk would show the reply while dropping the
 *    reader's own line. `continue` extends the message it was pointed at, so it is that
 *    message's child; reusing the target's parent made a continuation a VARIANT of the reply
 *    it was continuing, so asking for more turned the previous paragraph into a swipe.
 *    `impersonate` writes the reader's next line, which IS the new tail.
 */
/**
 * Where a turn's world state is read from: an anchor row plus whether that row's own
 * snapshot is included.
 *
 * The snapshot on a row is the state that row's own turn PRODUCED (`updateState` attaches
 * it to the reply it just wrote), so the rule is:
 *
 *  - `send` / `impersonate` / recovery-`continue` answer at the END of the visible path,
 *    and the tail's snapshot IS the state the new turn extends — inclusive at the tail.
 *  - `regenerate` rewrites a reply, and the target's snapshot is the OUTCOME of the very
 *    reply being rewritten — strictly before the target.
 *
 * Reading from the path rather than the live document is what makes a delete un-advance
 * the world with it. The reported failure: a turn that jumped the clock to 22:21 was
 * deleted, the visible path said 22:01, and the resent turn computed 22:21 + 20 = 22:41
 * because `send` read the LIVE row. Every mode now reads from the path at its anchor.
 *
 * A pure function so the rule can be asserted without a provider, the same shape
 * `resolveAttachment` uses beside it. The bug it prevents was a correct-looking helper
 * called with the wrong argument, which a test of the helper alone cannot catch.
 *
 * `tailSeq` is the seq of the visible path's last row, resolved by the caller. `send`
 * needs it inclusive; the other forward modes reuse the same anchor.
 */
export interface StatePoint {
  /** The anchor row's seq, or null for a chat with no visible rows yet. */
  seq: number | null;
  /** Include the anchor's own snapshot (`send` at the tail) or exclude it (`regenerate`). */
  inclusive: boolean;
}

export function statePointFor(
  mode: TurnMode,
  target: { seq: number } | null,
  tailSeq: number | null,
  answeringPendingUser: boolean,
): StatePoint {
  if (mode === 'regenerate') return { seq: target?.seq ?? null, inclusive: false };
  if (answeringPendingUser) return { seq: target?.seq ?? null, inclusive: true };
  // `send` / `impersonate` / plain `continue` extend the tail. Plain `continue` on an
  // assistant row extends THAT row's own turn, so the tail is its anchor either way.
  return { seq: tailSeq, inclusive: true };
}

/**
 * The row at which the history window must stop.
 *
 * `null` keeps the whole visible path — that is `send` and `impersonate`, which append to
 * the end of the transcript and have nothing after them to exclude.
 *
 * `regenerate` cuts at the target, because the reply being re-rolled and every turn after it
 * are about to be replaced. The client already hides them from the transcript; the prompt
 * has to agree, or the model writes an early turn while reading how the story turned out.
 *
 * A recovery `continue` also cuts at the target: that reader row already exists and is
 * passed as the tail, so leaving it in the history would send it twice.
 *
 * Exported as a pure rule beside `resolveAttachment` for the same reason — the bug it
 * prevents is a correct-looking value computed at the wrong moment, which a test of
 * `buildPrompt` alone cannot catch because `buildPrompt` only ever receives the result.
 */
export function historyCutoffFor(
  mode: TurnMode,
  target: { seq: number } | null,
  answeringPendingUser: boolean,
): number | null {
  if (mode === 'regenerate') return target?.seq ?? null;
  if (answeringPendingUser) return target?.seq ?? null;
  return null;
}

/**
 * Whether a completed turn of this mode advances the world state.
 *
 * Every mode that writes the character's prose does: a `send` is the scene moving on, a
 * regenerate is a new version of the scene that replaces the old one on screen, and a
 * recovery `continue` finishes the turn that was stopped. A plain `continue` extends the
 * same reply — the scene has not moved on — so its new row inherits the target's snapshot
 * and re-running the engine would only double-count the minute. `impersonate` writes the
 * READER's own line; nothing in the world has happened yet, and the reply to it is the
 * turn that moves.
 *
 * Exported as a pure rule so the modes can be asserted without a provider, the same shape
 * `statePointFor` uses. The bug it prevents is a scene line left showing the previous
 * turn's clock on a regenerated version, which reads as the clock refusing to move.
 */
export function stateAdvancesOn(mode: TurnMode, answeringPendingUser: boolean): boolean {
  return mode === 'send' || mode === 'regenerate' || answeringPendingUser;
}

/**
 * The reader text a regenerate is answering: the content of the row the target replied to.
 *
 * A regenerate carries no new reader text of its own, so `content` is empty for it. The
 * state engine still needs the exchange to read, and the reply being re-rolled answers its
 * parent when that parent is a reader row. A target parented to another assistant row (a
 * continuation, or a regenerated opening) has no reader line to offer, and an empty string
 * is the honest answer.
 */
async function answeredUserText(env: Env, chatId: string, target: MessageRow): Promise<string> {
  if (!target.parent_id) return '';
  const parent = await loadMessage(env, chatId, target.parent_id);
  return parent?.role === 'user' ? parent.content : '';
}

export function resolveAttachment(
  mode: TurnMode,
  target: { id: string; parent_id: string | null; role: Role } | null,
  tail: string | null,
): { parentId: string | null; replyParentId: string | null } {
  // A variant sits beside its siblings; a continuation extends its target; everything else
  // is a step forward from the end of the path.
  //
  // Every branch is total: `parentId` is never left null for a mode that has a target, so
  // the fallback in `replyParentId` below cannot quietly root a row at the opening.
  const parentId =
    mode === 'regenerate'
      ? (target?.parent_id ?? null)
      : mode === 'continue'
        ? (target?.id ?? tail)
        : tail;

  const answeringPendingUser = mode === 'continue' && target?.role === 'user';
  const replyParentId = answeringPendingUser
    ? // Answer the reader's own row, which is what the stopped `send` was going to do.
      target!.id
    : mode === 'regenerate'
      ? parentId
      : mode === 'send'
        ? parentId
        : (target?.id ?? parentId);

  return { parentId, replyParentId };
}

const CONTINUE_INSTRUCTION =
  'Write the next message in this scene, continuing directly from where the last one ' +
  'left off. Do not repeat any of it, do not summarise it, and do not begin a new ' +
  'scene. Pick up the thread and carry it forward as the same speaker.';

function fail(
  controller: ReadableStreamDefaultController<Uint8Array>,
  message: string,
  code: string,
): void {
  send(controller, { type: 'error', message, code });
}

async function pipeStream(
  controller: ReadableStreamDefaultController<Uint8Array>,
  provider: Provider,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<{
  text: string;
  usage: NormalizedUsage | null;
  error: string | null;
  finishReason: string | null;
  /**
   * The reader pressed Stop. Whatever text arrived is DISCARDED and nothing is written.
   *
   * Stop has to mean the scene is untouched, or the button cannot be trusted: a reader who
   * stops an unwanted generation must not then have to delete the fragment it left behind.
   * The alternative — keeping the partial and marking it stopped — leaves debris in the
   * scene every time someone changes their mind mid-reply.
   *
   * Distinguished from a dropped connection, which is NOT an abort: a reader whose wifi
   * blinked should keep the paragraph that arrived. Only an explicit client abort discards.
   */
  aborted: boolean;
}> {
  let text = '';
  let usage: NormalizedUsage | null = null;
  let finishReason: string | null = null;
  let thinkingAnnounced = false;

  try {
    for await (const event of parseSse(body)) {
      // Stop, checked per frame rather than only when the stream throws: a provider that
      // has gone quiet sends nothing to throw on, and the reader would wait out the rest of
      // a reply they already cancelled.
      if (signal.aborted) return { text, usage, error: null, finishReason, aborted: true };

      if (event.data === '[DONE]') break;
      const frame = provider.parseFrame(event.data);
      if (!frame) continue;
      if (frame.error) return { text, usage, error: frame.error, finishReason, aborted: false };
      // Reasoning is content-shaped silence to the reader: a reasoning model can spend
      // most of a turn there before its first content token (measured on GLM/FF: the
      // reply simply appears at the end with nothing in between). Announce it once so
      // the wait has a name instead of looking stalled.
      if (frame.reasoning && !thinkingAnnounced) {
        thinkingAnnounced = true;
        send(controller, { type: 'phase', phase: 'thinking' });
      }
      if (frame.text) {
        text += frame.text;
        send(controller, { type: 'delta', text: frame.text });
      }
      if (frame.usage) usage = frame.usage;
      if (frame.finishReason) finishReason = frame.finishReason;
    }
  } catch (error) {
    // A write to a closed controller throws, which is how a client disconnect surfaces
    // here. An abort at that moment is the reader pressing Stop; anything else is the
    // connection failing, and the text that arrived is still a reply.
    return {
      text,
      usage,
      error: messageOf(error),
      finishReason,
      aborted: signal.aborted,
    };
  }

  return { text, usage, error: null, finishReason, aborted: signal.aborted };
}

/**
 * Cost is whatever the provider reported. Kenari reports none, and converting its
 * micro-IDR rate card needs a configured exchange rate — inventing a number would be
 * worse than showing none, so the UI renders "unpriced" rather than a guess.
 */
function resolveCost(usage: NormalizedUsage | null): number | null {
  return usage?.costUsd ?? null;
}

async function calibrate(
  env: Env,
  model: string,
  returnedPromptTokens: number,
  messages: Array<{ role: string; content: string }>,
): Promise<void> {
  const localCount = estimateChatTokens(messages);
  if (localCount <= 0 || returnedPromptTokens <= 0) return;

  const existing = await env.DB.prepare(
    'SELECT factor, samples FROM token_calibration WHERE model = ?',
  )
    .bind(model)
    .first<{ factor: number; samples: number }>();

  const observed = returnedPromptTokens / localCount;
  if (observed < 0.5 || observed > 2) return;

  const factor = 0.8 * (existing?.factor ?? 1) + 0.2 * observed;

  await env.DB.prepare(
    `INSERT INTO token_calibration (model, factor, samples, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(model) DO UPDATE SET factor = excluded.factor, samples = excluded.samples,
       updated_at = excluded.updated_at`,
  )
    .bind(model, factor, (existing?.samples ?? 0) + 1, Date.now())
    .run();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

