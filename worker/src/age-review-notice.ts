// ABOUTME: The messages a person gets from their age-review case: restricted (what to do and by when,
// ABOUTME: as moderation-service's suspension notice with a note), restored when cleared, banned when denied.

import { AGE_REVIEW_SUPPORT_EMAIL, type AgeBand } from '../../shared/age-review';
import type { SuspensionNotice } from './suspend-notice';

/** A message from an age-review case, by moderation-service's account notice it is sent as. */
export type CaseNotice =
  | { action: 'ACCOUNT_SUSPENDED'; suspension: SuspensionNotice }
  | { action: 'ACCOUNT_RESTORED' | 'ACCOUNT_BANNED' };

/**
 * Sends a case's message and resolves true only when moderation-service confirmed it was sent (for
 * the restriction, with its note). The live one records the attempt in the account's message log
 * (notifyAndRecord in index.ts). 'pending': the sender stopped waiting and the send carries on
 * without the caller; the message log shows how it ended.
 */
export type SendRestrictionNotice = (pubkey: string, suspension: SuspensionNotice) => Promise<boolean | 'pending'>;
export type SendCaseNotice = (pubkey: string, notice: CaseNotice) => Promise<boolean | 'pending'>;

// "9 January 2027 (UTC)": a date with no time, in UTC so it reads the same wherever the worker ran.
// Null for a missing or unreadable deadline, so the message drops the date instead of stating a wrong one.
function deadlineText(deadlineAt: string | null): string | null {
  if (!deadlineAt) return null;
  const at = new Date(deadlineAt);
  if (!Number.isFinite(at.getTime())) return null;
  const date = at.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `${date} (UTC)`;
}

/**
 * The suspension notice for an account entering a restricted age-review state. Divine accounts are
 * for people 16 and older (Greenlight intake retired, #498), so every band's route back is the
 * same: confirm 16+ with support. Only an under-13 case closes at the deadline; it never says a
 * 13-15 or claimed 16+ account will be closed, because those go to a moderator when the deadline
 * passes (checkAgeReviewDeadlines).
 */
export function ageReviewRestrictionNotice(band: AgeBand, deadlineAt: string | null, appealed = false): SuspensionNotice & { note: string } {
  if (appealed) {
    return { reason: 'other', note: "Your account is restricted for age review. We've received your appeal. A moderator will review it." };
  }
  const by = deadlineText(deadlineAt);
  const contact = `contact Divine support at ${AGE_REVIEW_SUPPORT_EMAIL}${by ? ` by ${by}` : ''}`;
  const note = band === 'under_13'
    ? "We got a report that you may be under 13. Divine accounts are for people 16 and older. "
      + `If you're 16 or older, ${contact}. If we don't hear from you${by ? ' by then' : ''}, the account will be closed.`
    : "We got a report that you may be under 16. Divine accounts are for people 16 and older. "
      + `If you're 16 or older, ${contact} to confirm your age.`;
  return { reason: 'other', note };
}
