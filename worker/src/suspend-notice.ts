// ABOUTME: The one choice of which notice a suspend sends: dated, end withdrawn, or plain.
// ABOUTME: Pure, so the suspend path and the message preview pick the same notice from the same inputs.

import { END_WITHDRAWN, WITHDRAWN_REASON, type NoticeEnd } from './timed-suspensions';
import type { SuspensionDuration } from '../../shared/suspension';
import type { SuspensionMessage } from '../../shared/suspension-message';

// The message as sent to moderation-service, which refuses a `length` without an end date (endsAt)
// and an end date without one.
export type SuspensionNotice = SuspensionMessage & { length?: SuspensionDuration };

export interface SuspendNoticeInput {
  /** The end computed from the duration, null for no end. */
  endsAt: string | null;
  /** The database is present and the suspension record write succeeded. */
  recorded: boolean;
  /** end_told on the record before this suspend: the person was told an end date. */
  endToldBefore: boolean;
  /** autoLiftEnabled(env). */
  autoLift: boolean;
  /** The notice reason. */
  reason: string;
  message?: SuspensionMessage;
  duration: SuspensionDuration | null;
}

export interface SuspendNotice {
  action: 'ACCOUNT_SUSPENDED' | 'ACCOUNT_SUSPENSION_CHANGED';
  reason: string;
  /** An ISO end, or END_WITHDRAWN. */
  end?: NoticeEnd;
  /** The message, with `length` only beside a stated end. */
  suspension?: SuspensionNotice;
  /** The end_told value to write once moderation-service confirms the send; none means no write. */
  markTold?: 0 | 1;
}

/**
 * Which message follows what the person was last told. A recorded end is stated only while
 * automatic lifting is on (an end nothing will act on would be untrue), and the flag is set only
 * after moderation-service confirms the DM was sent. If the person was told an end date, that date
 * is withdrawn when this suspend has no end, or when lifting is off (nothing lifts automatically,
 * so the told date no longer applies); this is gated by the flag, not the switch. Otherwise the
 * plain notice, no flag write. A message goes with whichever it is. Its length is stated only
 * beside the end date, and a withdrawal becomes part of it, so the person gets one notice with the
 * reason in it.
 */
export function suspendNotice(i: SuspendNoticeInput): SuspendNotice {
  if (i.recorded && i.endsAt && i.autoLift) {
    return {
      action: 'ACCOUNT_SUSPENDED', reason: i.reason, end: i.endsAt, markTold: 1,
      suspension: i.message && { ...i.message, ...(i.duration && { length: i.duration }) },
    };
  }
  // The last clause restates what the branch order already implies, to keep the rule readable.
  if (i.recorded && i.endToldBefore && (i.endsAt === null || !i.autoLift)) {
    return i.message
      ? { action: 'ACCOUNT_SUSPENDED', reason: i.reason, end: END_WITHDRAWN, markTold: 0, suspension: i.message }
      : { action: 'ACCOUNT_SUSPENSION_CHANGED', reason: WITHDRAWN_REASON, end: END_WITHDRAWN, markTold: 0 };
  }
  return { action: 'ACCOUNT_SUSPENDED', reason: i.reason, suspension: i.message };
}

/**
 * The fields of the /api/v1/notify body that shape the message, as notifyModerationService writes
 * them: everything but recipientPubkey, sha256 and eventId.
 */
export function noticeRequestBody(n: SuspendNotice): Record<string, unknown> {
  return {
    action: n.action,
    reason: n.reason,
    ...(typeof n.end === 'string' && n.end && { endsAt: n.end }),
    ...(typeof n.end === 'object' && n.end?.withdrawn === true && { endDateWithdrawn: true }),
    ...(n.suspension && { suspension: n.suspension }),
  };
}
