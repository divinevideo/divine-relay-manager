import { describe, expect, it } from 'vitest';
import { noticeRequestBody, suspendNotice, type SuspendNoticeInput } from './suspend-notice';
import { END_WITHDRAWN, WITHDRAWN_REASON } from './timed-suspensions';
import type { SuspensionMessage } from '../../shared/suspension-message';

const END = '2027-01-04T12:00:00.000Z';
const DURATION = { value: 3, unit: 'days' } as const;
const MESSAGE: SuspensionMessage = { reason: 'harassment_comments', banWarning: true, note: 'An invented note.\nSecond line.' };
const REASON = 'Account suspended by moderator';

type Branch = 'dated' | 'withdraw' | 'plain';

// Every combination of the four inputs that pick the branch, with the branch worked out by hand
// from the rule: a recorded end is stated only while lifting is on; a told end is withdrawn when
// this suspend has none or lifting is off; otherwise the plain notice.
const ROWS: Array<[recorded: boolean, hasEnd: boolean, told: boolean, autoLift: boolean, branch: Branch]> = [
  [false, true, true, true, 'plain'],
  [false, true, true, false, 'plain'],
  [false, true, false, true, 'plain'],
  [false, true, false, false, 'plain'],
  [false, false, true, true, 'plain'],
  [false, false, true, false, 'plain'],
  [false, false, false, true, 'plain'],
  [false, false, false, false, 'plain'],
  [true, true, true, true, 'dated'],
  [true, true, false, true, 'dated'],
  [true, true, true, false, 'withdraw'],
  [true, true, false, false, 'plain'],
  [true, false, true, true, 'withdraw'],
  [true, false, true, false, 'withdraw'],
  [true, false, false, true, 'plain'],
  [true, false, false, false, 'plain'],
];

function input(recorded: boolean, hasEnd: boolean, told: boolean, autoLift: boolean, message?: SuspensionMessage): SuspendNoticeInput {
  return {
    endsAt: hasEnd ? END : null, recorded, endToldBefore: told, autoLift, reason: REASON, message,
    duration: hasEnd ? DURATION : null,
  };
}

describe('suspendNotice', () => {
  describe.each([['with a message', MESSAGE], ['without a message', undefined]] as const)('%s', (_label, message) => {
    it.each(ROWS)('recorded=%s end=%s told=%s lifting=%s -> %s', (recorded, hasEnd, told, autoLift, branch) => {
      const n = suspendNotice(input(recorded, hasEnd, told, autoLift, message));
      if (branch === 'dated') {
        expect(n).toEqual({
          action: 'ACCOUNT_SUSPENDED', reason: REASON, end: END, markTold: 1,
          suspension: message && { ...message, length: DURATION },
        });
      } else if (branch === 'withdraw') {
        expect(n).toEqual(message
          ? { action: 'ACCOUNT_SUSPENDED', reason: REASON, end: END_WITHDRAWN, markTold: 0, suspension: message }
          : { action: 'ACCOUNT_SUSPENSION_CHANGED', reason: WITHDRAWN_REASON, end: END_WITHDRAWN, markTold: 0 });
        expect(n.suspension ?? {}).not.toHaveProperty('length');
      } else {
        expect(n).toEqual({ action: 'ACCOUNT_SUSPENDED', reason: REASON, suspension: message });
        expect(n.end).toBeUndefined();
        expect(n.markTold).toBeUndefined();
        expect(n.suspension ?? {}).not.toHaveProperty('length');
      }
    });
  });
});

describe('noticeRequestBody', () => {
  it('carries the end as endsAt and the message with its length on the dated notice', () => {
    expect(noticeRequestBody(suspendNotice(input(true, true, false, true, MESSAGE)))).toStrictEqual({
      action: 'ACCOUNT_SUSPENDED', reason: REASON, endsAt: END, suspension: { ...MESSAGE, length: DURATION },
    });
  });

  it('carries a withdrawal as endDateWithdrawn', () => {
    expect(noticeRequestBody(suspendNotice(input(true, false, true, false, MESSAGE)))).toStrictEqual({
      action: 'ACCOUNT_SUSPENDED', reason: REASON, endDateWithdrawn: true, suspension: MESSAGE,
    });
  });

  it('carries no end fields, and no suspension when there is no message, on the plain notice', () => {
    expect(noticeRequestBody(suspendNotice(input(true, true, false, false)))).toStrictEqual({
      action: 'ACCOUNT_SUSPENDED', reason: REASON,
    });
  });
});
