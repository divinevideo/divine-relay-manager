// ABOUTME: Daily report-copy cleanup against real D1: stamps served rows, marks or erases absent ones, never trusts an unconfirmed chunk.
// ABOUTME: Also covers the atomic once-a-day gate, the weekly rotation cursor, and the counts-only log line.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { ensureSchema } from '../src/db';
import { indexReports, readMeta, type SignedReport } from '../src/report-index';
import {
  claimCleanupRun,
  maybeRunReportCleanup,
  runReportCleanup,
  REPORT_CLEANUP_INTERVAL_SECONDS,
  type CleanupIo,
  type PubkeyLists,
} from '../src/report-cleanup';

const miniflareOptions = {
  modules: true,
  script: 'export default { fetch() { return new Response("ok"); } };',
  compatibilityDate: '2024-12-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
};

let mf: Miniflare;
let DB: D1Database;

beforeAll(async () => {
  mf = new Miniflare(miniflareOptions);
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => { await mf?.dispose(); });
beforeEach(async () => {
  await DB.prepare('DELETE FROM report_index').run();
  await DB.prepare('DELETE FROM report_index_refs').run();
  await DB.prepare('DELETE FROM report_index_meta').run();
});

const NOW = 10_000_000;
const DAY = 86_400;
const hex = (n: number) => n.toString(16).padStart(64, '0');
let counter = 0;
const key = generateSecretKey();

function report(sk: Uint8Array, content: string, eTag = hex(++counter + 1000), pTag = hex(counter + 2000)): SignedReport {
  return finalizeEvent(
    { kind: 1984, created_at: 1000 + counter, content, tags: [['e', eTag], ['p', pTag]] },
    sk,
  ) as unknown as SignedReport;
}

async function seed(
  ev: SignedReport,
  o: { indexedAt: number; lastSeenAt?: number | null; hiddenReason?: string | null },
) {
  await indexReports(DB, [ev], 'live', o.indexedAt);
  await DB.prepare('UPDATE report_index SET last_seen_at = ?, hidden_reason = ? WHERE report_id = ?')
    .bind(o.lastSeenAt ?? null, o.hiddenReason ?? null, ev.id).run();
}

const rowOf = (id: string) =>
  DB.prepare('SELECT * FROM report_index WHERE report_id = ?').bind(id).first<Record<string, unknown>>();
const rowidOf = async (id: string) =>
  (await DB.prepare('SELECT rowid AS r FROM report_index WHERE report_id = ?').bind(id).first<{ r: number }>())!.r;
const refsOf = async (id: string) =>
  ((await DB.prepare('SELECT ref_type, ref_value FROM report_index_refs WHERE report_id = ?').bind(id).all()).results ?? []);

const emptyLists = (): PubkeyLists => ({ banned: new Set(), suspended: new Set() });

function fakeIo(o: {
  served?: SignedReport[];
  lists?: PubkeyLists | null;
  /** Per-read answers, in order; the last repeats. Overrides `lists`. */
  listsSeq?: Array<PubkeyLists | null>;
  unconfirmedCall?: number;
  throwCall?: number;
  lookupThrows?: boolean;
}) {
  const calls: string[][] = [];
  const io: CleanupIo & { calls: string[][]; listReads: number; order: string[] } = {
    calls,
    listReads: 0,
    order: [],
    async lookup(ids) {
      if (o.lookupThrows) throw new Error('relay down');
      const i = calls.length;
      calls.push([...ids]);
      io.order.push('lookup');
      if (i === o.throwCall) throw new Error('relay down');
      return { confirmed: i !== o.unconfirmedCall, events: (o.served ?? []).filter((e) => ids.includes(e.id)) };
    },
    async readLists() {
      io.listReads += 1;
      io.order.push('lists');
      if (o.listsSeq) return o.listsSeq[Math.min(io.listReads, o.listsSeq.length) - 1];
      return o.lists === undefined ? emptyLists() : o.lists;
    },
  };
  return io;
}

describe('runReportCleanup', () => {
  it('stamps a served row and clears its hidden_reason', async () => {
    const ev = report(key, 'a');
    await seed(ev, { indexedAt: 100, hiddenReason: 'unknown' });
    const s = await runReportCleanup(DB, fakeIo({ served: [ev] }), NOW);
    const row = await rowOf(ev.id);
    expect(row?.last_seen_at).toBe(NOW);
    expect(row?.hidden_reason).toBeNull();
    expect(s.cleared).toBe(1);
  });

  it('an unconfirmed chunk changes nothing for its rows and ends the run', async () => {
    const otherKey = generateSecretKey();
    const evs = [report(key, 'u1'), report(otherKey, 'u2'), report(key, 'u3'), report(key, 'u4'), report(key, 'u5')];
    // Chunk 1 contains a returned row and an absent row that would otherwise be erased.
    for (let i = 0; i < 5; i++) {
      await seed(evs[i], { indexedAt: NOW - 50 * DAY + i * 100, hiddenReason: i === 3 ? 'unknown' : null });
    }
    const io = fakeIo({
      served: [evs[0], evs[2]],
      lists: { banned: new Set([getPublicKey(otherKey)]), suspended: new Set() },
      unconfirmedCall: 1,
    });
    const before3 = await rowOf(evs[2].id);
    const before4 = await rowOf(evs[3].id);
    const s = await runReportCleanup(DB, io, NOW, { idsPerChunk: 2 });
    expect(io.calls).toHaveLength(2);
    expect((await rowOf(evs[0].id))?.last_seen_at).toBe(NOW);
    expect((await rowOf(evs[1].id))?.hidden_reason).toBe('reporter_banned');
    expect(await rowOf(evs[2].id)).toEqual(before3);
    expect(await rowOf(evs[3].id)).toEqual(before4);
    expect(s).toMatchObject({ checked: 2, seen: 1, banned: 1, erased: 0, unconfirmedChunks: 1 });
  });

  it('a failed list read marks and erases nothing but still stamps seen rows', async () => {
    const served = report(key, 'served');
    const absent = report(key, 'absent');
    const expired = report(key, 'expired-unknown');
    await seed(served, { indexedAt: 100 });
    await seed(absent, { indexedAt: 100 });
    await seed(expired, { indexedAt: 100, lastSeenAt: NOW - 40 * DAY, hiddenReason: 'unknown' });
    const absentBefore = await rowOf(absent.id);
    const expiredBefore = await rowOf(expired.id);
    const expiredRefs = await refsOf(expired.id);
    const s = await runReportCleanup(DB, fakeIo({ served: [served], lists: null }), NOW);
    expect((await rowOf(served.id))?.last_seen_at).toBe(NOW);
    expect(await rowOf(absent.id)).toEqual(absentBefore);
    expect(await rowOf(expired.id)).toEqual(expiredBefore);
    expect(await refsOf(expired.id)).toEqual(expiredRefs);
    expect(s).toMatchObject({ unmarked: 2, erased: 0 });
  });

  it('clears the expired report and its target lookups, including when the report is indexed again', async () => {
    const shared = hex(777);
    const a = report(key, 'old', shared, hex(778));
    const b = report(key, 'kept', shared, hex(779));
    await seed(a, { indexedAt: 100, lastSeenAt: NOW - 31 * DAY, hiddenReason: 'unknown' });
    await seed(b, { indexedAt: 100 });
    await runReportCleanup(DB, fakeIo({ served: [b] }), NOW);
    const row = await rowOf(a.id);
    expect(row).toMatchObject({
      erased_at: NOW, erased_reason: 'unknown_expired', event_json: null, reporter_pubkey: '', hidden_reason: 'unknown',
      target_type: null, target_id: null,
    });
    expect(await refsOf(a.id)).toEqual([]);

    // The index row remains for deduplication, but another writer cannot restore its refs.
    await indexReports(DB, [a, b], 'live', NOW + DAY);
    expect(await rowOf(a.id)).toEqual(row);
    expect(await refsOf(a.id)).toEqual([]);

    const bRefs = await refsOf(b.id);
    expect(bRefs).toHaveLength(2);
    expect(bRefs).toContainEqual({ ref_type: 'e', ref_value: shared });
  });

  it('marks an expired row on its first miss and erases it only on the next run', async () => {
    const ev = report(key, 'unchecked');
    await seed(ev, { indexedAt: 100 });
    const first = await runReportCleanup(DB, fakeIo({}), NOW);
    expect(first).toMatchObject({ unknown: 1, erased: 0 });
    expect(await rowOf(ev.id)).toMatchObject({ hidden_reason: 'unknown', erased_at: null });
    expect((await rowOf(ev.id))?.event_json).not.toBeNull();
    const second = await runReportCleanup(DB, fakeIo({}), NOW + DAY);
    expect(second).toMatchObject({ unknown: 1, erased: 1 });
    expect(await rowOf(ev.id)).toMatchObject({ erased_at: NOW + DAY, event_json: null });
  });

  it('re-reads the lists before erasing and keeps a row whose reporter was suspended since the first read', async () => {
    const ev = report(key, 'suspended-mid-run');
    await seed(ev, { indexedAt: 100, lastSeenAt: NOW - 31 * DAY, hiddenReason: 'unknown' });
    const suspended = { banned: new Set<string>(), suspended: new Set([getPublicKey(key)]) };
    const io = fakeIo({ listsSeq: [emptyLists(), suspended] });
    const s = await runReportCleanup(DB, io, NOW);
    expect(io.order).toEqual(['lists', 'lookup', 'lists']);
    expect(s).toMatchObject({ erased: 0, suspended: 1 });
    expect(await rowOf(ev.id)).toMatchObject({ hidden_reason: 'reporter_suspended', erased_at: null });
  });

  it('erases nothing when the re-read before erasing fails', async () => {
    const ev = report(key, 'reread-fails');
    await seed(ev, { indexedAt: 100, lastSeenAt: NOW - 31 * DAY, hiddenReason: 'unknown' });
    const io = fakeIo({ listsSeq: [emptyLists(), null] });
    const s = await runReportCleanup(DB, io, NOW);
    expect(s).toMatchObject({ erased: 0, unmarked: 1 });
    expect(await rowOf(ev.id)).toMatchObject({ hidden_reason: 'unknown', erased_at: null });
  });

  it('keeps a row whose reporter is named only in the first list read, absent from the re-read', async () => {
    // The re-read only happens when the first plan erases something, so a second
    // row's reporter (banned on the first read, unbanned by the re-read) rides along.
    const otherKey = generateSecretKey();
    const erasable = report(key, 'erasable');
    const protectedRow = report(otherKey, 'unbanned-mid-run');
    for (const ev of [erasable, protectedRow]) {
      await seed(ev, { indexedAt: 100, lastSeenAt: NOW - 31 * DAY, hiddenReason: 'unknown' });
    }
    const banned = { banned: new Set([getPublicKey(otherKey)]), suspended: new Set<string>() };
    const io = fakeIo({ listsSeq: [banned, emptyLists()] });
    const s = await runReportCleanup(DB, io, NOW);
    expect(io.listReads).toBe(2);
    expect(s).toMatchObject({ erased: 1, banned: 1 });
    expect(await rowOf(erasable.id)).toMatchObject({ erased_at: NOW });
    expect(await rowOf(protectedRow.id)).toMatchObject({ hidden_reason: 'reporter_banned', erased_at: null });
  });

  it('after a failed re-read, later chunks read no lists and mark and erase nothing', async () => {
    const evs = [report(key, 'f1'), report(key, 'f2'), report(key, 'f3'), report(key, 'f4')];
    for (const ev of evs) await seed(ev, { indexedAt: 100, lastSeenAt: NOW - 31 * DAY, hiddenReason: 'unknown' });
    // Reads: the run's first, then chunk 1's re-read (fails). A retry in chunk 2 would get a readable list.
    const io = fakeIo({ listsSeq: [emptyLists(), null, emptyLists()] });
    const s = await runReportCleanup(DB, io, NOW, { minRowsPerRun: 4, idsPerChunk: 2 });
    expect(io.calls).toHaveLength(2);
    expect(io.listReads).toBe(2);
    expect(s).toMatchObject({ checked: 4, erased: 0, unmarked: 4 });
    for (const ev of evs) expect(await rowOf(ev.id)).toMatchObject({ hidden_reason: 'unknown', erased_at: null });
  });

  it('does not re-read the lists when a chunk erases nothing', async () => {
    const ev = report(key, 'fresh-absent');
    await seed(ev, { indexedAt: NOW - DAY });
    const io = fakeIo({});
    await runReportCleanup(DB, io, NOW);
    expect(io.listReads).toBe(1);
  });

  it('keeps a banned reporter row past 30 days, marked reporter_banned', async () => {
    const ev = report(key, 'banned');
    await seed(ev, { indexedAt: 100, lastSeenAt: NOW - 90 * DAY });
    const lists = { banned: new Set([getPublicKey(key)]), suspended: new Set<string>() };
    await runReportCleanup(DB, fakeIo({ lists }), NOW);
    const row = await rowOf(ev.id);
    expect(row?.hidden_reason).toBe('reporter_banned');
    expect(row?.erased_at).toBeNull();
    expect(row?.event_json).not.toBeNull();
  });

  it('never restores an erased row, even when the relay serves it', async () => {
    const ev = report(key, 'erased');
    await seed(ev, { indexedAt: 100 });
    await DB.prepare(
      "UPDATE report_index SET erased_at = 5, erased_reason = 'unknown_expired', event_json = NULL, reporter_pubkey = '', hidden_reason = 'unknown' WHERE report_id = ?",
    ).bind(ev.id).run();
    const before = await rowOf(ev.id);
    const io = fakeIo({ served: [ev] });
    await runReportCleanup(DB, io, NOW);
    expect(io.calls.flat()).not.toContain(ev.id);
    expect(await rowOf(ev.id)).toEqual(before);
  });

  it('is not rotating when live rows fit under the per-run limit', async () => {
    for (let i = 0; i < 3; i++) await seed(report(key, `f${i}`), { indexedAt: 100 + i });
    const s = await runReportCleanup(DB, fakeIo({}), NOW, { minRowsPerRun: 3 });
    expect(s).toMatchObject({ checked: 3, live: 3, rotating: false });
  });

  it('raises the per-run limit to a seventh of the live rows, rounded up', async () => {
    for (let i = 0; i < 15; i++) await seed(report(key, `w${i}`), { indexedAt: NOW });
    const io = fakeIo({});
    const s = await runReportCleanup(DB, io, NOW, { minRowsPerRun: 1, idsPerChunk: 2 });
    expect(io.calls.flat()).toHaveLength(3);
    expect(s).toMatchObject({ checked: 3, live: 15, rotating: true });
  });

  it('does not count erased rows as live or spend the limit on them', async () => {
    const erased = report(key, 'e0');
    const a = report(key, 'e1');
    const b = report(key, 'e2');
    for (const ev of [erased, a, b]) await seed(ev, { indexedAt: NOW });
    await DB.prepare("UPDATE report_index SET erased_at = 5, erased_reason = 'unknown_expired' WHERE report_id = ?").bind(erased.id).run();
    const io = fakeIo({ served: [a, b] });
    const s = await runReportCleanup(DB, io, NOW, { minRowsPerRun: 2 });
    expect(io.calls.flat()).toEqual([a.id, b.id]);
    expect(s).toMatchObject({ live: 2, rotating: false });
  });

  it('returns a zero summary without touching io when there are no rows', async () => {
    const io = fakeIo({});
    const s = await runReportCleanup(DB, io, NOW);
    expect(io.calls).toHaveLength(0);
    expect(io.listReads).toBe(0);
    expect(s).toMatchObject({ checked: 0, live: 0, rotating: false, unconfirmedChunks: 0 });
  });

  it('handles more than 98 ids in one chunk', async () => {
    const evs: SignedReport[] = [];
    for (let i = 0; i < 120; i++) {
      const ev = report(key, `big${i}`);
      evs.push(ev);
      await seed(ev, { indexedAt: 100 + i });
    }
    await runReportCleanup(DB, fakeIo({ served: evs }), NOW);
    const { results } = await DB.prepare('SELECT count(*) AS n FROM report_index WHERE last_seen_at = ?').bind(NOW).all<{ n: number }>();
    expect(results?.[0].n).toBe(120);
  });
});

describe('weekly rotation', () => {
  const quiet = () => vi.spyOn(console, 'log').mockImplementation(() => {});

  it('successive daily runs check every live row, kept rows included, none twice in a run, wrapping at the end', async () => {
    const evs: SignedReport[] = [];
    for (let i = 0; i < 7; i++) evs.push(report(key, `r${i}`));
    for (let i = 0; i < 7; i++) {
      const hiddenReason = i === 1 ? 'reporter_banned' : i === 5 ? 'reporter_suspended' : null;
      await seed(evs[i], { indexedAt: NOW - DAY, hiddenReason });
    }
    const lists = { banned: new Set([getPublicKey(key)]), suspended: new Set<string>() };
    const log = quiet();
    try {
      const perRun: string[][] = [];
      for (let day = 0; day < 3; day++) {
        const io = fakeIo({ served: [evs[0], evs[2], evs[3], evs[4], evs[6]], lists });
        const s = await maybeRunReportCleanup(DB, io, NOW + day * REPORT_CLEANUP_INTERVAL_SECONDS, { minRowsPerRun: 3, idsPerChunk: 2 });
        expect(s).toMatchObject({ checked: 3, live: 7, rotating: true });
        expect(io.calls).toHaveLength(2);
        expect(io.listReads).toBe(1);
        perRun.push(io.calls.flat());
      }
      const ids = evs.map((e) => e.id);
      expect(perRun).toEqual([
        [ids[0], ids[1], ids[2]],
        [ids[3], ids[4], ids[5]],
        [ids[6], ids[0], ids[1]],
      ]);
      for (const run of perRun) expect(new Set(run).size).toBe(run.length);
      expect(new Set(perRun.flat())).toEqual(new Set(ids));
    } finally {
      log.mockRestore();
    }
  });

  it('a wrapped run stops where it began, so no row is checked twice', async () => {
    const evs: SignedReport[] = [];
    for (let i = 0; i < 3; i++) {
      evs.push(report(key, `s${i}`));
      await seed(evs[i], { indexedAt: NOW });
    }
    await runReportCleanup(DB, fakeIo({ served: evs }), NOW, { minRowsPerRun: 2 });
    // Cursor sits after row 2. A limit of 5 over 3 live rows must check row 3,
    // wrap, check rows 1-2, and stop.
    const io = fakeIo({ served: evs });
    const s = await runReportCleanup(DB, io, NOW + DAY, { minRowsPerRun: 5, idsPerChunk: 2 });
    expect(io.calls.flat()).toEqual([evs[2].id, evs[0].id, evs[1].id]);
    expect(s).toMatchObject({ checked: 3, rotating: false });
  });

  it('skips erased rows on the wrapped part of the walk too', async () => {
    const evs: SignedReport[] = [];
    for (let i = 0; i < 3; i++) {
      evs.push(report(key, `z${i}`));
      await seed(evs[i], { indexedAt: NOW });
    }
    await runReportCleanup(DB, fakeIo({ served: evs }), NOW, { minRowsPerRun: 2 });
    await DB.prepare("UPDATE report_index SET erased_at = 5, erased_reason = 'unknown_expired' WHERE report_id = ?").bind(evs[0].id).run();
    const io = fakeIo({ served: evs });
    await runReportCleanup(DB, io, NOW + DAY, { minRowsPerRun: 5 });
    expect(io.calls.flat()).toEqual([evs[2].id, evs[1].id]);
  });

  it('stores the cursor at the last row checked', async () => {
    const evs: SignedReport[] = [];
    for (let i = 0; i < 3; i++) {
      evs.push(report(key, `c${i}`));
      await seed(evs[i], { indexedAt: NOW });
    }
    await runReportCleanup(DB, fakeIo({ served: evs }), NOW, { minRowsPerRun: 2 });
    expect((await readMeta(DB)).cleanup_cursor_rowid).toBe(await rowidOf(evs[1].id));
  });

  it.each([
    { label: 'an unconfirmed chunk', unconfirmedCall: 1 },
    { label: 'a throw', throwCall: 1 },
  ])('after $label, the next run resumes from the last committed chunk', async (failure) => {
    const evs: SignedReport[] = [];
    for (let i = 0; i < 6; i++) {
      evs.push(report(key, `x${i}`));
      await seed(evs[i], { indexedAt: NOW });
    }
    const failing = fakeIo({ served: evs, ...failure });
    const run = runReportCleanup(DB, failing, NOW, { minRowsPerRun: 6, idsPerChunk: 2 });
    if (failure.throwCall !== undefined) {
      await expect(run).rejects.toThrow('relay down');
    } else {
      await expect(run).resolves.toMatchObject({ checked: 2, unconfirmedChunks: 1 });
    }
    expect(failing.calls).toHaveLength(2);
    expect((await readMeta(DB)).cleanup_cursor_rowid).toBe(await rowidOf(evs[1].id));
    const next = fakeIo({ served: evs });
    await runReportCleanup(DB, next, NOW + DAY, { minRowsPerRun: 2, idsPerChunk: 2 });
    expect(next.calls.flat()).toEqual([evs[2].id, evs[3].id]);
  });

  it('rolls back erasure and sightings when the same batch cannot advance the cursor', async () => {
    const evs: SignedReport[] = [];
    for (let i = 0; i < 4; i++) {
      evs.push(report(key, `b${i}`));
      await seed(evs[i], { indexedAt: NOW - 40 * DAY, hiddenReason: i === 2 ? 'unknown' : null });
    }
    const expiredBefore = await rowOf(evs[2].id);
    const expiredRefs = await refsOf(evs[2].id);
    // The first chunk inserts the cursor. Fail the second chunk's update after its row writes.
    await DB.prepare(`CREATE TRIGGER test_reject_cleanup_cursor_update
      BEFORE UPDATE OF value ON report_index_meta WHEN OLD.key = 'cleanup_cursor_rowid'
      BEGIN SELECT RAISE(ABORT, 'cursor update rejected'); END`).run();
    try {
      const io = fakeIo({ served: [evs[0], evs[1], evs[3]] });
      await expect(runReportCleanup(DB, io, NOW, { minRowsPerRun: 4, idsPerChunk: 2 })).rejects.toThrow('cursor update rejected');
    } finally {
      await DB.prepare('DROP TRIGGER test_reject_cleanup_cursor_update').run();
    }
    expect((await readMeta(DB)).cleanup_cursor_rowid).toBe(await rowidOf(evs[1].id));
    expect((await rowOf(evs[1].id))?.last_seen_at).toBe(NOW);
    expect(await rowOf(evs[2].id)).toEqual(expiredBefore);
    expect(await refsOf(evs[2].id)).toEqual(expiredRefs);
    expect((await rowOf(evs[3].id))?.last_seen_at).toBeNull();
  });

  it('a kept row whose reporter was later unbanned and whose report is absent becomes unknown on its next check', async () => {
    const a = report(key, 'k0');
    const b = report(key, 'k1');
    const otherKey = generateSecretKey();
    const kept = report(otherKey, 'k2');
    await seed(a, { indexedAt: NOW - DAY });
    await seed(b, { indexedAt: NOW - DAY });
    await seed(kept, { indexedAt: NOW - 20 * DAY, lastSeenAt: NOW - 10 * DAY, hiddenReason: 'reporter_banned' });
    // The reporter is no longer on either list; the relay still does not serve the report.
    const io = () => fakeIo({ served: [a, b] });
    await runReportCleanup(DB, io(), NOW, { minRowsPerRun: 2 });
    expect((await rowOf(kept.id))?.hidden_reason).toBe('reporter_banned');
    const s = await runReportCleanup(DB, io(), NOW + DAY, { minRowsPerRun: 2 });
    const row = await rowOf(kept.id);
    expect(row?.hidden_reason).toBe('unknown');
    expect(row?.erased_at).toBeNull();
    expect(row?.event_json).not.toBeNull();
    expect(s.unknown).toBe(1);
  });
});

describe('large erase', () => {
  it('erases and drops refs for more than 98 absent unknown rows', async () => {
    const evs: SignedReport[] = [];
    for (let i = 0; i < 120; i++) {
      const ev = report(key, `old${i}`);
      evs.push(ev);
      await seed(ev, { indexedAt: 100 + i, lastSeenAt: NOW - 40 * DAY, hiddenReason: 'unknown' });
    }
    const s = await runReportCleanup(DB, fakeIo({}), NOW);
    expect(s.erased).toBe(120);
    const rows = (await DB.prepare('SELECT count(*) AS n FROM report_index WHERE erased_at = ? AND event_json IS NULL').bind(NOW).all<{ n: number }>()).results;
    expect(rows?.[0].n).toBe(120);
    const refs = (await DB.prepare('SELECT count(*) AS n FROM report_index_refs').all<{ n: number }>()).results;
    expect(refs?.[0].n).toBe(0);
  });
});

describe('daily gate', () => {
  it('claims the gate atomically', async () => {
    const claims = await Promise.all([claimCleanupRun(DB, NOW), claimCleanupRun(DB, NOW)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await claimCleanupRun(DB, NOW + REPORT_CLEANUP_INTERVAL_SECONDS - 1)).toBe(false);
    expect(await claimCleanupRun(DB, NOW + REPORT_CLEANUP_INTERVAL_SECONDS)).toBe(true);
  });

  it('stamps the gate before running, so a failed run still waits a day', async () => {
    await seed(report(key, 'g'), { indexedAt: 100 });
    await expect(maybeRunReportCleanup(DB, fakeIo({ lookupThrows: true }), NOW)).rejects.toThrow();
    expect((await readMeta(DB)).cleanup_last_attempt_at).toBe(NOW);
    const okIo = fakeIo({});
    expect(await maybeRunReportCleanup(DB, okIo, NOW + 86_399)).toBeNull();
    expect(okIo.calls).toHaveLength(0);
    expect(await maybeRunReportCleanup(DB, okIo, NOW + 86_400)).not.toBeNull();
  });

  it('logs one line per run with counts only', async () => {
    const served = report(key, 'secret-served');
    const bannedAbsent = report(key, 'secret-banned');
    const unknownAbsent = report(generateSecretKey(), 'secret-unknown');
    const seeded = [served, bannedAbsent, unknownAbsent];
    for (const ev of seeded) await seed(ev, { indexedAt: 100, hiddenReason: ev === unknownAbsent ? 'unknown' : null });
    const lists = { banned: new Set([getPublicKey(key)]), suspended: new Set<string>() };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await maybeRunReportCleanup(DB, fakeIo({ served: [served], lists }), NOW);
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0][0]);
      expect(line).toMatch(/^\[report-cleanup\]( [a-z_]+=\d+)+ rotating=(true|false)$/);
      expect(line).toMatch(/\bbanned=1\b.*\bunknown=1\b.*\berased=1\b/);
      for (const ev of seeded) for (const s of [ev.id, ev.pubkey, ev.content]) expect(line).not.toContain(s);
    } finally {
      log.mockRestore();
    }
  });
});
