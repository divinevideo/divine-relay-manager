// ABOUTME: Tests for the pure part of the daily report-copy cleanup: planning, parsing, log line.
// ABOUTME: Signed events come from real keys so verifyEvent runs for real.

import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import {
  REPORT_CLEANUP_ERASE_AFTER_SECONDS,
  claimCleanupRun,
  cleanupRowLimit,
  formatCleanupLog,
  parsePubkeyList,
  planChunk,
  servedIdsFrom,
  type CleanupRow,
} from './report-cleanup';

const NOW = 1_800_000_000;
let counter = 0;
function hex64(): string {
  counter += 1;
  return counter.toString(16).padStart(64, 'a');
}
function row(over: Partial<CleanupRow> = {}): CleanupRow {
  return {
    report_id: hex64(),
    reporter_pubkey: hex64(),
    hidden_reason: null,
    last_seen_at: null,
    indexed_at: NOW - 86_400,
    ...over,
  };
}
const none = new Set<string>();
const lists = (banned: string[] = [], suspended: string[] = []) => ({
  banned: new Set(banned),
  suspended: new Set(suspended),
});

describe('planChunk', () => {
  it('stamps served rows and counts cleared only for rows that had a hidden_reason', () => {
    const a = row();
    const b = row({ hidden_reason: 'unknown' });
    const plan = planChunk([a, b], new Set([a.report_id, b.report_id]), lists(), NOW);
    expect(plan.seen).toEqual([a.report_id, b.report_id]);
    expect(plan.counts).toMatchObject({ seen: 2, cleared: 1 });
    expect(plan.mark).toEqual([]);
    expect(plan.erase).toEqual([]);
  });

  it('matches the reporter exactly: an uppercase list entry explains nothing', () => {
    const r = row();
    const plan = planChunk([r], none, lists([r.reporter_pubkey.toUpperCase()]), NOW);
    expect(plan.mark).toEqual([{ reportId: r.report_id, reason: 'unknown' }]);
  });

  it('banned wins over suspended', () => {
    const r = row();
    const plan = planChunk([r], none, lists([r.reporter_pubkey], [r.reporter_pubkey]), NOW);
    expect(plan.mark).toEqual([{ reportId: r.report_id, reason: 'reporter_banned' }]);
    expect(plan.counts).toMatchObject({ banned: 1, suspended: 0 });
  });

  it('marks suspended when only on the suspended list', () => {
    const r = row();
    const plan = planChunk([r], none, lists([], [r.reporter_pubkey]), NOW);
    expect(plan.mark).toEqual([{ reportId: r.report_id, reason: 'reporter_suspended' }]);
    expect(plan.counts).toMatchObject({ suspended: 1, newlyAbsent: 1 });
  });

  it('does not re-mark a row whose reason is unchanged', () => {
    const r = row({ hidden_reason: 'reporter_banned' });
    const plan = planChunk([r], none, lists([r.reporter_pubkey]), NOW);
    expect(plan.mark).toEqual([]);
    expect(plan.counts).toMatchObject({ banned: 1, newlyAbsent: 0 });
  });

  it('erases unknown only when over 30 days since coalesce(last_seen_at, indexed_at)', () => {
    const at = (indexed_at: number, last_seen_at: number | null) =>
      row({ indexed_at, last_seen_at, hidden_reason: 'unknown' });
    const exact = at(NOW - REPORT_CLEANUP_ERASE_AFTER_SECONDS, null);
    const over = at(NOW - REPORT_CLEANUP_ERASE_AFTER_SECONDS - 1, null);
    const seenRecently = at(NOW - 90 * 86_400, NOW - 86_400);
    const plan = planChunk([exact, over, seenRecently], none, lists(), NOW);
    expect(plan.erase).toEqual([over.report_id]);
    expect(plan.mark).toEqual([]);
    expect(plan.counts).toMatchObject({ unknown: 3, erased: 1 });
  });

  it('never erases on the first miss: an expired row not yet marked unknown is only marked', () => {
    const old = NOW - REPORT_CLEANUP_ERASE_AFTER_SECONDS - 1;
    const unchecked = row({ indexed_at: old, last_seen_at: null });
    const unbanned = row({ indexed_at: old, last_seen_at: old, hidden_reason: 'reporter_banned' });
    const plan = planChunk([unchecked, unbanned], none, lists(), NOW);
    expect(plan.erase).toEqual([]);
    expect(plan.mark).toEqual([
      { reportId: unchecked.report_id, reason: 'unknown' },
      { reportId: unbanned.report_id, reason: 'unknown' },
    ]);
    expect(plan.counts).toMatchObject({ unknown: 2, erased: 0 });
  });

  it('does not re-mark an unknown row whose reason is unchanged, but still counts it', () => {
    const r = row({ hidden_reason: 'unknown', indexed_at: NOW - 86_400 });
    const plan = planChunk([r], none, lists(), NOW);
    expect(plan.mark).toEqual([]);
    expect(plan.erase).toEqual([]);
    expect(plan.counts).toMatchObject({ unknown: 1, newlyAbsent: 0, erased: 0 });
  });

  it('keeps banned and suspended rows past 30 days', () => {
    const old = NOW - 90 * 86_400;
    const b = row({ indexed_at: old });
    const s = row({ indexed_at: old });
    const plan = planChunk([b, s], none, lists([b.reporter_pubkey], [s.reporter_pubkey]), NOW);
    expect(plan.erase).toEqual([]);
    expect(plan.mark).toEqual([
      { reportId: b.report_id, reason: 'reporter_banned' },
      { reportId: s.report_id, reason: 'reporter_suspended' },
    ]);
  });

  it('with unreadable lists marks and erases nothing but still stamps seen rows', () => {
    const served = row();
    const absent = row({ indexed_at: NOW - 90 * 86_400 });
    const plan = planChunk([served, absent], new Set([served.report_id]), null, NOW);
    expect(plan.seen).toEqual([served.report_id]);
    expect(plan.mark).toEqual([]);
    expect(plan.erase).toEqual([]);
    expect(plan.counts).toMatchObject({ unmarked: 1, newlyAbsent: 1, unknown: 0, erased: 0 });
  });
});

describe('servedIdsFrom', () => {
  const sk = generateSecretKey();
  const sign = (kind: number, content = '') =>
    finalizeEvent({ kind, created_at: NOW, tags: [], content }, sk);

  it('keeps a verified kind 1984 event whose id was asked for', () => {
    const good = sign(1984);
    expect(servedIdsFrom([good], new Set([good.id]))).toEqual(new Set([good.id]));
  });

  it('drops a bad signature, another kind, an id not asked for, and non-objects', () => {
    const good = sign(1984);
    // JSON round trip drops nostr-tools' verified-cache symbol that a spread would copy.
    const tampered = { ...JSON.parse(JSON.stringify(good)), content: 'x' };
    const kind1 = sign(1);
    const stranger = sign(1984, 'other');
    const asked = new Set([good.id, kind1.id]);
    expect(servedIdsFrom([tampered, kind1, stranger, null, 'x'], asked)).toEqual(new Set());
  });

  it('counts a duplicate once', () => {
    const good = sign(1984);
    expect(servedIdsFrom([good, good], new Set([good.id])).size).toBe(1);
  });
});

describe('parsePubkeyList', () => {
  it('accepts { pubkey } objects and bare strings, verbatim (no case folding)', () => {
    expect(parsePubkeyList([{ pubkey: 'AbC' }, 'def', { pubkey: 'legacy-not-hex', reason: 'r' }])).toEqual(
      new Set(['AbC', 'def', 'legacy-not-hex']),
    );
  });
  it('is unreadable when an entry has no string pubkey', () => {
    expect(parsePubkeyList([{ pubkey: 'a' }, { reason: 'x' }])).toBeNull();
    expect(parsePubkeyList([null])).toBeNull();
  });
  it('is unreadable when the result is not a list', () => {
    expect(parsePubkeyList({})).toBeNull();
  });
});

describe('formatCleanupLog', () => {
  it('prints counts only, in a fixed order', () => {
    expect(
      formatCleanupLog({
        checked: 10, seen: 7, cleared: 1, newlyAbsent: 2, banned: 1, suspended: 0,
        unknown: 2, unmarked: 0, erased: 1, unconfirmedChunks: 0, live: 12, rotating: true,
      }),
    ).toBe(
      '[report-cleanup] checked=10 seen=7 cleared=1 newly_absent=2 banned=1 suspended=0 unknown=2 unmarked=0 erased=1 unconfirmed_chunks=0 live=12 rotating=true',
    );
  });
});

describe('cleanupRowLimit', () => {
  it('uses the floor until a seventh of live rows exceeds it', () => {
    expect(cleanupRowLimit(0)).toBe(2_500);
    expect(cleanupRowLimit(2_500)).toBe(2_500);
    expect(cleanupRowLimit(17_500)).toBe(2_500);
  });

  it('above seven times the floor, takes a seventh of the live rows, rounded up', () => {
    expect(cleanupRowLimit(17_501)).toBe(2_501);
    expect(cleanupRowLimit(70_000)).toBe(10_000);
    expect(cleanupRowLimit(15, 2)).toBe(3);
  });
});

describe('claimCleanupRun', () => {
  // Cron test doubles in index.test.ts answer run() without meta; such a result
  // must read as "not claimed" so a mock DB never sends the run to the relay.
  it('a run() result without meta is not a claim', async () => {
    const db = { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) } as unknown as D1Database;
    expect(await claimCleanupRun(db, NOW)).toBe(false);
  });
});
