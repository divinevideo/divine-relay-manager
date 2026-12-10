// ABOUTME: POST /api/suspensions/message-preview: the suspension message the person would get, as
// ABOUTME: moderation-service words it, for the notice the real suspend would pick. Writes nothing.

import { autoLiftEnabled, type AutoLiftEnv } from './timed-suspensions';
import { withTimeLimit } from './timed-suspensions-io';
import { noticeRequestBody, suspendNotice } from './suspend-notice';
import { errorNameOnly } from './error-name';
import { checkSuspensionDuration, DURATION_ERROR, suspensionEndsAt, type SuspensionDuration } from '../../shared/suspension';
import { checkSuspensionMessage } from '../../shared/suspension-message';

export interface PreviewEnv extends AutoLiftEnv {
  DB?: D1Database;
  MODERATION_API?: Fetcher;
}

/** How to reach moderation-service: index.ts passes its header builder and admin URL. */
export interface PreviewUpstream {
  headers(): Promise<Record<string, string> | null>;
  baseUrl(): string;
}

export type PreviewAnswer = { text: string } | { unavailable: 'not_supported' | 'error' };

/** How long moderation-service gets to answer, the whole exchange included. */
export const PREVIEW_TIME_LIMIT_MS = 3000;

// The suspend path's own fallback reason. moderation-service ignores reason on every ACCOUNT_*
// action, so the moderator's relay reason, which the real send carries, changes nothing here.
const PREVIEW_REASON = 'Account suspended by moderator';

const LOG = '[suspensionPreview]';

function respond(body: unknown, status: number, corsHeaders: Record<string, string>): Response {
  // The answer holds the note: keep it out of caches.
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/** The answer when the preview cannot be had: still 200, so the dialog shows why. */
export function previewUnavailable(kind: 'not_supported' | 'error', corsHeaders: Record<string, string>): Response {
  return respond({ unavailable: kind }, 200, corsHeaders);
}

function refuse(error: string, code: string, corsHeaders: Record<string, string>): Response {
  return respond({ success: false, error, code }, 400, corsHeaders);
}

/**
 * Refusals use the suspend path's codes. Past them the answer is always 200: { text } when
 * moderation-service rendered the message, else { unavailable }. 'not_supported' is an answer that
 * is not the preview route's (an older moderation-service answers unknown paths with 200 and a
 * plain-text banner, which must never be shown as the message). 'error' is everything that says
 * the route exists but could not answer: a refusal (rules drifted, or a credential problem), a
 * 5xx, a timeout, a throw, and no database, record read or credentials here.
 * Never logs the request body or the answer: both hold the moderator's note.
 */
export async function handleSuspensionMessagePreview(
  request: Request,
  env: PreviewEnv,
  corsHeaders: Record<string, string>,
  upstream: PreviewUpstream,
  limitMs: number = PREVIEW_TIME_LIMIT_MS,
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

  const unavailable = (kind: 'not_supported' | 'error') => previewUnavailable(kind, corsHeaders);
  try {
    if (!env.DB) {
      console.error(`${LOG} no database`);
      return unavailable('error');
    }
    // Read-only: the flag the real suspend reads back from its record write.
    const row = await env.DB.prepare('SELECT end_told FROM timed_suspensions WHERE pubkey = ?')
      .bind(pubkey).first<{ end_told: number }>();
    // The preview assumes the record write succeeds (recorded), and its end is computed now; the
    // real one when Suspend is pressed.
    const notice = suspendNotice({
      endsAt: duration ? suspensionEndsAt(duration, new Date()) : null,
      recorded: true,
      endToldBefore: row?.end_told === 1,
      autoLift: autoLiftEnabled(env),
      reason: PREVIEW_REASON,
      message: checkedMessage.message,
      duration,
    });
    // The credential lookup, the call and reading the answer all count against the limit.
    const outcome = await withTimeLimit('message preview', limitMs, async (signal) => {
      const headers = await upstream.headers();
      if (!headers) return null;
      const previewRequest = new Request(`${upstream.baseUrl()}/api/v1/notify/preview`, {
        method: 'POST', headers, signal, body: JSON.stringify(noticeRequestBody(notice)),
      });
      const response = env.MODERATION_API
        ? await env.MODERATION_API.fetch(previewRequest)
        : await fetch(previewRequest);
      // Read inside the limit: a body that never ends is a timeout too.
      const text = await response.text();
      return { status: response.status, text };
    });
    if (!outcome) {
      console.error(`${LOG} no moderation-service credentials`);
      return unavailable('error');
    }
    if (outcome.status === 200) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(outcome.text);
      } catch {
        parsed = undefined;
      }
      const rendered = typeof parsed === 'object' && parsed !== null ? (parsed as { text?: unknown }).text : undefined;
      if (typeof rendered === 'string') return respond({ text: rendered }, 200, corsHeaders);
      console.warn(`${LOG} moderation-service answered 200 without a preview: it may predate the route`);
      return unavailable('not_supported');
    }
    if (outcome.status === 400 || outcome.status === 401 || outcome.status === 403 || outcome.status >= 500) {
      console.error(`${LOG} moderation-service answered ${outcome.status}`);
      return unavailable('error');
    }
    console.warn(`${LOG} moderation-service answered ${outcome.status}: it may predate the route`);
    return unavailable('not_supported');
  } catch (err) {
    // The name only: a message could quote the note.
    console.error(`${LOG} failed:`, errorNameOnly(err));
    return unavailable('error');
  }
}
