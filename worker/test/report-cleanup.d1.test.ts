// ABOUTME: Daily report-copy cleanup against real D1: stamps served rows, marks or erases absent ones, never trusts an unconfirmed chunk.
// ABOUTME: Also covers the atomic once-a-day gate, row ordering under the cap, and the counts-only log line.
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
} from '../src/report-cleanup';
import type { PubkeyLists } from '../src/report-cleanup';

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
const refsOf = async (id: string) =>
  ((await DB.prepare('SELECT ref_type, ref_value FROM report_index_refs WHERE report_id = ?').bind(id).all()).results ?? []);

const emptyLists = (): PubkeyLists => ({ banned: new Set(), suspended: new Set() });

function fakeIo(o: {
  served?: SignedReport[];
  lists?: PubkeyLists | null;
  unconfirmedCall?: number;
  lookupThrows?: boolean;
}) {
  const calls: string[][] = [];
  const io: CleanupIo & { calls: string[][] } = {
    calls,
    async lookup(ids) {
      if (o.lookupThrows) throw new Error('relay down');
      const i = calls.length;
      calls.push([...ids]);
      return { confirmed: i !== o.unconfirmedCall, events: (o.served ?? []).filter((e) => ids.includes(e.id)) };
    },
    async readLists() {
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
    // Oldest first: rows 1-2 form chunk 0, rows 3-4 chunk 1 (rows 3-4 are past 30 days), row 5 chunk 2.
    for (let i = 0; i < 5; i++) await seed(evs[i], { indexedAt: NOW - 50 * DAY + i * 100 });
    await DB.prepare("UPDATE report_index SET hidden_reason = 'unknown' WHERE report_id = ?").bind(evs[2].id).run();
    // chunk 1 is unconfirmed but the relay "serves" row 3: it must not be stamped, nor row 4 erased.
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
    await seed(served, { indexedAt: 100 });
    await seed(absent, { indexedAt: 100, lastSeenAt: NOW - 40 * DAY });
    const s = await runReportCleanup(DB, fakeIo({ served: [served], lists: null }), NOW);
    expect((await rowOf(served.id))?.last_seen_at).toBe(NOW);
    const a = await rowOf(absent.id);
    expect(a?.hidden_reason).toBeNull();
    expect(a?.erased_at).toBeNull();
    expect(a?.event_json).not.toBeNull();
    expect(s.unmarked).toBe(1);
  });

  it('erases an unknown row past 30 days: clears event_json, reporter_pubkey and its refs only', async () => {
    const shared = hex(777);
    const a = report(key, 'old', shared, hex(778));
    const b = report(key, 'kept', shared, hex(779));
    await seed(a, { indexedAt: 100, lastSeenAt: NOW - 31 * DAY });
    await seed(b, { indexedAt: 100 });
    await runReportCleanup(DB, fakeIo({ served: [b] }), NOW);
    const row = await rowOf(a.id);
    expect(row).toMatchObject({
      erased_at: NOW, erased_reason: 'unknown_expired', event_json: null, reporter_pubkey: '', hidden_reason: 'unknown',
    });
    expect(await refsOf(a.id)).toEqual([]);
    const bRefs = await refsOf(b.id);
    expect(bRefs).toHaveLength(2);
    expect(bRefs).toContainEqual({ ref_type: 'e', ref_value: shared });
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

  it('checks the oldest rows first and stops at the cap', async () => {
    const newest = report(key, 'n');
    const oldest = report(key, 'o');
    const mid = report(key, 'm');
    await seed(newest, { indexedAt: 100, lastSeenAt: 300 });
    await seed(oldest, { indexedAt: 100 });
    await seed(mid, { indexedAt: 100, lastSeenAt: 200 });
    const io = fakeIo({});
    const s = await runReportCleanup(DB, io, NOW, { maxRows: 2 });
    expect(io.calls.flat()).toEqual([oldest.id, mid.id]);
    expect(s.capped).toBe(true);
  });

  it('checks erasure-clock rows before kept rows when capped', async () => {
    const banned = report(key, 'b');
    const suspended = report(key, 's');
    const unknown = report(key, 'u');
    const never = report(key, 'n');
    await seed(banned, { indexedAt: 1, lastSeenAt: 10, hiddenReason: 'reporter_banned' });
    await seed(suspended, { indexedAt: 1, lastSeenAt: 20, hiddenReason: 'reporter_suspended' });
    await seed(unknown, { indexedAt: 1, lastSeenAt: 300, hiddenReason: 'unknown' });
    await seed(never, { indexedAt: 400 });
    const io = fakeIo({});
    const s = await runReportCleanup(DB, io, NOW, { maxRows: 2 });
    expect(io.calls.flat()).toEqual([unknown.id, never.id]);
    expect(s.capped).toBe(true);
  });

  it('is not capped when live rows fit', async () => {
    for (let i = 0; i < 3; i++) await seed(report(key, `f${i}`), { indexedAt: 100 + i });
    const s = await runReportCleanup(DB, fakeIo({}), NOW, { maxRows: 3 });
    expect(s.capped).toBe(false);
    expect(s.checked).toBe(3);
  });

  it('returns a zero summary without touching io when there are no rows', async () => {
    const io = fakeIo({});
    const s = await runReportCleanup(DB, io, NOW);
    expect(io.calls).toHaveLength(0);
    expect(s).toMatchObject({ checked: 0, capped: false, unconfirmedChunks: 0 });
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

describe('large erase', () => {
  it('erases and drops refs for more than 98 absent unknown rows', async () => {
    const evs: SignedReport[] = [];
    for (let i = 0; i < 120; i++) {
      const ev = report(key, `old${i}`);
      evs.push(ev);
      await seed(ev, { indexedAt: 100 + i, lastSeenAt: NOW - 40 * DAY });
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
    expect(await claimCleanupRun(DB, NOW)).toBe(true);
    expect(await claimCleanupRun(DB, NOW)).toBe(false);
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
    const unknownAbsent = report(key, 'secret-unknown');
    const seeded = [served, bannedAbsent, unknownAbsent];
    for (const ev of seeded) await seed(ev, { indexedAt: 100 });
    const lists = { banned: new Set([getPublicKey(key)]), suspended: new Set<string>() };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await maybeRunReportCleanup(DB, fakeIo({ served: [served], lists }), NOW);
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0][0]);
      expect(line).toMatch(/^\[report-cleanup\]( [a-z_]+=\d+)+ capped=(true|false)$/);
      for (const ev of seeded) for (const s of [ev.id, ev.pubkey, ev.content]) expect(line).not.toContain(s);
    } finally {
      log.mockRestore();
    }
  });
});
