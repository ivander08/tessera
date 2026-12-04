import { badRequest, json, notFound, readJson } from '../http';
import { parseDiagnoseFix } from '../chatDiagnose';
import { applyDiagnoseFix } from '../diagnose/apply';

/**
 * `POST /api/chats/:id/diagnose/apply` — one fix the reader approved.
 *
 * The body is the fix object the dock rendered, not a free-form command. It is re-parsed
 * through the same validator the model's reply went through, so a hand-crafted request
 * cannot invent a fix kind; every id is then re-scoped to the chat in `applyDiagnoseFix`.
 */
export async function diagnoseApplyRoute(
  env: Env,
  req: Request,
  chatId: string,
): Promise<Response> {
  if (req.method !== 'POST') return notFound();
  const body = await readJson<{ fix?: unknown }>(req);
  if (!body || body.fix === undefined) return badRequest('fix required');

  const fix = parseDiagnoseFix(body.fix);
  if (!fix) return badRequest('invalid fix');

  try {
    return json({ ok: true, change: await applyDiagnoseFix(env, chatId, fix) });
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : String(error) },
      400,
    );
  }
}
