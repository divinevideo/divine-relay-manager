// worker/test/reports-needing-attention.d1.test.ts
// Real handler, real D1 (Miniflare), fake relay. The unit tests drive the pieces
// through injected inputs; this is the only place the relay filter's `limit`,
// the pager, the D1 projections and the label walk meet.
import { Miniflare } from 'miniflare';
import { getPublicKey, nip19 } from 'nostr-tools';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import worker from '../src/index';
import { REPORTS_PAGE_SIZE } from '../src/reports-filter';
import { metaStatement, readMeta, runStatements } from '../src/report-index';
import { getReportsNeedingAttention, getResolvedReportsPage } from '../src/reports-needing-attention';
import { resolutionLabelStatements, signerFingerprint, type SignedLabel } from '../src/resolution-label-index';
import { VERSION_DECISIONS_COUNT_BEFORE } from '../../shared/handling';

let mf: Miniflare;
let DB: D1Database;
// A runtime ctx always has waitUntil (surviveDisconnect registers with it).
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
  });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  await ensureSchema(DB);
});

afterAll(async () => {
  await mf?.dispose();
});

beforeEach(async () => {
  await DB.exec('DELETE FROM moderation_decisions');
  await DB.exec('DELETE FROM report_arrivals');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type RelayEvent = { id: string; pubkey?: string; created_at: number; kind: number; tags: string[][] };
type SeenFilter = { kinds?: number[]; authors?: string[]; limit?: number; until?: number; '#e'?: string[]; '#p'?: string[] };

// A relay honouring kinds, #e, #p, limit and until (inclusive) over a fixed
// corpus, recording every filter it was sent. `closeKind` makes every read of
// that kind end in CLOSED, which queryRelay reports as an unconfirmed read.
function stubRelay(corpus: RelayEvent[], opts: { closeKind?: number } = {}) {
  const filters: SeenFilter[] = [];
  const sorted = [...corpus].sort((a, b) => b.created_at - a.created_at);
  // A published event joins the corpus, as on a relay that stored it.
  const store = (event: RelayEvent) => {
    sorted.push(event);
    sorted.sort((a, b) => b.created_at - a.created_at);
  };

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
      const message = JSON.parse(raw) as unknown[];
      // A publish: store and accept it, as the relay does.
      if (message[0] === 'EVENT') {
        const published = message[1] as RelayEvent;
        store(published);
        setTimeout(() => this.emit('message', { data: JSON.stringify(['OK', published.id, true, '']) }), 0);
        return;
      }
      const [, subId, filter] = message as [string, string, SeenFilter];
      filters.push(filter);
      if (opts.closeKind !== undefined && filter.kinds?.includes(opts.closeKind)) {
        setTimeout(() => this.emit('message', { data: JSON.stringify(['CLOSED', subId, 'error: test']) }), 0);
        return;
      }
      const matches = sorted.filter(e =>
        (!filter.kinds || filter.kinds.includes(e.kind))
        && (!filter.authors || (e.pubkey !== undefined && filter.authors.includes(e.pubkey)))
        && (filter.until === undefined || e.created_at <= filter.until)
        && (!filter['#e'] || e.tags.some(t => t[0] === 'e' && filter['#e']!.includes(t[1])))
        && (!filter['#p'] || e.tags.some(t => t[0] === 'p' && filter['#p']!.includes(t[1]))));
      const page = matches.slice(0, filter.limit ?? matches.length);
      setTimeout(() => {
        for (const ev of page) this.emit('message', { data: JSON.stringify(['EVENT', subId, ev]) });
        this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
      }, 0);
    }
    close() { /* no-op */ }
    private emit(type: string, event: unknown) {
      for (const handler of this.listeners.get(type) || []) handler(event);
    }
  }
  vi.stubGlobal('WebSocket', FakeWebSocket as never);
  return filters;
}

// The worker's own key: only labels it signed count as resolutions.
const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
const LABEL_SIGNER = getPublicKey(nip19.decode(TEST_NSEC).data as Uint8Array);
const id = (n: number) => n.toString(16).padStart(64, '0');
const report = (n: number, createdAt: number, tags: string[][]): RelayEvent => ({ id: id(n), created_at: createdAt, kind: 1984, tags });
const label = (n: number, createdAt: number, target: string[], signer = LABEL_SIGNER): RelayEvent => ({
  id: id(1_000_000 + n), pubkey: signer, created_at: createdAt, kind: 1985,
  tags: [['L', 'moderation/resolution'], ['l', 'resolved', 'moderation/resolution'], target],
});

// Every decision below is dated DECIDED_AT, unless a test says otherwise. Reports
// at small created_at values (100, 99...) are older than it, so a decision
// handles them.
const DECIDED_AT = '2026-01-01 00:00:00';
const DECIDED_AT_S = 1_767_225_600;

async function decide(
  targetType: string, targetId: string, action: string, moderatorPubkey: string | null = null, createdAt = DECIDED_AT,
) {
  await DB.prepare(
    'INSERT INTO moderation_decisions (target_type, target_id, action, moderator_pubkey, created_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(targetType, targetId, action, moderatorPubkey, createdAt).run();
}

async function arrived(reportId: string, seenAt: number) {
  await DB.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind(reportId, seenAt).run();
}

function env(withDb = true, withKey = true) {
  return {
    ALLOWED_ORIGINS: 'https://app.divine.video',
    RELAY_URL: 'wss://relay.divine.video',
    ADMIN_API_KEY: 'test-admin-key',
    ...(withKey ? { NOSTR_NSEC: TEST_NSEC } : {}),
    ...(withDb ? { DB } : {}),
  } as never;
}

async function get(path: string, withDb = true, withKey = true) {
  return worker.fetch(new Request(`https://api.example${path}`, { headers: { 'X-Admin-Key': 'test-admin-key' } }), env(withDb, withKey), ctx);
}

const E = (n: number) => 'e'.repeat(63) + n.toString(16);
const P1 = 'a'.repeat(64);

describe('GET /api/reports needs-attention mode, against real D1', () => {
  it('leaves the legacy bulk read exactly as it was', async () => {
    const filters = stubRelay([report(1, 100, [['e', E(1)]])]);
    const body = await (await get('/api/reports')).json() as Record<string, unknown>;
    expect(filters).toEqual([{ kinds: [1984], limit: 200 }]);
    expect(Object.keys(body).sort()).toEqual(['events', 'success']);
  });

  // Every handled target here has no report newer than its handling, so each
  // old field keeps the value it had before the handled-before rule (#324):
  // an old Pages build reading only those sees no change.
  it('returns unresolved and pending-review targets, and drops resolved ones', async () => {
    stubRelay([
      report(1, 100, [['e', E(1)]]),        // unresolved
      report(2, 99, [['e', E(2)]]),         // resolved by a decision
      report(3, 98, [['e', E(3)]]),         // resolved by a label
      report(4, 97, [['e', E(4)]]),         // auto-hidden only: never counted as resolved
      report(5, 96, [['e', E(5)]]),         // resolved by a label AND pending review
      report(6, 95, [['p', P1]]),           // unresolved account report
      // Labelled after the reports, so the labels handle them.
      label(1, 150, ['e', E(3)]),
      label(2, 149, ['e', E(5)]),
    ]);
    await decide('event', E(2), 'reviewed');
    await decide('event', E(4), 'auto_hidden');
    await decide('event', E(5), 'auto_hidden');

    const body = await (await get('/api/reports?needs_attention=1')).json() as {
      success: boolean; events: RelayEvent[]; counts: { targets: number; resolved: number; handled_before: number };
      truncated: boolean; resolution_truncated: boolean; oldest_covered: number | null;
      handled_before: string[]; report_arrivals: Record<string, number>;
    };

    expect(body.success).toBe(true);
    expect(body.events.map(e => e.id).sort()).toEqual([id(1), id(4), id(5), id(6)].sort());
    expect(body.counts).toEqual({ targets: 4, resolved: 2, handled_before: 0 });
    expect(body.truncated).toBe(false);
    expect(body.resolution_truncated).toBe(false);
    expect(body.oldest_covered).toBe(95);
    expect(body.handled_before).toEqual([]);
    expect(body.report_arrivals).toEqual({});
  });

  describe('the handled-before rule (#324)', () => {
    // E(1)-E(4) were each handled by a person at DECIDED_AT; E(5) never was.
    async function seed() {
      stubRelay([
        report(1, DECIDED_AT_S - 100, [['e', E(1)]]),   // before the handling: handled
        report(2, DECIDED_AT_S + 100, [['e', E(2)]]),   // after: handled before
        report(3, DECIDED_AT_S + 100, [['e', E(3)]]),   // stamped after, but arrived before: handled
        report(4, DECIDED_AT_S - 100, [['e', E(4)]]),   // stamped before, but arrived after: handled before
        report(5, DECIDED_AT_S - 200, [['e', E(5)]]),   // never handled: new
      ]);
      for (const n of [1, 2, 3, 4]) await decide('event', E(n), n === 2 ? 'dismissed' : 'reviewed', 'f'.repeat(64));
      await arrived(id(3), DECIDED_AT_S - 50);
      await arrived(id(4), DECIDED_AT_S + 50);
    }

    it('keeps reports newer than the handling, by arrival when known, and lists their targets', async () => {
      await seed();

      const body = await (await get('/api/reports?needs_attention=1')).json() as {
        events: RelayEvent[]; counts: { targets: number; resolved: number; handled_before: number };
        handled_before: string[]; report_arrivals: Record<string, number>;
      };

      expect(body.events.map(e => e.id).sort()).toEqual([id(2), id(4), id(5)].sort());
      expect([...body.handled_before].sort()).toEqual([`event:${E(2)}`, `event:${E(4)}`].sort());
      expect(body.counts).toEqual({ targets: 3, resolved: 2, handled_before: 2 });
      // Only for the events returned: report 3's arrival decided its drop, but
      // the screen never sees report 3.
      expect(body.report_arrivals).toEqual({ [id(4)]: DECIDED_AT_S + 50 });
    });

    it('puts only the reports the feed drops in resolved history', async () => {
      await seed();

      const history = await (await get('/api/reports/resolved?limit=50')).json() as {
        events: RelayEvent[]; report_arrivals: Record<string, number>;
      };

      expect(history.events.map(e => e.id).sort()).toEqual([id(1), id(3)].sort());
      // Shaped as the feed's, for the returned events only: report 3 was
      // stamped after the handling but arrived before it, and the screen must
      // date it by the arrival too. Report 4's arrival is not sent: it is not
      // on this page.
      expect(history.report_arrivals).toEqual({ [id(3)]: DECIDED_AT_S - 50 });
    });

    it('logs once per build how many handled targets came back, by the call that last handled them', async () => {
      await seed();
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await get('/api/reports?needs_attention=1');

      const lines = log.mock.calls.map(args => args.join(' ')).filter(line => line.includes('[needs-attention]'));
      expect(lines).toEqual(['[needs-attention] handled before (upper bound, before relay bans): 2 targets, by last handling {"dismissed":1,"reviewed":1}']);
    });

    // A failed arrival read is a failed source (#221). Comparing every report by
    // created_at instead would drop a backdated report the watcher saw arrive
    // after the handling, with nothing to say so.
    it('fails the feed and resolved history, rather than dropping a report, when the arrival read fails', async () => {
      stubRelay([report(1, DECIDED_AT_S - 100, [['e', E(1)]])]);
      const brokenMf = new Miniflare({
        modules: true,
        script: 'export default { fetch() { return new Response("ok"); } };',
        compatibilityDate: '2024-12-01',
        compatibilityFlags: ['nodejs_compat'],
        d1Databases: ['DB'],
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const brokenDb = (await brokenMf.getD1Database('DB')) as unknown as D1Database;
        await ensureSchema(brokenDb);
        await brokenDb.prepare('INSERT INTO moderation_decisions (target_type, target_id, action, moderator_pubkey, created_at) VALUES (?, ?, ?, ?, ?)')
          .bind('event', E(1), 'reviewed', 'f'.repeat(64), DECIDED_AT).run();
        await brokenDb.exec('DROP TABLE report_arrivals');

        const feed = await getReportsNeedingAttention(brokenDb, 'wss://relay.divine.video', LABEL_SIGNER);
        expect(feed.status).toBe(502);
        expect(feed.body).not.toHaveProperty('events');

        const history = await getResolvedReportsPage(new URLSearchParams(), brokenDb, 'wss://relay.divine.video', LABEL_SIGNER);
        expect(history.status).toBe(502);
        expect(history.body).not.toHaveProperty('events');
      } finally {
        await brokenMf.dispose();
      }
    });

    it('treats a report as new again after a reopen, until a person handles the target again', async () => {
      stubRelay([report(1, DECIDED_AT_S + 100, [['e', E(1)]]), report(2, DECIDED_AT_S + 100, [['e', E(2)]])]);
      await decide('event', E(1), 'reviewed', 'f'.repeat(64), '2025-12-31 00:00:00');
      await decide('event', E(1), 'reopened', 'f'.repeat(64), DECIDED_AT);
      await decide('event', E(2), 'reviewed', 'f'.repeat(64), '2025-12-31 00:00:00');
      await decide('event', E(2), 'reopened', 'f'.repeat(64), DECIDED_AT);
      await decide('event', E(2), 'dismissed', 'f'.repeat(64), '2026-01-02 00:00:00');

      const body = await (await get('/api/reports?needs_attention=1')).json() as {
        events: RelayEvent[]; counts: { targets: number; resolved: number; handled_before: number }; handled_before: string[];
      };

      expect(body.events.map(e => e.id)).toEqual([id(1)]);
      expect(body.handled_before).toEqual([]);
      expect(body.counts).toEqual({ targets: 1, resolved: 1, handled_before: 0 });
    });
  });

  it('puts a series report in exactly one of the feed and resolved history after an address decision', async () => {
    const ADDR = `30005:${'ab'.repeat(32)}:show`;
    const V1 = 'c1'.repeat(32);
    const V2 = 'c2'.repeat(32);
    const tags = (v: string) => [['e', v], ['p', 'ab'.repeat(32)], ['a', ADDR]];
    stubRelay([
      report(1, DECIDED_AT_S - 100, tags(V1)),
      report(2, DECIDED_AT_S - 50, tags(V2)),
      report(3, DECIDED_AT_S + 100, tags(V2)),  // after the handling: handled before, stays in the feed
    ]);
    await decide('address', ADDR, 'reviewed', 'f'.repeat(64));

    const feed = await (await get('/api/reports?needs_attention=1')).json() as { events: RelayEvent[] };
    const history = await (await get('/api/reports/resolved?limit=50')).json() as { events: RelayEvent[] };

    const feedIds = feed.events.map(e => e.id).sort();
    const historyIds = history.events.map(e => e.id).sort();
    expect(feedIds).toEqual([id(3)]);
    expect(historyIds).toEqual([id(1), id(2)].sort());
    expect(feedIds.filter(i => historyIds.includes(i))).toEqual([]);
  });

  // Option B: once the address grouping began, a version's own ban leaves the
  // list's item in the feed; one from before it still handles the report.
  it("keeps a list item in the feed after a ban on its version, and drops one an older version ban handled", async () => {
    const ADDR = `30005:${'ab'.repeat(32)}:show`;
    const V1 = 'c1'.repeat(32);
    const V2 = 'c2'.repeat(32);
    const tags = (v: string) => [['e', v], ['p', 'ab'.repeat(32)], ['a', ADDR]];
    const LATER_S = VERSION_DECISIONS_COUNT_BEFORE + 3600; // after the cutoff, wherever it is set
    stubRelay([
      report(1, LATER_S - 60, tags(V1)),
      report(2, DECIDED_AT_S - 100, tags(V2)),
    ]);
    await decide('event', V1, 'ban_event', 'f'.repeat(64), new Date(LATER_S * 1000).toISOString().replace('T', ' ').slice(0, 19));
    await decide('event', V2, 'ban_event', 'f'.repeat(64)); // DECIDED_AT, before the cutoff

    const feed = await (await get('/api/reports?needs_attention=1')).json() as { events: RelayEvent[] };
    const history = await (await get('/api/reports/resolved?limit=50')).json() as { events: RelayEvent[] };

    expect(feed.events.map(e => e.id)).toEqual([id(1)]);
    expect(history.events.map(e => e.id)).toEqual([id(2)]);
  });

  // A reopen the old frontend wrote on a version between the cutoff and the
  // deploy still reopens what the item inherited from that version, and never
  // the list's own address decisions.
  it("reopens a list item on a version reopen after the cutoff, and keeps one the address handled", async () => {
    const ADDR1 = `30005:${'ab'.repeat(32)}:show`;
    const ADDR2 = `30005:${'ab'.repeat(32)}:other`;
    const V1 = 'c1'.repeat(32);
    const V2 = 'c2'.repeat(32);
    const tags = (v: string, a: string) => [['e', v], ['p', 'ab'.repeat(32)], ['a', a]];
    const LATER = new Date((VERSION_DECISIONS_COUNT_BEFORE + 3600) * 1000).toISOString().replace('T', ' ').slice(0, 19);
    stubRelay([
      report(1, DECIDED_AT_S - 100, tags(V1, ADDR1)),
      report(2, DECIDED_AT_S - 100, tags(V2, ADDR2)),
    ]);
    await decide('event', V1, 'ban_event', 'f'.repeat(64)); // DECIDED_AT, before the cutoff
    await decide('event', V1, 'reopened', 'f'.repeat(64), LATER);
    await decide('address', ADDR2, 'reviewed', 'f'.repeat(64)); // DECIDED_AT
    await decide('event', V2, 'reopened', 'f'.repeat(64), LATER);

    const feed = await (await get('/api/reports?needs_attention=1')).json() as { events: RelayEvent[] };
    const history = await (await get('/api/reports/resolved?limit=50')).json() as { events: RelayEvent[] };

    expect(feed.events.map(e => e.id)).toEqual([id(1)]);
    expect(history.events.map(e => e.id)).toEqual([id(2)]);
  });

  // A version's label from before the cutoff still handles its list item when
  // a newer label on the same version lands after the cutoff.
  it('keeps a list item handled by an old label on its version once a newer label lands', async () => {
    const ADDR = `30005:${'ab'.repeat(32)}:show`;
    const V1 = 'c1'.repeat(32);
    const CUT = VERSION_DECISIONS_COUNT_BEFORE;
    stubRelay([
      report(1, CUT - 1000, [['e', V1], ['p', 'ab'.repeat(32)], ['a', ADDR]]),
      label(1, CUT - 100, ['e', V1]),
      label(2, CUT + 100, ['e', V1]),
    ]);

    const feed = await (await get('/api/reports?needs_attention=1')).json() as { events: RelayEvent[] };
    const history = await (await get('/api/reports/resolved?limit=50')).json() as { events: RelayEvent[] };

    expect(feed.events.map(e => e.id)).toEqual([]);
    expect(history.events.map(e => e.id)).toEqual([id(1)]);
  });

  it('does not hold a handled list in the feed for an unrelated auto-hidden event a report names as its version', async () => {
    // The e tag is the reporter's word, and nothing in D1 says the hidden event
    // is a version of this list, so its pending review must not hold the list.
    const ADDR = `30005:${'ab'.repeat(32)}:show`;
    const UNRELATED = 'f9'.repeat(32);
    const V2 = 'c2'.repeat(32);
    const tags = (v: string) => [['e', v], ['p', 'ab'.repeat(32)], ['a', ADDR]];
    stubRelay([
      report(1, DECIDED_AT_S - 100, tags(UNRELATED)),
      report(2, DECIDED_AT_S - 50, tags(V2)),
    ]);
    await decide('event', UNRELATED, 'auto_hidden', 'auto');
    await decide('address', ADDR, 'reviewed', 'f'.repeat(64));

    const feed = await (await get('/api/reports?needs_attention=1')).json() as { events: RelayEvent[] };
    const history = await (await get('/api/reports/resolved?limit=50')).json() as { events: RelayEvent[] };

    expect(feed.events.map(e => e.id)).toEqual([]);
    expect(history.events.map(e => e.id).sort()).toEqual([id(1), id(2)].sort());
  });

  // No person has handled a target only the worker has decided on, so the
  // sensitive switch must still be able to take it: the read keeps it (#332).
  it('keeps a target only the worker has decided on', async () => {
    stubRelay([
      report(1, 100, [['p', P1]]),   // an account whose only decision is the worker's age-review case
      report(2, 99, [['e', E(2)]]),  // unresolved
      report(3, 98, [['e', E(3)]]),  // the worker's row and a person's: handled
    ]);
    await decide('pubkey', P1, 'age_review_case_created', 'auto');
    await decide('event', E(3), 'age_review_case_created', 'auto');
    await decide('event', E(3), 'reviewed', 'f'.repeat(64));

    const body = await (await get('/api/reports?needs_attention=1')).json() as {
      events: RelayEvent[]; counts: { targets: number; resolved: number };
    };

    expect(body.events.map(e => e.id)).toEqual([id(1), id(2)]);
    expect(body.counts).toEqual({ targets: 2, resolved: 1, handled_before: 0 });
  });

  it('asks the relay for the page size its pager treats as full, and walks past a full page', async () => {
    const corpus = Array.from({ length: REPORTS_PAGE_SIZE + 3 }, (_, i) => report(i, 1_760_000_000 - i, [['e', E(i % 7)]]));
    const filters = stubRelay(corpus);

    const body = await (await get('/api/reports?needs_attention=1')).json() as { events: RelayEvent[] };

    const reportReads = filters.filter(f => f.kinds?.includes(1984));
    expect(reportReads[0].limit).toBe(REPORTS_PAGE_SIZE);
    expect(reportReads).toHaveLength(2);
    expect(body.events).toHaveLength(REPORTS_PAGE_SIZE + 3);
  });

  it('fails the request when a report page is unconfirmed', async () => {
    stubRelay([report(1, 100, [['e', E(1)]])], { closeKind: 1984 });
    const res = await get('/api/reports?needs_attention=1');
    expect(res.status).toBe(502);
  });

  it('fails the request when a label page is unconfirmed', async () => {
    stubRelay([report(1, 100, [['e', E(1)]])], { closeKind: 1985 });
    const res = await get('/api/reports?needs_attention=1');
    expect(res.status).toBe(502);
  });

  // Without the worker's key no label can be verified. That is a failed label
  // source, so it fails the request like one (#221) rather than answering with
  // no resolutions.
  it('fails the request when the worker signing key cannot be resolved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const filters = stubRelay([report(1, 100, [['e', E(1)]])]);
    const res = await get('/api/reports?needs_attention=1', true, false);
    expect(res.status).toBe(502);
    expect((await res.json() as { success: boolean }).success).toBe(false);
    // Fails before any relay walk or D1 read: no work for an answer that is
    // known. Let a socket opened by a late walk send before checking.
    await new Promise(r => setTimeout(r, 20));
    expect(filters).toHaveLength(0);
  });

  // The relay is asked for the worker's labels only; this also holds against a
  // relay that hands back a foreign one (the stub honours `authors`, and the
  // reducer re-checks, so the case is covered at both layers).
  it('keeps a report in the queue when its target carries a resolution label from another key', async () => {
    stubRelay([
      report(1, 100, [['e', E(1)]]),
      label(1, 150, ['e', E(1)], 'f'.repeat(64)),
    ]);
    const body = await (await get('/api/reports?needs_attention=1')).json() as { events: RelayEvent[] };
    expect(body.events.map(e => e.id)).toEqual([id(1)]);
  });

  it('refuses to answer without the database rather than returning an unfiltered set', async () => {
    stubRelay([report(1, 100, [['e', E(1)]])]);
    const res = await get('/api/reports?needs_attention=1', false);
    expect(res.status).toBe(503);
  });

  it('creates the D1 schema on a database that has never been migrated, matching handleGetResolutionState', async () => {
    stubRelay([]);
    // A separate, unmigrated D1 -- ensureSchema was never called on it, unlike
    // the shared `DB` this file's beforeAll sets up. `schemaReady` in index.ts
    // is module-level, so once any earlier test reaches ensureSchemaOnce it
    // becomes a no-op for every request after -- including one against a
    // different, unmigrated database. vi.resetModules() forces a cold isolate
    // so this only passes if THIS request is what creates the schema.
    const freshMf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } };',
      compatibilityDate: '2024-12-01',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
    });
    try {
      const freshDb = (await freshMf.getD1Database('DB')) as unknown as D1Database;
      vi.resetModules();
      const freshWorker = (await import('../src/index')).default;
      const res = await freshWorker.fetch(
        new Request('https://api.example/api/reports?needs_attention=1', {
          headers: { 'X-Admin-Key': 'test-admin-key' },
        }),
        {
          ALLOWED_ORIGINS: 'https://app.divine.video',
          RELAY_URL: 'wss://relay.divine.video',
          ADMIN_API_KEY: 'test-admin-key',
          NOSTR_NSEC: TEST_NSEC,
          DB: freshDb,
        } as never,
        ctx,
      );
      expect(res.status).toBe(200);
      const body = await res.json() as { success: boolean; events: RelayEvent[] };
      expect(body.success).toBe(true);
      expect(body.events).toEqual([]);
    } finally {
      await freshMf.dispose();
    }
  });

  it('fails the request, not with a shorter list, when the D1 resolved-targets read fails', async () => {
    stubRelay([report(1, 100, [['e', E(1)]])]);
    // A fresh, migrated D1 with its `moderation_decisions` table dropped out
    // from under it afterward, isolated from the shared `DB` so this doesn't
    // leave the suite's database broken for later tests.
    const brokenMf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } };',
      compatibilityDate: '2024-12-01',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
    });
    try {
      const brokenDb = (await brokenMf.getD1Database('DB')) as unknown as D1Database;
      await ensureSchema(brokenDb);
      await brokenDb.exec('DROP TABLE moderation_decisions');

      const { status, body } = await getReportsNeedingAttention(brokenDb, 'wss://relay.divine.video', LABEL_SIGNER);
      expect(status).not.toBe(200);
      expect((body as { success: boolean }).success).toBe(false);
      expect(body).not.toHaveProperty('events');
    } finally {
      await brokenMf.dispose();
    }
  });

  // One poll walks the decision log's non-auto-hide rows once, not twice.
  it('walks the decision log once for its handling read', async () => {
    stubRelay([report(1, 100, [['e', E(1)]])]);
    await decide('event', E(1), 'reviewed');
    const sql: string[] = [];
    const counting = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') return (query: string) => { sql.push(query); return target.prepare(query); };
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const { status } = await getReportsNeedingAttention(counting, 'wss://relay.divine.video', LABEL_SIGNER);

    expect(status).toBe(200);
    expect(sql.filter(q => /FROM moderation_decisions/.test(q) && /action NOT IN/.test(q))).toHaveLength(1);
  });

  describe('truncation flags point in the direction that failed', () => {
    it('a report walk that hits its page cap sets truncated but not resolution_truncated', async () => {
      // Page size 2, one page allowed: the first page comes back full (2 of 3),
      // so the walk stops at its cap rather than the relay running dry.
      stubRelay([
        report(1, 100, [['e', E(1)]]),
        report(2, 99, [['e', E(2)]]),
        report(3, 98, [['e', E(3)]]),
      ]);

      const { body } = await getReportsNeedingAttention(DB, 'wss://relay.divine.video', LABEL_SIGNER, {
        reportsPaging: { pageSize: 2, maxPages: 1 },
      });

      expect(body.truncated).toBe(true);
      expect(body.resolution_truncated).toBe(false);
    });

    it('a label walk that hits its page cap sets resolution_truncated but not truncated', async () => {
      // Report corpus fits in the default single page; the label corpus does
      // not fit in a one-event, one-page cap, so only the label walk stops early.
      stubRelay([
        report(1, 100, [['e', E(1)]]),
        label(1, 50, ['e', E(2)]),
        label(2, 49, ['e', E(3)]),
      ]);

      const { body } = await getReportsNeedingAttention(DB, 'wss://relay.divine.video', LABEL_SIGNER, {
        labelsPaging: { pageSize: 1, maxPages: 1 },
      });

      expect(body.truncated).toBe(false);
      expect(body.resolution_truncated).toBe(true);
    });
  });
});

// The two reads split every target between them, the worker's own decisions
// included, when those sit on either side of getHandlingRows' 1000-row chunk.
describe('needs-attention and resolved history with automated decisions across a chunk boundary', () => {
  const PA = 'a1'.repeat(32);  // the worker's row, then a person's in the next chunk: handled
  const PB = 'b2'.repeat(32);  // the worker's rows in both chunks: automation only
  const PG = 'c3'.repeat(32);  // the worker's row, and auto-hidden: pending review

  it('puts each target in exactly one of them', async () => {
    stubRelay([
      report(1, 100, [['p', PA]]),
      report(2, 99, [['p', PB]]),
      report(3, 98, [['e', E(3)]]),
      report(4, 97, [['e', E(4)]]),  // unresolved
      report(5, 96, [['p', PG]]),
    ]);
    await decide('pubkey', PA, 'age_review_case_created', 'auto');
    await decide('pubkey', PB, 'age_review_case_created', 'auto');
    await decide('event', E(3), 'reviewed', 'f'.repeat(64));
    await decide('pubkey', PG, 'age_review_case_created', 'auto');
    await DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
       INSERT INTO moderation_decisions (target_type, target_id, action, moderator_pubkey, created_at)
       SELECT 'event', printf('%064x', i + 100000), 'reviewed', NULL, '2026-01-01 00:00:00' FROM n`,
    ).run();
    await decide('pubkey', PA, 'reviewed', 'f'.repeat(64));
    await decide('pubkey', PB, 'age_review_case_created', 'auto');
    await decide('event', E(3), 'age_review_case_created', 'auto');
    await decide('pubkey', PG, 'auto_hidden', 'auto');

    // The second-chunk rows really are past the first chunk.
    const firstLate = await DB.prepare(
      "SELECT MIN(id) AS id FROM moderation_decisions WHERE target_id = ? AND action = 'reviewed'",
    ).bind(PA).first<{ id: number }>();
    expect(firstLate!.id).toBeGreaterThan(1000);

    const feed = await (await get('/api/reports?needs_attention=1')).json() as {
      events: RelayEvent[];
    };
    const history = await (await get('/api/reports/resolved?limit=50')).json() as { events: RelayEvent[]; done: boolean };

    const feedIds = feed.events.map(e => e.id).sort();
    const historyIds = history.events.map(e => e.id).sort();
    expect(feedIds).toEqual([id(2), id(4), id(5)].sort());
    expect(historyIds).toEqual([id(1), id(3)].sort());
    expect(history.done).toBe(true);
  });
});

describe('GET /api/reports single-target lookups', () => {
  it('returns every report for one account, past the old cap of 200', async () => {
    stubRelay(Array.from({ length: 250 }, (_, i) => report(i, 1_760_000_000 - i, [['p', P1]])));
    const body = await (await get(`/api/reports?pubkey=${P1}`)).json() as { events: RelayEvent[]; truncated: boolean };
    expect(body.events).toHaveLength(250);
    expect(body.truncated).toBe(false);
  });

  it('returns a resolved target, and does not need the database to do it', async () => {
    // The deep-link fallback relies on this to tell "gone" from "still loading".
    stubRelay([report(1, 100, [['e', E(1)]]), label(1, 50, ['e', E(1)])]);
    const res = await get(`/api/reports?event=${E(1)}&needs_attention=1`, false);
    const body = await res.json() as { events: RelayEvent[] };
    expect(res.status).toBe(200);
    expect(body.events.map(e => e.id)).toEqual([id(1)]);
  });

  // The deep link dates these reports as the feed does (#324), so the lookup
  // carries the same first-seen times, read the same way.
  it("carries the arrivals of the target's reports the watcher saw", async () => {
    stubRelay([report(1, 300, [['e', E(1)]]), report(2, 200, [['e', E(1)]]), report(3, 100, [['e', E(2)]])]);
    await arrived(id(1), 150);
    await arrived(id(3), 90);
    const body = await (await get(`/api/reports?event=${E(1)}`)).json() as {
      events: RelayEvent[]; report_arrivals: Record<string, number>;
    };
    expect(body.events.map(e => e.id)).toEqual([id(1), id(2)]);
    expect(body.report_arrivals).toEqual({ [id(1)]: 150 });
  });

  it('says a lookup was cut short when it stops before the relay runs out', async () => {
    // The client turns this flag into an "N+" count, and into "unavailable"
    // rather than "gone" when nothing came back. The lookup's page bounds are
    // not injectable, so stop it the cheap way: a full page sharing one second
    // leaves the cursor nowhere to go.
    stubRelay(Array.from({ length: REPORTS_PAGE_SIZE + 1 }, (_, i) => report(i, 1_760_000_000, [['p', P1]])));
    const body = await (await get(`/api/reports?pubkey=${P1}`)).json() as { events: RelayEvent[]; truncated: boolean };
    expect(body.truncated).toBe(true);
    expect(body.events).toHaveLength(REPORTS_PAGE_SIZE);
  });

  it('fails a lookup whose page is unconfirmed', async () => {
    stubRelay([report(1, 100, [['p', P1]])], { closeKind: 1984 });
    expect((await get(`/api/reports?pubkey=${P1}`)).status).toBe(502);
  });
});

describe('GET /api/reports/resolved', () => {
  it('fails the request, before any relay query, when the worker signing key cannot be resolved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const filters = stubRelay([report(1, 100, [['e', E(1)]])]);
    expect((await get('/api/reports/resolved', true, false)).status).toBe(502);
    await new Promise(r => setTimeout(r, 20));
    expect(filters).toHaveLength(0);
  });

  it('returns only reports the worker resolved, and a cursor when the page was full', async () => {
    stubRelay([
      report(1, 100, [['e', E(1)]]),   // resolved by a decision
      report(2, 99, [['e', E(2)]]),    // unresolved: belongs to the queue, not here
      report(3, 98, [['e', E(3)]]),    // resolved but pending review: the queue shows it
      report(4, 97, [['e', E(4)]]),    // resolved by a label, dated after the report
      label(1, 150, ['e', E(4)]),
    ]);
    await decide('event', E(1), 'reviewed');
    await decide('event', E(3), 'reviewed');
    await decide('event', E(3), 'auto_hidden');

    const body = await (await get('/api/reports/resolved?limit=4')).json() as {
      events: RelayEvent[]; next_cursor: number | null; done: boolean; skipped_within_second: boolean;
    };

    expect(body.events.map(e => e.id)).toEqual([id(1), id(4)]);
    expect(body.next_cursor).toBe(97);
    expect(body.done).toBe(false);
    expect(body.skipped_within_second).toBe(false);
  });

  it('leaves out a target only the worker has decided on: no person handled it', async () => {
    stubRelay([
      report(1, 100, [['p', P1]]),   // only the worker's age-review case
      report(2, 99, [['e', E(2)]]),  // a person's decision
    ]);
    await decide('pubkey', P1, 'age_review_case_created', 'auto');
    await decide('event', E(2), 'reviewed', 'f'.repeat(64));

    const body = await (await get('/api/reports/resolved?limit=50')).json() as { events: RelayEvent[] };

    expect(body.events.map(e => e.id)).toEqual([id(2)]);
  });

  it('reads the page ending at the cursor, and says done when the relay runs out', async () => {
    const filters = stubRelay([report(1, 100, [['e', E(1)]]), report(2, 90, [['e', E(2)]])]);
    await decide('event', E(2), 'reviewed');

    const body = await (await get('/api/reports/resolved?cursor=95&limit=10')).json() as {
      events: RelayEvent[]; next_cursor: number | null; done: boolean;
    };

    const reportRead = filters.find(f => f.kinds?.includes(1984))!;
    expect(reportRead).toEqual({ kinds: [1984], limit: 10, until: 95 });
    expect(body.events.map(e => e.id)).toEqual([id(2)]);
    expect(body.next_cursor).toBeNull();
    expect(body.done).toBe(true);
  });

  it('defaults to 200 per page and never reads more than 500', async () => {
    const filters = stubRelay([]);
    await get('/api/reports/resolved');
    await get('/api/reports/resolved?limit=9000');
    const reportReads = filters.filter(f => f.kinds?.includes(1984));
    expect(reportReads.map(f => f.limit)).toEqual([200, 500]);
  });

  it('steps past a second that fills a whole page, and says so', async () => {
    // An `until` cursor cannot advance inside one second: if a page fills
    // entirely within one second's events, stepping `until` to the last
    // second read would repeat it. The pager must skip past the whole
    // second instead and disclose that it did.
    stubRelay(Array.from({ length: 3 }, (_, i) => report(i, 500, [['e', E(i)]])));
    const body = await (await get('/api/reports/resolved?cursor=500&limit=3')).json() as {
      next_cursor: number | null; done: boolean; skipped_within_second: boolean;
    };
    expect(body.next_cursor).toBe(499);
    expect(body.done).toBe(false);
    expect(body.skipped_within_second).toBe(true);
  });

  it('rejects a cursor that is not a whole number of seconds', async () => {
    stubRelay([]);
    expect((await get('/api/reports/resolved?cursor=yesterday')).status).toBe(400);
  });

  it('fails without the database, and on an unconfirmed page', async () => {
    stubRelay([]);
    expect((await get('/api/reports/resolved', false)).status).toBe(503);
    stubRelay([report(1, 100, [['e', E(1)]])], { closeKind: 1984 });
    expect((await get('/api/reports/resolved')).status).toBe(502);
  });

  it('fails the request when the label page is unconfirmed', async () => {
    stubRelay([report(1, 100, [['e', E(1)]])], { closeKind: 1985 });
    expect((await get('/api/reports/resolved')).status).toBe(502);
  });

  it('fails the request, not with a shorter list, when the D1 resolved-targets read fails', async () => {
    stubRelay([report(1, 100, [['e', E(1)]])]);
    // A fresh, migrated D1 with its `moderation_decisions` table dropped out
    // from under it afterward, isolated from the shared `DB` so this doesn't
    // leave the suite's database broken for later tests.
    const brokenMf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } };',
      compatibilityDate: '2024-12-01',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
    });
    try {
      const brokenDb = (await brokenMf.getD1Database('DB')) as unknown as D1Database;
      await ensureSchema(brokenDb);
      await brokenDb.exec('DROP TABLE moderation_decisions');

      const { status, body } = await getResolvedReportsPage(new URLSearchParams(), brokenDb, 'wss://relay.divine.video', LABEL_SIGNER);
      expect(status).not.toBe(200);
      expect((body as { success: boolean }).success).toBe(false);
      expect(body).not.toHaveProperty('events');
    } finally {
      await brokenMf.dispose();
    }
  });

  it('falls back to the default page size for a zero, negative, or non-numeric limit', async () => {
    const filters = stubRelay([]);
    await get('/api/reports/resolved?limit=0');
    await get('/api/reports/resolved?limit=-5');
    await get('/api/reports/resolved?limit=abc');
    const reportReads = filters.filter(f => f.kinds?.includes(1984));
    expect(reportReads.map(f => f.limit)).toEqual([200, 200, 200]);
  });

  it('says not done and gives no cursor when a full page has no usable created_at', async () => {
    // Neither report has a numeric created_at, so nothing can anchor the next
    // cursor. That is not the same as the relay running out: `done` must stay
    // false so the screen says history could not be followed, not that it ended.
    const bad = (n: number, tags: string[][]) => ({ ...report(n, 100, tags), created_at: 'unknown' as unknown as number });
    stubRelay([bad(1, [['e', E(1)]]), bad(2, [['e', E(2)]])]);

    const body = await (await get('/api/reports/resolved?limit=2')).json() as {
      next_cursor: number | null; done: boolean;
    };

    expect(body.done).toBe(false);
    expect(body.next_cursor).toBeNull();
  });

  it('ignores a fractional created_at when choosing the next cursor', async () => {
    // A non-integer created_at must not become next_cursor, since the
    // cursor is re-sent as `cursor=<n>` and rejected by the whole-seconds check.
    stubRelay([
      report(1, 90.5, [['e', E(1)]]),
      report(2, 100, [['e', E(2)]]),
    ]);

    const body = await (await get('/api/reports/resolved?limit=2')).json() as { next_cursor: number | null };

    expect(body.next_cursor).toBe(100);
  });

  it('says done, with no cursor, when stepping back within second 0', async () => {
    // A full page all in second 0 cannot step to -1, which the whole-seconds
    // check would reject. There is nothing older than second 0, so this is the
    // end, and the skip that produced it is still reported.
    stubRelay(Array.from({ length: 3 }, (_, i) => report(i, 0, [['e', E(i)]])));

    const body = await (await get('/api/reports/resolved?cursor=0&limit=3')).json() as {
      next_cursor: number | null; done: boolean; skipped_within_second: boolean;
    };

    expect(body.next_cursor).toBeNull();
    expect(body.done).toBe(true);
    expect(body.skipped_within_second).toBe(true);
  });

  it('surfaces resolution_truncated when the label walk hits its page cap', async () => {
    stubRelay([
      report(1, 100, [['e', E(1)]]),
      label(1, 50, ['e', E(2)]),
      label(2, 49, ['e', E(3)]),
    ]);

    const { body } = await getResolvedReportsPage(
      new URLSearchParams(), DB, 'wss://relay.divine.video', LABEL_SIGNER, { pageSize: 1, maxPages: 1 },
    );

    expect((body as { resolution_truncated: boolean }).resolution_truncated).toBe(true);
  });
});

// One label source per request (LABEL_INDEX_READS). The index is chosen only with
// the flag on AND labels_certified_at set; a failed read of the chosen source
// fails the request and never falls back to the relay.
describe('label source switch (LABEL_INDEX_READS), against real D1', () => {
  const labelReqs = (filters: SeenFilter[]) => filters.filter(f => f.kinds?.includes(1985));

  const toSigned = (e: RelayEvent): SignedLabel => ({
    id: e.id, pubkey: e.pubkey!, created_at: e.created_at, kind: e.kind, tags: e.tags, content: '', sig: 'f'.repeat(128),
  });
  async function seedLabels(...events: RelayEvent[]) {
    await runStatements(DB, resolutionLabelStatements(DB, events.map(toSigned), 'backfill', 1_700_000_000));
  }
  // Certified for `signer` (the worker's key unless a test says otherwise), with
  // the row count the last complete walk recorded.
  async function certify(on: boolean, count = 0, signer = LABEL_SIGNER) {
    if (on) {
      await runStatements(DB, [
        metaStatement(DB, 'labels_certified_at', 1_700_000_000),
        metaStatement(DB, 'labels_certified_count', count),
        metaStatement(DB, 'labels_certified_signer', signerFingerprint(signer)),
        metaStatement(DB, 'labels_last_ok_at', Math.floor(Date.now() / 1000)),
      ]);
    }
  }
  // The read flag as given; the sync switch on unless a test turns it off
  // (null leaves it unset).
  async function getWith(path: string, flag: string | undefined, db: D1Database = DB, sync: string | null = 'true') {
    const e = {
      ...(env() as object), DB: db,
      ...(flag === undefined ? {} : { LABEL_INDEX_READS: flag }),
      ...(sync === null ? {} : { LABEL_INDEX_SYNC: sync }),
    } as never;
    return worker.fetch(new Request(`https://api.example${path}`, { headers: { 'X-Admin-Key': 'test-admin-key' } }), e, ctx);
  }
  // A db whose reads of one table throw, leaving schema creation alone.
  function failingReads(table: string): D1Database {
    return new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (/^\s*SELECT/i.test(sql) && sql.includes(table)) throw new Error(`${table} unavailable`);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  // A db whose inserts into one table throw.
  function failingWrites(table: string): D1Database {
    return new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (/^\s*INSERT/i.test(sql) && sql.includes(table)) throw new Error(`${table} write failed`);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  type QueueBody = {
    success: boolean; error?: string; events: RelayEvent[]; counts: unknown; label_source?: string;
    targets?: Array<{ value: string }>; truncated?: boolean; oldest_covered?: number | null;
  };

  const corpus = () => [
    report(1, 100, [['e', E(1)]]),
    report(2, 99, [['e', E(2)]]),
    report(3, 98, [['e', E(3)]]),
    report(6, 95, [['p', P1]]),
    label(1, 150, ['e', E(3)]),
  ];

  beforeEach(async () => {
    await DB.exec('DELETE FROM resolution_labels');
    await DB.exec('DELETE FROM report_index_meta');
  });

  it('with the flag off, the queue walks the relay and never reads label meta', async () => {
    const filters = stubRelay(corpus());
    await seedLabels(label(1, 150, ['e', E(3)]));
    await certify(true);
    const metaSpy = vi.spyOn(DB, 'prepare');

    const body = await (await getWith('/api/reports?needs_attention=1', 'false')).json() as QueueBody;

    expect(body.label_source).toBe('relay');
    expect(labelReqs(filters).length).toBeGreaterThan(0);
    expect(metaSpy.mock.calls.some(([sql]) => String(sql).includes('report_index_meta') && /SELECT/i.test(String(sql)))).toBe(false);
  });

  // Everything a certificate holds but labels_certified_at (a fresh last
  // complete walk included), so only that predicate keeps the queue off the copy.
  it('with the flag on but uncertified, the queue walks the relay', async () => {
    const filters = stubRelay(corpus());
    await seedLabels(label(1, 150, ['e', E(3)]));
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(LABEL_SIGNER)),
      metaStatement(DB, 'labels_last_ok_at', Math.floor(Date.now() / 1000)),
    ]);

    const body = await (await getWith('/api/reports?needs_attention=1', 'true')).json() as QueueBody;

    expect(body.label_source).toBe('relay');
    expect(labelReqs(filters).length).toBeGreaterThan(0);
  });

  it('with the read flag on but the sync switch off, every label route reads the relay', async () => {
    const filters = stubRelay(corpus());
    await seedLabels(label(1, 150, ['e', E(3)]));
    await certify(true);

    for (const sync of [null, 'false']) {
      for (const path of ['/api/reports?needs_attention=1', '/api/reports/resolved', '/api/resolution-label-targets']) {
        const before = labelReqs(filters).length;
        const body = await (await getWith(path, 'true', DB, sync)).json() as QueueBody;
        expect(body.label_source, `${path} sync=${sync}`).toBe('relay');
        expect(labelReqs(filters).length, `${path} sync=${sync}`).toBeGreaterThan(before);
      }
    }
  });

  // After a key rotation the certificate still names the old key, so every
  // label route reads the relay until a walk certifies the copy for the new key.
  it('a copy certified for another key: every label route reads the relay', async () => {
    const filters = stubRelay(corpus());
    await seedLabels(label(1, 150, ['e', E(3)]));
    await certify(true, 0, 'c'.repeat(64));

    for (const path of ['/api/reports?needs_attention=1', '/api/reports/resolved', '/api/resolution-label-targets']) {
      const before = labelReqs(filters).length;
      const res = await getWith(path, 'true');
      const body = await res.json() as QueueBody;
      expect(res.status, path).toBe(200);
      expect(body.label_source, path).toBe('relay');
      expect(labelReqs(filters).length, path).toBeGreaterThan(before);
    }
  });

  // A certificate whose last complete walk is over two hours old is not used.
  it('a stale certificate: every label route reads the relay', async () => {
    const filters = stubRelay(corpus());
    await seedLabels(label(1, 150, ['e', E(3)]));
    await certify(true, 1);
    await runStatements(DB, [metaStatement(DB, 'labels_last_ok_at', Math.floor(Date.now() / 1000) - 3 * 3600)]);

    for (const path of ['/api/reports?needs_attention=1', '/api/reports/resolved', '/api/resolution-label-targets']) {
      const before = labelReqs(filters).length;
      const body = await (await getWith(path, 'true')).json() as QueueBody;
      expect(body.label_source, path).toBe('relay');
      expect(labelReqs(filters).length, path).toBeGreaterThan(before);
    }
  });

  it('with the flag on and certified, the queue makes no relay label request', async () => {
    const filters = stubRelay(corpus());
    await seedLabels(label(1, 150, ['e', E(3)]));
    await certify(true);

    const body = await (await getWith('/api/reports?needs_attention=1', 'true')).json() as QueueBody;

    expect(body.success).toBe(true);
    expect(body.label_source).toBe('index');
    expect(labelReqs(filters)).toEqual([]);
    expect(body.events.map(e => e.id)).not.toContain(id(3));
    expect(body.events.map(e => e.id).sort()).toEqual([id(1), id(2), id(6)].sort());
  });

  it('queue from the index selects the same events as the relay path for the same corpus', async () => {
    stubRelay(corpus());
    await seedLabels(label(1, 150, ['e', E(3)]));
    await certify(true);

    const viaRelay = await (await getWith('/api/reports?needs_attention=1', 'false')).json() as QueueBody;
    const viaIndex = await (await getWith('/api/reports?needs_attention=1', 'true')).json() as QueueBody;

    expect(viaRelay.label_source).toBe('relay');
    expect(viaIndex.label_source).toBe('index');
    expect(viaIndex.events).toEqual(viaRelay.events);
    expect(viaIndex.counts).toEqual(viaRelay.counts);
  });

  // The D1 error's text stays in no response, on any of the three routes.
  it('a failed index read answers 502 without the D1 error, and does not walk the relay', async () => {
    const filters = stubRelay(corpus());
    await certify(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    for (const path of ['/api/reports?needs_attention=1', '/api/reports/resolved', '/api/resolution-label-targets']) {
      const res = await getWith(path, 'true', failingReads('resolution_labels'));
      const body = await res.json() as QueueBody;
      expect(res.status, path).toBe(502);
      expect(body.success, path).toBe(false);
      expect(body.error, path).toBe('Resolution label copy could not be read');
    }
    expect(labelReqs(filters)).toEqual([]);
  });

  // The answer names no D1 detail; the log carries the error's name only.
  it('a failed meta read with the flag on answers a generic 502', async () => {
    const filters = stubRelay(corpus());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    for (const path of ['/api/reports?needs_attention=1', '/api/reports/resolved', '/api/resolution-label-targets']) {
      const res = await getWith(path, 'true', failingReads('report_index_meta'));
      const body = await res.json() as QueueBody;
      expect(res.status, path).toBe(502);
      expect(body, path).toEqual({ success: false, error: 'Resolution label source unavailable' });
    }
    expect(labelReqs(filters)).toEqual([]);
    const logged = errors.mock.calls.flat().map(a => (a instanceof Error ? `${a.name} ${a.message}` : String(a))).join(' ');
    expect(logged).toContain('Resolving the label source failed');
    expect(logged).not.toContain('report_index_meta unavailable');
  });

  // Bad input is a 400 whatever the state of D1: the cursor is checked before
  // the label source is chosen.
  // A cursor of digits too large for an exact number would reach the relay as
  // `until: null` (Infinity in JSON).
  it('a resolved-history cursor beyond a safe integer answers 400 with no relay request', async () => {
    const filters = stubRelay(corpus());
    for (const flag of ['false', 'true']) {
      const res = await getWith(`/api/reports/resolved?cursor=${'9'.repeat(310)}`, flag);
      expect(res.status, flag).toBe(400);
      expect(await res.json(), flag).toEqual({ success: false, error: 'cursor must be a unix timestamp in seconds' });
    }
    const atLimit = await getResolvedReportsPage(
      new URLSearchParams({ cursor: String(Number.MAX_SAFE_INTEGER + 1) }), DB, 'wss://relay.divine.video', LABEL_SIGNER,
    );
    expect(atLimit.status).toBe(400);
    expect(filters).toEqual([]);
  });

  it('a bad resolved-history cursor answers 400 even when the label source cannot be read', async () => {
    stubRelay(corpus());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await getWith('/api/reports/resolved?cursor=invalid', 'true', failingReads('report_index_meta'));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: 'cursor must be a unix timestamp in seconds' });
  });

  // The copy now lacks a label the relay holds. Reading it would put that
  // label's target back in the queue, so the copy stops counting as whole until
  // the next complete reconcile walk proves it again.
  // Whatever the switches say at publish time: a certificate kept through a
  // sync-off period that missed a label would be read again, short, as soon as
  // both switches are back on (within the two-hour freshness bound).
  for (const [name, switches] of [
    ['with both switches on', { LABEL_INDEX_READS: 'true', LABEL_INDEX_SYNC: 'true' }],
    ['with both switches off, then back on', {}],
  ] as const) {
    it(`a failed label write at publish decertifies the copy ${name}, so the next queue read walks the relay`, async () => {
      const filters = stubRelay(corpus());
      await certify(true);
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const published = await worker.fetch(new Request('https://api.example/api/publish', {
        method: 'POST',
        headers: { 'X-Admin-Key': 'test-admin-key', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 1985, content: '',
          tags: [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['p', P1]],
        }),
      }), { ...(env() as object), DB: failingWrites('resolution_labels'), ...switches } as never, ctx);

      expect(published.status).toBe(200);
      expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
      const targets = await (await getWith('/api/resolution-label-targets', 'true')).json() as QueueBody;
      expect(targets.label_source).toBe('relay');
      expect(targets.targets?.map(t => t.value)).toContain(P1);
      const body = await (await getWith('/api/reports?needs_attention=1', 'true')).json() as QueueBody;
      expect(body.label_source).toBe('relay');
      expect(labelReqs(filters).length).toBeGreaterThan(0);
      // The fallback recovers the label the copy missed: the report on its
      // target counts as handled, and the rest of the queue is unchanged.
      expect(body.events.map(e => e.id)).not.toContain(id(6));
      expect(body.events.map(e => e.id).sort()).toEqual([id(1), id(2)].sort());
    });
  }

  // With both switches off the label targets route is the relay read it was
  // before: no schema step and no meta read, so a D1 that fails every call
  // cannot turn it into a 502.
  it('with both switches off, the label targets route never touches D1', async () => {
    const filters = stubRelay(corpus());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // A fresh module: ensureSchemaOnce remembers success per isolate.
    vi.resetModules();
    const fresh = (await import('../src/index')).default;
    const touched: string[] = [];
    const brokenDb = new Proxy(DB, {
      get(_target, prop) {
        touched.push(String(prop));
        return () => { throw new Error('D1 unavailable'); };
      },
    });
    const e = { ...(env() as object), DB: brokenDb, LABEL_INDEX_READS: 'false', LABEL_INDEX_SYNC: 'false' } as never;

    const res = await fresh.fetch(
      new Request('https://api.example/api/resolution-label-targets', { headers: { 'X-Admin-Key': 'test-admin-key' } }), e, ctx,
    );
    const body = await res.json() as QueueBody;

    expect(res.status).toBe(200);
    expect(body.label_source).toBe('relay');
    expect(labelReqs(filters).length).toBeGreaterThan(0);
    expect(touched).toEqual([]);
  });

  // Schema setup runs inside the same 502 boundary as choosing the source: a
  // setup failure is a label source that cannot be read, not a 500.
  it('a failed schema step answers a generic 502 on the queue and resolved reads', async () => {
    stubRelay(corpus());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // A fresh module: ensureSchemaOnce remembers success per isolate, and an
    // earlier test in this file has already run it.
    vi.resetModules();
    const fresh = (await import('../src/index')).default;
    const brokenSchema = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (/CREATE TABLE/i.test(sql)) throw new Error('schema setup failed');
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const e = { ...(env() as object), DB: brokenSchema, LABEL_INDEX_READS: 'true', LABEL_INDEX_SYNC: 'true' } as never;

    for (const path of ['/api/reports?needs_attention=1', '/api/reports/resolved']) {
      const res = await fresh.fetch(new Request(`https://api.example${path}`, { headers: { 'X-Admin-Key': 'test-admin-key' } }), e, ctx);
      const body = await res.json() as QueueBody;
      expect(res.status, path).toBe(502);
      expect(body, path).toEqual({ success: false, error: 'Resolution label source unavailable' });
    }
  });

  // A copy that holds fewer rows than its last complete walk counted, or a row
  // the read cannot use, would give a short resolved set. The read fails loudly,
  // the copy is decertified, and the next read walks the relay.
  for (const [name, setUp] of [
    ['a copy emptied after certification (table recreated)', async () => {
      await seedLabels(label(1, 150, ['e', E(3)]));
      await certify(true, 1);
      await DB.exec('DELETE FROM resolution_labels');
    }],
    ["a copy with fewer of this key's rows than it was certified with", async () => {
      await seedLabels(label(1, 150, ['e', E(3)], 'c'.repeat(64)), label(2, 151, ['e', E(2)], 'c'.repeat(64)));
      await certify(true, 2);
    }],
    ['a stored row that cannot be read', async () => {
      await seedLabels(label(1, 150, ['e', E(3)]));
      await certify(true, 1);
      await DB.exec("UPDATE resolution_labels SET event_json = '{'");
    }],
  ] as const) {
    it(`${name} answers 502, decertifies, and the next read walks the relay`, async () => {
      const filters = stubRelay(corpus());
      await setUp();
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const res = await getWith('/api/reports?needs_attention=1', 'true');
      expect(res.status).toBe(502);
      expect(((await res.json()) as QueueBody).success).toBe(false);
      expect(labelReqs(filters)).toEqual([]);
      expect((await readMeta(DB)).labels_certified_at).toBeUndefined();

      const next = await (await getWith('/api/reports?needs_attention=1', 'true')).json() as QueueBody;
      expect(next.success).toBe(true);
      expect(next.label_source).toBe('relay');
      expect(labelReqs(filters).length).toBeGreaterThan(0);
    });
  }

  // The request picks the index under this key's certificate; a walk by a
  // rotated key then lands before the read, moving the certificate (and its
  // count, here 0) to the other key. This key's rows are gone, so comparing them
  // against the other key's count would pass and answer 200 with nothing
  // resolved. The read sees the move in the same batch and fails instead.
  it('a certificate that moves to another key mid-request answers 502, not a short set', async () => {
    const filters = stubRelay(corpus());
    await certify(true, 1);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let moved = false;
    const rotatesAfterSourcePick = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (moved || !/^SELECT key, value FROM report_index_meta$/.test(sql.trim())) return stmt;
            return new Proxy(stmt, {
              get(s, p) {
                if (p === 'all') {
                  return async () => {
                    const result = await s.all();
                    moved = true;
                    await runStatements(target, [
                      metaStatement(target, 'labels_certified_signer', signerFingerprint('c'.repeat(64))),
                      metaStatement(target, 'labels_certified_count', 0),
                    ]);
                    return result;
                  };
                }
                const value = Reflect.get(s, p, s);
                return typeof value === 'function' ? value.bind(s) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const res = await getWith('/api/reports?needs_attention=1', 'true', rotatesAfterSourcePick);

    expect(moved).toBe(true);
    expect(res.status).toBe(502);
    expect(((await res.json()) as QueueBody).success).toBe(false);
    expect(labelReqs(filters)).toEqual([]);
    // The copy is whole for the key it now names: not decertified.
    expect((await readMeta(DB)).labels_certified_at).toBe(1_700_000_000);
  });

  it('label targets route serves the index under the flag with no relay request', async () => {
    const filters = stubRelay(corpus());
    await seedLabels(label(1, 150, ['e', E(3)]));
    await certify(true);

    const body = await (await getWith('/api/resolution-label-targets', 'true')).json() as QueueBody;

    expect(body.success).toBe(true);
    expect(body.label_source).toBe('index');
    expect(body.targets).toEqual([expect.objectContaining({ value: E(3) })]);
    expect(body.truncated).toBe(false);
    expect(body.oldest_covered).toBe(150);
    expect(labelReqs(filters)).toEqual([]);
  });

  it('resolved history uses the same source as the queue', async () => {
    const filters = stubRelay(corpus());
    await seedLabels(label(1, 150, ['e', E(3)]));
    await certify(true);

    const { status, body } = await getResolvedReportsPage(
      new URLSearchParams(), DB, 'wss://relay.divine.video', LABEL_SIGNER, undefined, 'index',
    );
    expect(status).toBe(200);
    expect((body.events as RelayEvent[]).map(e => e.id)).toEqual([id(3)]);
    expect(labelReqs(filters)).toEqual([]);

    const viaRoute = await (await getWith('/api/reports/resolved', 'true')).json() as QueueBody;
    expect(viaRoute.label_source).toBe('index');
    expect(viaRoute.events.map(e => e.id)).toEqual([id(3)]);
    expect(labelReqs(filters)).toEqual([]);
  });
});
