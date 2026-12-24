// ABOUTME: The message a person gets when their account is restricted for age review: what happened,
// ABOUTME: what to do and by when, sent as moderation-service's suspension notice with a note.

import type { AgeBand } from '../../shared/age-review';
import type { SuspensionNotice } from './suspend-notice';

/**
 * Sends the restriction message and resolves true only when moderation-service confirmed it was
 * sent. The live one records the attempt in the account's message log (notifyAndRecord in index.ts).
 */
export type SendRestrictionNotice = (pubkey: string, suspension: SuspensionNotice) => Promise<boolean>;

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
 * The suspension notice for an account entering a restricted age-review state. The wording follows
 * the band's route out: a 13-15 account responds in the app, an under-13 or claimed 16+ account
 * through support. It never says a 13-15 account will be closed at the deadline, because an expired
 * 13-15 case goes to a moderator rather than closing (checkAgeReviewDeadlines).
 */
export function ageReviewRestrictionNotice(band: AgeBand, deadlineAt: string | null): SuspensionNotice & { note: string } {
  const by = deadlineText(deadlineAt);
  let note: string;
  switch (band) {
    case 'age_13_15':
      note = "We got a report that you may be under 16. To keep using Divine, open the Divine app and follow the steps there to confirm you're 16 or older, or to have a parent or guardian approve your account. "
        + (by ? `Please do this by ${by}.` : 'Please do this soon.');
      break;
    case 'under_13':
      note = "We got a report that you may be under 13. Divine isn't available to children under 13. "
        + (by
          ? `If you're 13 or older, contact Divine support by ${by}. If we don't hear from you by then, the account will be closed.`
          : "If you're 13 or older, contact Divine support. If we don't hear from you, the account will be closed.");
      break;
    case 'age_16_plus_claimed':
      note = `We got a report that you may be under 16. Please contact Divine support${by ? ` by ${by}` : ''} to confirm your age.`;
      break;
  }
  return { reason: 'other', note };
}
