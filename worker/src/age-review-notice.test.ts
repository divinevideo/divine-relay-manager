// ABOUTME: Tests the message a person gets when their account is restricted for age review.
// ABOUTME: Pins the wording for each age band, the deadline date, and the moderation-service note limit.

import { describe, it, expect } from 'vitest';
import { ageReviewRestrictionNotice } from './age-review-notice';
import { AGE_BANDS } from '../../shared/age-review';

const DEADLINE = '2027-01-09T12:00:00.000Z';

describe('ageReviewRestrictionNotice', () => {
  // Accounts are for people 16 and older (Greenlight intake retired, #498), so
  // the only route back is confirming 16+ with support: there is no parent
  // approval to offer.
  it('asks a reported account to confirm with support that they are 16 or older, by the deadline', () => {
    expect(ageReviewRestrictionNotice('age_13_15', DEADLINE)).toEqual({
      reason: 'other',
      note: "We got a report that you may be under 16. Divine accounts are for people 16 and older. If you're 16 or older, contact Divine support at contact@divine.video by 9 January 2027 (UTC) to confirm your age.",
    });
    expect(ageReviewRestrictionNotice('age_16_plus_claimed', DEADLINE).note).toBe(
      ageReviewRestrictionNotice('age_13_15', DEADLINE).note,
    );
  });

  it('tells an under-13 account the account is closed if nobody confirms 16+ by the deadline', () => {
    expect(ageReviewRestrictionNotice('under_13', DEADLINE).note).toBe(
      "We got a report that you may be under 13. Divine accounts are for people 16 and older. If you're 16 or older, contact Divine support at contact@divine.video by 9 January 2027 (UTC). If we don't hear from you by then, the account will be closed.",
    );
  });

  it('never offers parent or guardian approval', () => {
    for (const band of AGE_BANDS) {
      expect(ageReviewRestrictionNotice(band, DEADLINE).note).not.toMatch(/parent|guardian/i);
    }
  });

  it('leaves the date out rather than state a wrong one when the deadline is missing or unreadable', () => {
    for (const deadline of [null, 'not a date']) {
      expect(ageReviewRestrictionNotice('age_13_15', deadline).note).toBe(
        "We got a report that you may be under 16. Divine accounts are for people 16 and older. If you're 16 or older, contact Divine support at contact@divine.video to confirm your age.",
      );
      expect(ageReviewRestrictionNotice('under_13', deadline).note).toContain("contact Divine support at contact@divine.video. If we don't hear from you, the account will be closed.");
      for (const band of AGE_BANDS) {
        expect(ageReviewRestrictionNotice(band, deadline).note).not.toMatch(/Invalid Date|NaN|undefined/);
      }
    }
  });

  it('keeps every note within the 500 characters moderation-service accepts', () => {
    for (const band of AGE_BANDS) {
      expect([...ageReviewRestrictionNotice(band, DEADLINE).note].length).toBeLessThanOrEqual(500);
    }
  });
});
