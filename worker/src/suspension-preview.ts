// ABOUTME: POST /api/suspensions/message-preview: the suspension message the person would get, as
// ABOUTME: moderation-service words it, for the notice the real suspend would pick. Writes nothing.

import { autoLiftEnabled, type AutoLiftEnv } from './timed-suspensions';
import { withTimeLimit } from './timed-suspensions-io';
import { noticeRequestBody, suspendNotice } from './suspend-notice';
import { checkSuspensionDuration, DURATION_ERROR, suspensionEndsAt, type SuspensionDuration } from '../../shared/suspension';
import { checkSuspensionMessage } from '../../shared/suspension-message';
import { previewFailureText, type SuspensionPreviewAnswer, type WorkerPreviewFailure } from '../../shared/suspension-preview';

export interface PreviewEnv extends AutoLiftEnv {
  DB?: D1Database;
  MODERATION_API?: Fetcher;
}

/**
 * How to reach moderation-service: index.ts passes its header builder and admin URL. Null headers
 * mean there are no credentials to send.
 */
export interface PreviewUpstream {
  headers(): Promise<Record<string, string> | null>;
  baseUrl(): string;
}

/** How long moderation-service gets to answer, from being asked to the end of its answer. */
export const PREVIEW_TIME_LIMIT_MS = 3000;
// The credential lookup before it has a limit of its own, so a slow one is never reported as a slow
// moderation-service. Together they stay well inside the admin UI's own request timeout.
const CREDENTIALS_TIME_LIMIT_MS = 2000;

// The suspend path's own fallback reason. moderation-service ignores reason on every ACCOUNT_*
// action, so the moderator's relay reason, which the real send carries, changes nothing here.
const PREVIEW_REASON = 'Account suspended by moderator';

const LOG = '[suspensionPreview]';

// Logged beside a cause to tell one failure from another. Only these: code can set an error's name
// to anything, the note included.
const LOGGED_ERROR_NAMES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError']);

function respond(body: SuspensionPreviewAnswer | { success: false; error: string; code: string }, status: number, corsHeaders: Record<string, string>): Response {
  // The answer holds the note: keep it out of caches.
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/**
 * The answer when there is no message to show: still 200, with the cause, which is also logged in
 * the words the moderator is given to send. Of `error`, only a known name is logged.
 */
export function previewUnavailable(failure: WorkerPreviewFailure, corsHeaders: Record<string, string>, error?: unknown): Response {
  const name = error instanceof Error && LOGGED_ERROR_NAMES.has(error.name) ? ` (${error.name})` : '';
  console.error(`${LOG} ${previewFailureText(failure)}${name}`);
  return respond({ unavailable: failure }, 200, corsHeaders);
}

function refuse(error: string, code: string, corsHeaders: Record<string, string>): Response {
  return respond({ success: false, error, code }, 400, corsHeaders);
}

/**
 * Refusals use the suspend path's codes. Past them the answer is always 200: { text } when
 * moderation-service rendered the message, else { unavailable } with the cause:
 * - 'status': it answered anything but 200. Its body is not read.
 * - 'no_route': it answered 200 without a message. An older one answers unknown paths with 200 and
 *   a plain-text banner, which must never be shown as the message.
 * - 'timeout' / 'no_answer': it was asked, and did not finish answering in time / the call failed.
 * - 'no_credentials', 'database', 'internal': it was never asked, for a reason on this side, a
 *   credential lookup that took too long included.
 * Never logs the request body or the answer: both hold the moderator's note.
 */
export async function handleSuspensionMessagePreview(
  request: Request,
  env: PreviewEnv,
  corsHeaders: Record<string, string>,
  upstream: PreviewUpstream,
  limits = { credentialsMs: CREDENTIALS_TIME_LIMIT_MS, answerMs: PREVIEW_TIME_LIMIT_MS },
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return refuse('Invalid JSON body', 'invalid_body', corsHeaders);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return refuse('Invalid JSON body', 'invalid_body', corsHeaders);
  }
  const { pubkey, suspension } = body as { pubkey?: unknown; suspension?: unknown };
  if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/.test(pubkey)) {
    return refuse('pubkey must be 64 lowercase hex characters', 'invalid_pubkey', corsHeaders);
  }
  const field = (typeof suspension === 'object' && suspension !== null ? suspension : {}) as
    { duration?: unknown; message?: unknown };
  let duration: SuspensionDuration | null = null;
  if (field.duration !== null) {
    const checked = checkSuspensionDuration(field.duration);
    if (!checked.ok) return refuse(DURATION_ERROR, 'invalid_duration', corsHeaders);
    duration = checked.duration;
  }
  // moderation-service previews only the message with a reason, so a message is required here.
  const checkedMessage = checkSuspensionMessage(field.message);
  if (!checkedMessage.ok) return refuse(checkedMessage.error, 'invalid_suspension_message', corsHeaders);

  const unavailable = (failure: WorkerPreviewFailure, error?: unknown) => previewUnavailable(failure, corsHeaders, error);

  if (!env.DB) return unavailable({ cause: 'database' });
  let endToldBefore: boolean;
  try {
    // Read-only: the flag the real suspend reads back from its record write.
    const row = await env.DB.prepare('SELECT end_told FROM timed_suspensions WHERE pubkey = ?')
      .bind(pubkey).first<{ end_told: number }>();
    endToldBefore = row?.end_told === 1;
  } catch (err) {
    return unavailable({ cause: 'database' }, err);
  }

  let previewRequest: Request;
  try {
    // The preview assumes the record write succeeds (recorded), and its end is computed now; the
    // real one when Suspend is pressed.
    const notice = suspendNotice({
      endsAt: duration ? suspensionEndsAt(duration, new Date()) : null,
      recorded: true,
      endToldBefore,
      autoLift: autoLiftEnabled(env),
      reason: PREVIEW_REASON,
      message: checkedMessage.message,
      duration,
    });
    const headers = await withTimeLimit('credential lookup', limits.credentialsMs, () => upstream.headers());
    if (!headers) return unavailable({ cause: 'no_credentials' });
    previewRequest = new Request(`${upstream.baseUrl()}/api/v1/notify/preview`, {
      method: 'POST', headers, body: JSON.stringify(noticeRequestBody(notice)),
    });
  } catch (err) {
    return unavailable({ cause: 'internal' }, err);
  }

  let limit: AbortSignal | undefined;
  let outcome: { status: number; text?: string };
  try {
    outcome = await withTimeLimit('message preview', limits.answerMs, async (signal) => {
      limit = signal;
      const limited = new Request(previewRequest, { signal });
      const response = env.MODERATION_API ? await env.MODERATION_API.fetch(limited) : await fetch(limited);
      if (response.status !== 200) return { status: response.status };
      // Read inside the limit: a body that never ends is a timeout too.
      return { status: 200, text: await response.text() };
    });
  } catch (err) {
    // The limit's own signal, not the error's name: a failed call can call itself a timeout.
    if (limit?.aborted) return unavailable({ cause: 'timeout', seconds: limits.answerMs / 1000 });
    return unavailable({ cause: 'no_answer' }, err);
  }
  if (outcome.text === undefined) return unavailable({ cause: 'status', status: outcome.status });
  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.text);
  } catch {
    parsed = undefined;
  }
  const rendered = typeof parsed === 'object' && parsed !== null ? (parsed as { text?: unknown }).text : undefined;
  if (typeof rendered !== 'string') return unavailable({ cause: 'no_route' });
  return respond({ text: rendered }, 200, corsHeaders);
}
