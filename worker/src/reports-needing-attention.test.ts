import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  getReportsForTarget, handledBeforeByLastAction, handlingFor, isResolvedForReview, selectReportsNeedingAttention,
  type RelayReport, type ResolutionKeys,
} from './reports-needing-attention';
import { VERSION_DECISIONS_COUNT_BEFORE, handlingByTarget, type HandlingEntry, type HandlingRow } from '../../shared/handling';

const report = (id: string, tags: string[][], createdAt = 1): RelayReport => ({ id, created_at: createdAt, tags });
const E1 = '1'.repeat(64);
const E2 = '2'.repeat(64);
const P1 = 'a'.repeat(64);

// A person handled each key at `at` (default 100). The reports above default
// to created_at 1, so they are handled unless a test says otherwise.
function handled(keys: string[], at = 100): Map<string, HandlingEntry> {
  return new Map(keys.map(key => [key, { handledAt: at, history: [{ action: 'reviewed', at }] }]));
}
const MOD = 'f'.repeat(64);
const row = (targetId: string, action: string, at: number | null, moderator: string | null = MOD): HandlingRow => ({
  target_type: 'event', target_id: targetId, action, moderator_pubkey: moderator, at,
});

describe('selectReportsNeedingAttention', () => {
  it('keeps unresolved reports and drops handled ones, counting targets', () => {
    const result = selectReportsNeedingAttention(
      [report('r1', [['e', E1]]), report('r2', [['e', E2]]), report('r3', [['p', P1]])],
      handled([`event:${E2}`]),
      new Set(),
    );
    expect(result.events.map(r => r.id)).toEqual(['r1', 'r3']);
    expect(result.counts).toEqual({ targets: 2, resolved: 1, handled_before: 0 });
    expect(result.handledBefore).toEqual([]);
  });

  it('drops a report naming its target in uppercase hex once that target is handled', () => {
    // getReportTarget keys both reports lowercase (#315).
    const lower = 'ab'.repeat(32);
    const result = selectReportsNeedingAttention(
      [report('r1', [['e', lower.toUpperCase()]]), report('r2', [['e', lower]])],
      handled([`event:${lower}`]),
      new Set(),
    );
    expect(result.events).toEqual([]);
    expect(result.counts).toEqual({ targets: 0, resolved: 1, handled_before: 0 });
  });

  it('keeps a handled target that is still pending review', () => {
    // A target can be handled (it has a decision) yet still pending human
    // review. Needs-attention must keep it in the union, or the
    // pending-review badge counts a target the list can never show.
    const result = selectReportsNeedingAttention(
      [report('r1', [['e', E1]])],
      handled([`event:${E1}`]),
      new Set([`event:${E1}`]),
    );
    expect(result.events.map(r => r.id)).toEqual(['r1']);
    expect(result.counts).toEqual({ targets: 1, resolved: 0, handled_before: 0 });
  });

  it('keeps every report for a target but counts the target once', () => {
    const result = selectReportsNeedingAttention(
      [report('r1', [['e', E1]]), report('r2', [['e', E1]]), report('r3', [['e', E2]]), report('r4', [['e', E2]])],
      handled([`event:${E2}`]),
      new Set(),
    );
    expect(result.events.map(r => r.id)).toEqual(['r1', 'r2']);
    expect(result.counts).toEqual({ targets: 1, resolved: 1, handled_before: 0 });
  });

  it('keeps a report that names no usable target, and does not count it as a target', () => {
    // A report naming no usable target can never be resolved by key, so it
    // must stay in needs-attention; the client keeps these too.
    const result = selectReportsNeedingAttention(
      [report('r1', [['x', 'y']]), { id: 'r2', created_at: 1 } as unknown as RelayReport],
      new Map(),
      new Set(),
    );
    expect(result.events.map(r => r.id)).toEqual(['r1', 'r2']);
    expect(result.counts.targets).toBe(0);
  });

  it('keeps a target only the worker resolved: with no handling, its reports stay', () => {
    const result = selectReportsNeedingAttention(
      [report('r1', [['p', P1]]), report('r2', [['p', P1]]), report('r3', [['e', E1]]), report('r4', [['e', E2]])],
      handled([`event:${E2}`]),
      new Set(),
    );
    expect(result.events.map(r => r.id)).toEqual(['r1', 'r2', 'r3']);
    expect(result.counts).toEqual({ targets: 2, resolved: 1, handled_before: 0 });
  });

  it('treats a valueless e tag as the event:undefined key, exactly as the client does', () => {
    const result = selectReportsNeedingAttention(
      [report('r1', [['e']])],
      handled(['event:undefined']),
      new Set(),
    );
    expect(result.events).toEqual([]);
    expect(result.counts.resolved).toBe(1);
  });

  describe('the handled-before rule (#324)', () => {
    it('drops a report that arrived before the target was handled', () => {
      const result = selectReportsNeedingAttention([report('r1', [['e', E1]], 50)], handled([`event:${E1}`], 100), new Set());
      expect(result.events).toEqual([]);
      expect(result.handledBefore).toEqual([]);
      expect(result.counts).toEqual({ targets: 0, resolved: 1, handled_before: 0 });
    });

    it('keeps a report filed after the handling, and lists its target as handled before', () => {
      const result = selectReportsNeedingAttention([report('r1', [['e', E1]], 150)], handled([`event:${E1}`], 100), new Set());
      expect(result.events.map(r => r.id)).toEqual(['r1']);
      expect(result.handledBefore).toEqual([`event:${E1}`]);
      expect(result.counts).toEqual({ targets: 1, resolved: 0, handled_before: 1 });
    });

    it('keeps a report filed in the same second as the handling: only strictly before is handled', () => {
      const result = selectReportsNeedingAttention([report('r1', [['e', E1]], 100)], handled([`event:${E1}`], 100), new Set());
      expect(result.events.map(r => r.id)).toEqual(['r1']);
      expect(result.handledBefore).toEqual([`event:${E1}`]);
    });

    it('compares by arrival when it is known, not by the time the reporter stamped', () => {
      // Stamped after the handling, but the watcher saw it arrive before.
      const early = selectReportsNeedingAttention(
        [report('r1', [['e', E1]], 150)], handled([`event:${E1}`], 100), new Set(), new Map([['r1', 90]]),
      );
      expect(early.events).toEqual([]);
      expect(early.handledBefore).toEqual([]);
      // And the other way: stamped before, arrived after. A backdated report
      // must not hide itself.
      const late = selectReportsNeedingAttention(
        [report('r2', [['e', E1]], 50)], handled([`event:${E1}`], 100), new Set(), new Map([['r2', 120]]),
      );
      expect(late.events.map(e => e.id)).toEqual(['r2']);
      expect(late.handledBefore).toEqual([`event:${E1}`]);
    });

    it('drops the older reports of a target, keeps its newer ones, and counts it only as handled before', () => {
      const result = selectReportsNeedingAttention(
        [report('old', [['e', E1]], 50), report('new', [['e', E1]], 150)],
        handled([`event:${E1}`], 100),
        new Set(),
      );
      expect(result.events.map(r => r.id)).toEqual(['new']);
      // resolved counts targets whose reports are ALL handled; this one is not.
      expect(result.counts).toEqual({ targets: 1, resolved: 0, handled_before: 1 });
    });

    it('keeps every report on a target only an automated row touched, and does not call it handled before', () => {
      const handling = handlingByTarget([row(E1, 'age_review_case_created', 100, 'auto')], []);
      const result = selectReportsNeedingAttention([report('r1', [['e', E1]], 50), report('r2', [['e', E1]], 150)], handling, new Set());
      expect(result.events.map(r => r.id)).toEqual(['r1', 'r2']);
      expect(result.handledBefore).toEqual([]);
      expect(result.counts).toEqual({ targets: 1, resolved: 0, handled_before: 0 });
    });

    it('treats a report as new again once the target was reopened after the handling', () => {
      const handling = handlingByTarget([row(E1, 'reviewed', 100), row(E1, 'reopened', 200)], []);
      const result = selectReportsNeedingAttention([report('r1', [['e', E1]], 150)], handling, new Set());
      expect(result.events.map(r => r.id)).toEqual(['r1']);
      expect(result.handledBefore).toEqual([]);
      expect(result.counts.handled_before).toBe(0);
    });

    it('keeps reports on a target handled by an undated decision dropped, whatever their time', () => {
      const handling = handlingByTarget([row(E1, 'reviewed', null)], []);
      const result = selectReportsNeedingAttention([report('r1', [['e', E1]], 9_999_999_999)], handling, new Set());
      expect(result.events).toEqual([]);
      expect(result.counts).toEqual({ targets: 0, resolved: 1, handled_before: 0 });
    });

    it('keeps a pending-review target whatever its handling, and still marks a newer report on it', () => {
      const result = selectReportsNeedingAttention(
        [report('r1', [['e', E1]], 50), report('r2', [['e', E2]], 150)],
        handled([`event:${E1}`, `event:${E2}`], 100),
        new Set([`event:${E1}`, `event:${E2}`]),
      );
      expect(result.events.map(r => r.id)).toEqual(['r1', 'r2']);
      expect(result.handledBefore).toEqual([`event:${E2}`]);
      expect(result.counts).toEqual({ targets: 2, resolved: 0, handled_before: 1 });
    });
  });
});

describe('isResolvedForReview', () => {
  // The complement invariant selectReportsNeedingAttention and
  // getResolvedReportsPage both rest on: a report is in resolved history only
  // when it is handled AND its target is not still pending review.
  it('is true only for a handled report on a target not pending review', () => {
    const pendingReview = new Set([`event:${E2}`]);

    expect(isResolvedForReview('handled', `event:${E1}`, pendingReview)).toBe(true);
    expect(isResolvedForReview('handled_before', `event:${E1}`, pendingReview)).toBe(false);
    expect(isResolvedForReview('new', `event:${E1}`, pendingReview)).toBe(false);
    // Handled but still pending review.
    expect(isResolvedForReview('handled', `event:${E2}`, pendingReview)).toBe(false);
  });

  it("ignores a list report's own e tag: the reporter's word does not make a group pending", () => {
    const pendingReview = new Set([`event:${E2}`]);
    const ADDR_KEY = `address:30005:${'ab'.repeat(32)}:show`;
    expect(isResolvedForReview('handled', ADDR_KEY, pendingReview)).toBe(true);
  });
});

describe('handledBeforeByLastAction', () => {
  // The brigading watch (spec decision 6): how often items come back, by the
  // call that last cleared them.
  it('counts handled-before targets by the newest handling that is not a reopen', () => {
    const handling = handlingByTarget(
      [
        row(E1, 'dismissed', 100),
        row(E2, 'reviewed', 100), row(E2, 'reopened', 200), row(E2, 'dismissed', 300),
        { target_type: 'pubkey', target_id: P1, action: 'banned', moderator_pubkey: MOD, at: 100 },
      ],
      [],
    );
    expect(handledBeforeByLastAction([`event:${E1}`, `event:${E2}`, `pubkey:${P1}`], handling)).toEqual({
      dismissed: 2,
      banned: 1,
    });
  });

  it('names a resolution label as the call when it is the newest handling', () => {
    const handling = handlingByTarget([row(E1, 'dismissed', 100)], [{ type: 'event', value: E1, at: 120 }]);
    expect(handledBeforeByLastAction([`event:${E1}`], handling)).toEqual({ resolution_label: 1 });
  });

  it('is empty when nothing came back', () => {
    expect(handledBeforeByLastAction([], new Map())).toEqual({});
  });
});

// GET /api/reports?event= / ?pubkey=: the deep link's lookup for a target the
// feed does not carry. Its reports must be dated as the feed's are (#324).
describe('getReportsForTarget', () => {
  // A relay that answers every REQ with these events, then EOSE.
  function stubRelay(events: unknown[]) {
    class FakeWebSocket {
      private listeners = new Map<string, Array<(event: unknown) => void>>();
      constructor(_url: string) {
        setTimeout(() => this.emit('open', {}), 0);
      }
      addEventListener(type: string, listener: (event: unknown) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type)!.push(listener);
      }
      send(raw: string) {
        const [, subId] = JSON.parse(raw) as [string, string];
        setTimeout(() => {
          for (const ev of events) this.emit('message', { data: JSON.stringify(['EVENT', subId, ev]) });
          this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
        }, 0);
      }
      close() { /* no-op */ }
      private emit(type: string, event: unknown) {
        for (const handler of this.listeners.get(type) || []) handler(event);
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket as never);
  }

  // report_arrivals as a map, read through prepare/bind/batch as D1 does.
  function arrivalsDb(rows: Record<string, number>, opts: { fail?: boolean } = {}) {
    return {
      prepare: (_sql: string) => ({ bind: (...ids: string[]) => ({ ids }) }),
      batch: async (statements: Array<{ ids: string[] }>) => {
        if (opts.fail) throw new Error('D1 unavailable');
        return statements.map(({ ids }) => ({
          results: ids.filter(reportId => reportId in rows).map(reportId => ({ report_id: reportId, first_seen_at: rows[reportId] })),
        }));
      },
    } as unknown as D1Database;
  }

  const relayReport = (id: string, createdAt: number) =>
    ({ id, kind: 1984, pubkey: P1, created_at: createdAt, tags: [['e', E1]], content: '', sig: 'f'.repeat(128) });
  const R1 = '3'.repeat(64);
  const R2 = '4'.repeat(64);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("carries the arrivals of the target's reports the watcher saw, and only those", async () => {
    stubRelay([relayReport(R1, 2_000), relayReport(R2, 1_000)]);
    const { status, body } = await getReportsForTarget(
      { kinds: [1984], '#e': [E1] }, arrivalsDb({ [R1]: 900, ['5'.repeat(64)]: 50 }), 'wss://relay.example',
    );
    expect(status).toBe(200);
    expect((body.events as RelayReport[]).map(e => e.id)).toEqual([R1, R2]);
    expect(body.report_arrivals).toEqual({ [R1]: 900 });
  });

  // As on the feed and resolved history: dating every report by created_at
  // would let a backdated report read as handled before on this path alone.
  // The lookup also feeds the pane's Related Reports card, so arrivals are
  // enrichment here: a failed read answers without them, and those reports
  // compare by created_at, as from a worker that predates #324.
  it('answers without arrivals when the arrival read fails, and logs it', async () => {
    stubRelay([relayReport(R1, 2_000)]);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { status, body } = await getReportsForTarget(
      { kinds: [1984], '#e': [E1] }, arrivalsDb({}, { fail: true }), 'wss://relay.example',
    );
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect((body.events as unknown[]).length).toBe(1);
    expect(body).not.toHaveProperty('report_arrivals');
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('arrival'), expect.anything());
  });

  // The deep link tells "gone" from "still loading" with this lookup, so it
  // still answers with no database bound, and sends no arrivals.
  it('answers without a database, with no arrivals', async () => {
    stubRelay([relayReport(R1, 2_000)]);
    const { status, body } = await getReportsForTarget({ kinds: [1984], '#e': [E1] }, undefined, 'wss://relay.example');
    expect(status).toBe(200);
    expect((body.events as RelayReport[]).map(e => e.id)).toEqual([R1]);
    expect(body).not.toHaveProperty('report_arrivals');
  });
});

describe('list reports (series)', () => {
  const ADDR = `30005:${'ab'.repeat(32)}:show`;
  const V1 = 'c1'.repeat(32);
  const V2 = 'c2'.repeat(32);
  const r = (id: string, created_at: number, v: string): RelayReport => ({
    id, created_at, tags: [['e', v], ['p', 'ab'.repeat(32)], ['a', ADDR]],
  });
  const keysFrom = (rows: HandlingRow[]): ResolutionKeys => ({
    handling: handlingByTarget(rows, []), handlingRows: rows, labelTargets: [],
    pendingReview: new Set(), labelsTruncated: false,
  });
  const addressRow = (action: string, at: number): HandlingRow => ({
    target_type: 'address', target_id: ADDR, action, moderator_pubkey: MOD, at,
  });

  it('counts reports on two versions as one target', () => {
    const out = selectReportsNeedingAttention([r('1'.repeat(64), 10, V1), r('2'.repeat(64), 20, V2)], new Map(), new Set());
    expect(out.counts.targets).toBe(1);
  });

  it('drops both versions once the address is handled after them', () => {
    const keys = keysFrom([addressRow('reviewed', 100)]);
    const reports = [r('1'.repeat(64), 10, V1), r('2'.repeat(64), 20, V2)];
    expect(selectReportsNeedingAttention(reports, handlingFor(keys, reports), new Set()).events).toEqual([]);
  });

  // Option B: a version's own action, written once the address grouping
  // began, leaves the list's item in the feed. Fails if the version merge
  // counts it.
  it.each([['ban_event'], ['delete_event_permanent'], ['delete_event', 'delete_event_and_media'], ['restore_event']])(
    'keeps the item in the feed after %s on its version',
    (...actions) => {
      const at = VERSION_DECISIONS_COUNT_BEFORE + 100;
      const keys = keysFrom(actions.map(action => ({ target_type: 'event', target_id: V1, action, moderator_pubkey: MOD, at })));
      const reports = [r('1'.repeat(64), VERSION_DECISIONS_COUNT_BEFORE + 10, V1)];
      expect(selectReportsNeedingAttention(reports, handlingFor(keys, reports), new Set()).events.map(e => e.id))
        .toEqual(['1'.repeat(64)]);
    },
  );

  it('drops only the report whose own version an old decision handled', () => {
    const keys = keysFrom([{ target_type: 'event', target_id: V1, action: 'ban_event', moderator_pubkey: MOD, at: 100 }]);
    const reports = [r('1'.repeat(64), 10, V1), r('2'.repeat(64), 20, V2)];
    expect(selectReportsNeedingAttention(reports, handlingFor(keys, reports), new Set()).events.map(e => e.id))
      .toEqual(['2'.repeat(64)]);
  });

  it('lists the address as handled before when a report arrives after the handling', () => {
    const keys = keysFrom([addressRow('reviewed', 100)]);
    const reports = [r('1'.repeat(64), 150, V1)];
    const out = selectReportsNeedingAttention(reports, handlingFor(keys, reports), new Set());
    expect(out.events).toHaveLength(1);
    expect(out.handledBefore).toEqual([`address:${ADDR}`]);
    expect(out.counts.handled_before).toBe(1);
  });

  it('lets a handled list leave the feed when a report names an unrelated auto-hidden event as its version', () => {
    // The e tag is the reporter's word; nothing we hold confirms that event is a
    // version of this list. Fails if a pending auto-hide on it holds the report.
    const UNRELATED = 'f9'.repeat(32);
    const keys = keysFrom([addressRow('reviewed', 100)]);
    const reports = [r('1'.repeat(64), 10, UNRELATED), r('2'.repeat(64), 20, V2)];
    const out = selectReportsNeedingAttention(reports, handlingFor(keys, reports), new Set([`event:${UNRELATED}`]));
    expect(out.events.map(e => e.id)).toEqual([]);
  });

  it('keeps a report whose tags are malformed', () => {
    const bad = { id: '3'.repeat(64), created_at: 5, tags: [null, ['a'], ['e', V1]] as unknown as string[][] };
    const good = r('4'.repeat(64), 6, V2);
    // The valid report after the bad one is kept too: the loop goes on past it.
    expect(selectReportsNeedingAttention([bad, good], new Map(), new Set()).events.map(e => e.id))
      .toEqual(['3'.repeat(64), '4'.repeat(64)]);
  });
});
