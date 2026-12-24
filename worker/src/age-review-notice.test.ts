// ABOUTME: Tests the message a person gets when their account is restricted for age review.
// ABOUTME: Pins the wording for each age band, the deadline date, and the moderation-service note limit.

import { describe, it, expect } from 'vitest';
import { ageReviewRestrictionNotice } from './age-review-notice';
import { AGE_BANDS } from '../../shared/age-review';

const DEADLINE = '2027-01-09T12:00:00.000Z';

describe('ageReviewRestrictionNotice', () => {
  it('asks a 13-15 account to confirm their age or get a parent to approve, in the app, by the deadline', () => {
    expect(ageReviewRestrictionNotice('age_13_15', DEADLINE)).toEqual({
      reason: 'other',
      note: "We got a report that you may be under 16. To keep using Divine, open the Divine app and follow the steps there to confirm you're 16 or older, or to have a parent or guardian approve your account. Please do this by 9 January 2027 (UTC).",
    });
  });

  it('tells an under-13 account to contact support by the deadline or the account is closed', () => {
    expect(ageReviewRestrictionNotice('under_13', DEADLINE).note).toBe(
      "We got a report that you may be under 13. Divine isn't available to children under 13. If you're 13 or older, contact Divine support by 9 January 2027 (UTC). If we don't hear from you by then, the account will be closed.",
    );
  });

  it('asks a claimed 16+ account to confirm their age with support', () => {
    expect(ageReviewRestrictionNotice('age_16_plus_claimed', DEADLINE).note).toBe(
      'We got a report that you may be under 16. Please contact Divine support by 9 January 2027 (UTC) to confirm your age.',
    );
  });

  it('leaves the date out rather than state a wrong one when the deadline is missing or unreadable', () => {
    for (const deadline of [null, 'not a date']) {
      expect(ageReviewRestrictionNotice('age_13_15', deadline).note).toMatch(/Please do this soon\.$/);
      expect(ageReviewRestrictionNotice('under_13', deadline).note).toContain("If you're 13 or older, contact Divine support. If we don't hear from you, the account will be closed.");
      expect(ageReviewRestrictionNotice('age_16_plus_claimed', deadline).note).toBe(
        'We got a report that you may be under 16. Please contact Divine support to confirm your age.',
      );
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
