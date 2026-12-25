import { describe, it, expect } from 'vitest';
import { AUTO_HIDE_ACTIONS } from './autohide';
import {
  REOPENED_ACTION,
  VERSION_DECISIONS_COUNT_BEFORE,
  handlingByTarget,
  handlingKeyOf,
  versionPairsOf,
  versionedHandling,
  versionedHandlingKey,
  isHumanHandling,
  reportStatus,
  reportTime,
  type HandlingRow,
} from './handling';

const MODERATOR = '7e'.repeat(32);
const TARGET = 'a1'.repeat(32);
const KEY = `event:${TARGET}`;

function row(action: string, at: number | null, extra: Partial<HandlingRow> = {}): HandlingRow {
  return { target_type: 'event', target_id: TARGET, action, moderator_pubkey: MODERATOR, at, ...extra };
}

describe('isHumanHandling', () => {
  it('is true for a moderator decision, including a reversal with no moderator', () => {
    expect(isHumanHandling({ action: 'ban_pubkey', moderator_pubkey: MODERATOR })).toBe(true);
    expect(isHumanHandling({ action: 'unban_pubkey', moderator_pubkey: null })).toBe(true);
  });

  it.each([...AUTO_HIDE_ACTIONS])('is false for the auto-hide action %s', action => {
    expect(isHumanHandling({ action, moderator_pubkey: MODERATOR })).toBe(false);
    expect(isHumanHandling({ action, moderator_pubkey: 'auto' })).toBe(false);
  });

  it('is false for an automated row and for a reopen', () => {
    expect(isHumanHandling({ action: 'age_review_case_created', moderator_pubkey: 'auto' })).toBe(false);
    expect(isHumanHandling({ action: REOPENED_ACTION })).toBe(false);
  });
});

describe('handlingByTarget', () => {
  it('takes the newest of a decision and a label', () => {
    const map = handlingByTarget([row('ban_event', 100)], [{ type: 'event', value: TARGET, at: 150 }]);
    expect(map.get(KEY)?.handledAt).toBe(150);
  });

  it('ignores auto-hide and automated rows', () => {
    const map = handlingByTarget(
      [row('ban_event', 100), row('auto_hidden', 300), row('age_review_case_created', 300, { moderator_pubkey: 'auto' })],
      [],
    );
    expect(map.get(KEY)?.handledAt).toBe(100);
    expect(map.get(KEY)?.history.map(h => h.action)).toEqual(['ban_event']);
  });

  it("omits a pubkey target only the suspension timer touched, but not a person's unsuspend", () => {
    const pk = (action: string) => row(action, 300, { target_type: 'pubkey', target_id: TARGET, moderator_pubkey: null });
    expect(handlingByTarget([pk('auto_unsuspend_user')], []).has(`pubkey:${TARGET}`)).toBe(false);
    expect(handlingByTarget([pk('unsuspend_user')], []).has(`pubkey:${TARGET}`)).toBe(true);
  });

  it('omits a target that only automatic entries touched', () => {
    expect(handlingByTarget([row('auto_hidden', 300)], []).has(KEY)).toBe(false);
  });

  it('omits a target a reopen came after', () => {
    expect(handlingByTarget([row('ban_event', 100), row(REOPENED_ACTION, 200)], []).has(KEY)).toBe(false);
  });

  it('omits a target whose label is older than its reopen', () => {
    const map = handlingByTarget([row(REOPENED_ACTION, 200)], [{ type: 'event', value: TARGET, at: 150 }]);
    expect(map.has(KEY)).toBe(false);
  });

  it('counts handling after a reopen', () => {
    const map = handlingByTarget([row('ban_event', 100), row(REOPENED_ACTION, 200), row('ban_event', 250)], []);
    expect(map.get(KEY)?.handledAt).toBe(250);
  });

  it('marks an undated human row handled for good', () => {
    expect(handlingByTarget([row('ban_event', null)], []).get(KEY)).toEqual({
      handledAt: null,
      history: [{ action: 'ban_event', at: null }],
    });
  });

  it('lets a later dated row win over an undated one', () => {
    const map = handlingByTarget([row('ban_event', null), row('ban_event', 120)], []);
    expect(map.get(KEY)?.handledAt).toBe(120);
  });

  it('lets a reopen supersede an undated row', () => {
    expect(handlingByTarget([row('ban_event', null), row(REOPENED_ACTION, 200)], []).has(KEY)).toBe(false);
  });

  it('ignores media rows', () => {
    const map = handlingByTarget([row('ban_media', 100, { target_type: 'media' })], []);
    expect(map.size).toBe(0);
  });

  it('keys targets exactly as stored', () => {
    const upper = 'A1'.repeat(32);
    const map = handlingByTarget([row('ban_event', 100, { target_id: upper })], []);
    expect(map.has(`event:${upper}`)).toBe(true);
    expect(map.has(KEY)).toBe(false);
  });

  it('keeps a label on a pubkey separate from an event with the same value', () => {
    const map = handlingByTarget([], [{ type: 'pubkey', value: TARGET, at: 10 }]);
    expect(map.get(`pubkey:${TARGET}`)?.handledAt).toBe(10);
    expect(map.has(KEY)).toBe(false);
  });

  it('lists history newest first with labels and reopens, undated last', () => {
    const map = handlingByTarget(
      [row('ban_event', 100), row(REOPENED_ACTION, 200), row('unban_event', 250), row('ban_event', null)],
      [{ type: 'event', value: TARGET, at: 150 }],
    );
    expect(map.get(KEY)?.history).toEqual([
      { action: 'unban_event', at: 250 },
      { action: REOPENED_ACTION, at: 200 },
      { action: 'resolution_label', at: 150 },
      { action: 'ban_event', at: 100 },
      { action: 'ban_event', at: null },
    ]);
  });

  // Rows arrive in the order they were written (getHandlingRows reads by id),
  // and decisions are dated to the second, so a later row in the same second
  // is the newer one.
  it('lists rows in the same second newest first, by the order they were written', () => {
    const map = handlingByTarget([row('reviewed', 100), row('delete_event', 100)], []);
    expect(map.get(KEY)?.history).toEqual([
      { action: 'delete_event', at: 100 },
      { action: 'reviewed', at: 100 },
    ]);
  });

  // Dismissing a report publishes its resolution label first, then logs the
  // decision, so a label in the same second as a row is the older entry.
  it('lists a resolution label after a decision row in the same second', () => {
    const map = handlingByTarget([row('false-positive', 100)], [{ type: 'event', value: TARGET, at: 100 }]);
    expect(map.get(KEY)?.history).toEqual([
      { action: 'false-positive', at: 100 },
      { action: 'resolution_label', at: 100 },
    ]);
  });
});

describe('reportTime', () => {
  it('prefers the arrival time over created_at', () => {
    expect(reportTime({ id: 'r1', created_at: 100 }, new Map([['r1', 500]]))).toBe(500);
  });

  it('falls back to created_at', () => {
    expect(reportTime({ id: 'r1', created_at: 100 }, new Map())).toBe(100);
  });
});

describe('reportStatus', () => {
  it('is new with no entry', () => {
    expect(reportStatus(50, undefined)).toBe('new');
  });

  it('is handled when handling is undated', () => {
    expect(reportStatus(50, { handledAt: null, history: [] })).toBe('handled');
  });

  it('is handled when handled after the report arrived', () => {
    expect(reportStatus(99, { handledAt: 100, history: [] })).toBe('handled');
  });

  it('treats the same second as new, so handling is never presumed to cover it', () => {
    expect(reportStatus(100, { handledAt: 100, history: [] })).toBe('handled_before');
  });

  it('is handled_before when the report arrived after handling', () => {
    expect(reportStatus(101, { handledAt: 100, history: [] })).toBe('handled_before');
  });
});

const ADDR = `30005:${'ab'.repeat(32)}:show`, AKEY = `address:${ADDR}`;
const V1 = 'e1'.repeat(32), V2 = 'e2'.repeat(32);
const arow = (action: string, at: number | null) => row(action, at, { target_type: 'address', target_id: ADDR });
const vrow = (id: string, action: string, at: number | null) => row(action, at, { target_id: id });
const pair = (v: string) => ({ groupKey: AKEY, versionKey: `event:${v}` });

describe('address handling', () => {
  // The cutoff must not be later than the deploy that ships it, and no
  // deploy can come before the commit that sets it. A cutoff in the future
  // would let version actions taken after the deploy still handle items.
  it('keeps the version-decision cutoff from being in the future', () => {
    expect(VERSION_DECISIONS_COUNT_BEFORE).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });

  it('handlingByTarget keys a decision on a list address', () => {
    expect(handlingByTarget([arow('reviewed', 100)], []).get(AKEY)?.handledAt).toBe(100);
  });
  describe('versionedHandling', () => {
    it("counts the address's decisions and the version's own, newest wins", () => {
      const m = versionedHandling([vrow(V1, 'ban_event', 100), arow('reviewed', 150)], [], [pair(V1)]);
      expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBe(150);
    });
    it("counts the version's own decision alone", () => {
      const m = versionedHandling([vrow(V1, 'ban_event', 100)], [], [pair(V1)]);
      expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBe(100);
    });
    it("does not count another version's decision", () => {
      const m = versionedHandling([vrow(V1, 'ban_event', 100)], [], [pair(V2)]);
      expect(m.get(versionedHandlingKey(pair(V2)))).toBeUndefined();
    });
    it('lets a reopen on the address cancel an older decision on the version', () => {
      const m = versionedHandling([vrow(V1, 'ban_event', 100), arow(REOPENED_ACTION, 200)], [], [pair(V1)]);
      expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
    });
    // A reopen on a version fences only what the item inherits from that
    // version; the address's own decisions are the list's, and stand.
    it('leaves an older decision on the address standing after a reopen on the version', () => {
      const m = versionedHandling([arow('reviewed', 100), vrow(V1, REOPENED_ACTION, 200)], [], [pair(V1)]);
      expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBe(100);
    });
    it("lets a reopen on the version end the version's own older decision", () => {
      const m = versionedHandling([vrow(V1, 'ban_event', 100), vrow(V1, REOPENED_ACTION, 200)], [], [pair(V1)]);
      expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
    });
    it('lets a reopen on the address supersede an undated human row on the version', () => {
      const undated = versionedHandling([vrow(V1, 'ban_event', null)], [], [pair(V1)]);
      expect(undated.get(versionedHandlingKey(pair(V1)))?.handledAt).toBeNull();
      const m = versionedHandling([vrow(V1, 'ban_event', null), arow(REOPENED_ACTION, 200)], [], [pair(V1)]);
      expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
    });
    // Option B: inside a list item a version's own actions act on that version
    // only. Version rows from before the address grouping keep their effect;
    // later ones are event history and never handle the list's item.
    describe('a version decision written once the address grouping began', () => {
      const LATER = VERSION_DECISIONS_COUNT_BEFORE + 100;
      it.each(['ban_event', 'delete_event', 'delete_event_permanent', 'delete_event_and_media', 'delete_event_and_media_partial', 'restore_event', 'block_media'])(
        'does not count %s on the version',
        (action) => {
          const m = versionedHandling([vrow(V1, action, LATER)], [], [pair(V1)]);
          expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
        },
      );
      it('does not count one written at the cutoff itself', () => {
        const m = versionedHandling([vrow(V1, 'ban_event', VERSION_DECISIONS_COUNT_BEFORE)], [], [pair(V1)]);
        expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
      });
      it('still counts one written just before it', () => {
        const at = VERSION_DECISIONS_COUNT_BEFORE - 1;
        const m = versionedHandling([vrow(V1, 'ban_event', at)], [], [pair(V1)]);
        expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBe(at);
      });
      it("counts the version's older label when a newer one lands after the cutoff", () => {
        const m = versionedHandling([], [{ type: 'event', value: V1, at: LATER, listAt: 120 }], [pair(V1)]);
        const entry = m.get(versionedHandlingKey(pair(V1)));
        expect(entry?.handledAt).toBe(120);
        expect(entry?.history).toEqual([{ action: 'resolution_label', at: 120 }]);
      });
      // A worker built with a later cutoff can send a listAt past this build's
      // cutoff; this build's cutoff still decides.
      it('ignores a listAt at or after the cutoff', () => {
        const atCutoff = versionedHandling([], [{ type: 'event', value: V1, at: LATER + 10, listAt: VERSION_DECISIONS_COUNT_BEFORE }], [pair(V1)]);
        expect(atCutoff.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
        const later = versionedHandling([], [{ type: 'event', value: V1, at: LATER + 10, listAt: LATER }], [pair(V1)]);
        expect(later.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
      });
      it('reads a plain event report by the newest label, not listAt', () => {
        const m = handlingByTarget([], [{ type: 'event', value: V1, at: LATER, listAt: 120 }]);
        expect(m.get(`event:${V1}`)?.handledAt).toBe(LATER);
      });
      // A reopen the old frontend wrote on the version between the cutoff and
      // the deploy still ends the handling the item inherits from the version.
      it("still counts a reopen on the version as ending the version's older handling", () => {
        const m = versionedHandling([vrow(V1, 'ban_event', 100), vrow(V1, REOPENED_ACTION, LATER)], [], [pair(V1)]);
        expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
      });
      it("still counts a reopen on the version as ending the version's older label", () => {
        const m = versionedHandling([vrow(V1, REOPENED_ACTION, LATER)], [{ type: 'event', value: V1, at: 120 }], [pair(V1)]);
        expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
      });
      it("still counts a reopen on the version as ending the version's undated handling", () => {
        const m = versionedHandling([vrow(V1, 'ban_event', null), vrow(V1, REOPENED_ACTION, LATER)], [], [pair(V1)]);
        expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
      });
      it('leaves the address decisions standing after a later reopen on the version', () => {
        const m = versionedHandling(
          [vrow(V1, 'ban_event', 50), arow('reviewed', 100), arow('dismissed', LATER + 5), vrow(V1, REOPENED_ACTION, LATER + 10)],
          [],
          [pair(V1)],
        );
        expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBe(LATER + 5);
      });
      it('leaves an undated address decision standing after a reopen on the version', () => {
        const m = versionedHandling([arow('reviewed', null), vrow(V1, REOPENED_ACTION, LATER)], [], [pair(V1)]);
        expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBeNull();
      });
      it('lists the reopen on the version in the history', () => {
        const m = versionedHandling([arow('reviewed', 100), vrow(V1, REOPENED_ACTION, LATER)], [], [pair(V1)]);
        expect(m.get(versionedHandlingKey(pair(V1)))?.history).toEqual([
          { action: REOPENED_ACTION, at: LATER },
          { action: 'reviewed', at: 100 },
        ]);
      });
      it("does not count a later resolution label on the version", () => {
        const m = versionedHandling([], [{ type: 'event', value: V1, at: LATER }], [pair(V1)]);
        expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
      });
      it("still counts the address's own decision", () => {
        const m = versionedHandling([vrow(V1, 'ban_event', LATER), arow('reviewed', LATER + 5)], [], [pair(V1)]);
        expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBe(LATER + 5);
      });
      it('leaves a plain event report on the same event handled by it', () => {
        const m = handlingByTarget([vrow(V1, 'ban_event', LATER)], []);
        expect(m.get(`event:${V1}`)?.handledAt).toBe(LATER);
      });
    });

    it('counts a resolution label on the version', () => {
      const m = versionedHandling([], [{ type: 'event', value: V1, at: 120 }], [pair(V1)]);
      expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBe(120);
    });
  });
  it('handlingKeyOf picks the versioned key, the address key, or the event key', () => {
    const a = ['a', ADDR];
    expect(handlingKeyOf({ tags: [['e', V1], a] })).toBe(versionedHandlingKey(pair(V1)));
    expect(handlingKeyOf({ tags: [a] })).toBe(AKEY);
    expect(handlingKeyOf({ tags: [['e', V1]] })).toBe(`event:${V1}`);
  });
  it('versionPairsOf deduplicates and skips reports with no pair', () => {
    const a = ['a', ADDR];
    const pairs = versionPairsOf([{ tags: [['e', V1], a] }, { tags: [a, ['e', V1]] }, { tags: [['e', V2]] }, { tags: [a] }]);
    expect(pairs).toEqual([pair(V1)]);
  });
});

// Age-review decisions answer only the account's under-16 reports, which the
// screen applies itself (src/lib/reportResolution.ts). As handling they would
// answer every report on the account, CSAM included.
describe('age-review decisions are not handling in themselves', () => {
  it.each(['age_review_restricted', 'age_review_cleared', 'age_review_denied'])('does not count %s as handling', (action) => {
    expect(isHumanHandling({ action, moderator_pubkey: 'c'.repeat(64) })).toBe(false);
    const map = handlingByTarget([{ target_type: 'pubkey', target_id: 'a'.repeat(64), action, moderator_pubkey: null, at: 200 }], []);
    expect(map.has(`pubkey:${'a'.repeat(64)}`)).toBe(false);
  });
});
