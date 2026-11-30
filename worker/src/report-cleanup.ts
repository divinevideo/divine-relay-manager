// ABOUTME: Daily cleanup of stored report copies (report_index): pure per-chunk planning plus the D1 runner.
// ABOUTME: Plans stamps, absence marks and erasures, parses relay events and ban lists, and claims the once-a-day slot atomically.

import { verifyEvent, type NostrEvent } from 'nostr-tools';
import type { HiddenReason } from './report-index';

/** D1 caps bound parameters at 100 per statement; stay under it with room for one leading bind. */
const IDS_PER_STATEMENT = 98;

// Reporter matching is exact on purpose: funnelcake enforces bans and suspensions
// byte-exact (see readSuspensionEntry), so an entry differing only in case does
// not hide anything and must not explain an absent report.
//
// Chunk size is 250 because the production baseline returned up to 249 events for
// a chunk of 250 ids, so the relay's result cap is at least that.

export const REPORT_CLEANUP_INTERVAL_SECONDS = 86_400;
export const REPORT_CLEANUP_MAX_ROWS_PER_RUN = 2_500;
export const REPORT_CLEANUP_IDS_PER_CHUNK = 250;
export const REPORT_CLEANUP_ERASE_AFTER_SECONDS = 30 * 86_400;

export type AbsentReason = 'reporter_banned' | 'reporter_suspended' | 'unknown';

export interface CleanupRow {
  report_id: string;
  reporter_pubkey: string;
  hidden_reason: HiddenReason | null;
  last_seen_at: number | null;
  indexed_at: number;
}

export interface PubkeyLists {
  banned: ReadonlySet<string>;
  suspended: ReadonlySet<string>;
}

export interface CleanupCounts {
  seen: number;
  cleared: number;
  newlyAbsent: number;
  banned: number;
  suspended: number;
  unknown: number;
  unmarked: number;
  erased: number;
}

export interface CleanupSummary extends CleanupCounts {
  checked: number;
  unconfirmedChunks: number;
  capped: boolean;
}

export interface ChunkPlan {
  /** Every served row. */
  seen: string[];
  /** Absent rows whose hidden_reason changes, minus erase rows. */
  mark: Array<{ reportId: string; reason: AbsentReason }>;
  erase: string[];
  counts: CleanupCounts;
}

export function planChunk(
  rows: readonly CleanupRow[],
  served: ReadonlySet<string>,
  lists: PubkeyLists | null,
  nowSec: number,
): ChunkPlan {
  const plan: ChunkPlan = {
    seen: [],
    mark: [],
    erase: [],
    counts: { seen: 0, cleared: 0, newlyAbsent: 0, banned: 0, suspended: 0, unknown: 0, unmarked: 0, erased: 0 },
  };
  const c = plan.counts;
  for (const r of rows) {
    if (served.has(r.report_id)) {
      plan.seen.push(r.report_id);
      c.seen += 1;
      if (r.hidden_reason !== null) c.cleared += 1;
      continue;
    }
    if (r.hidden_reason === null) c.newlyAbsent += 1;
    if (lists === null) {
      c.unmarked += 1;
      continue;
    }
    // HiddenReason also allows 'reporter_deactivated' and 'reporter_divine_only',
    // which nothing writes today. An absent row carrying either would be re-marked
    // 'unknown' here and become erasable, so a future writer of those values (the
    // planned relay-side report read) must revisit this rule.
    const reason: AbsentReason = lists.banned.has(r.reporter_pubkey)
      ? 'reporter_banned'
      : lists.suspended.has(r.reporter_pubkey)
        ? 'reporter_suspended'
        : 'unknown';
    if (reason === 'reporter_banned') c.banned += 1;
    else if (reason === 'reporter_suspended') c.suspended += 1;
    else c.unknown += 1;

    if (reason === 'unknown' && nowSec - (r.last_seen_at ?? r.indexed_at) > REPORT_CLEANUP_ERASE_AFTER_SECONDS) {
      plan.erase.push(r.report_id);
      c.erased += 1;
    } else if (reason !== r.hidden_reason) {
      plan.mark.push({ reportId: r.report_id, reason });
    }
  }
  return plan;
}

/** Ids of verified kind 1984 events the relay served that we actually asked for. */
export function servedIdsFrom(events: readonly unknown[], asked: ReadonlySet<string>): Set<string> {
  const served = new Set<string>();
  for (const value of events) {
    if (!value || typeof value !== 'object') continue;
    const e = value as Partial<NostrEvent>;
    if (e.kind !== 1984 || typeof e.id !== 'string' || !asked.has(e.id)) continue;
    try {
      if (verifyEvent(value as NostrEvent)) served.add(e.id);
    } catch {
      // Malformed event: not served.
    }
  }
  return served;
}

/**
 * Whole NIP-86 pubkey list, verbatim (no case folding). Null when the result is
 * not a list or any entry has no string pubkey: such an entry could be anyone's,
 * so the list is unreadable (same rule as readPubkeyBan).
 */
export function parsePubkeyList(result: unknown): Set<string> | null {
  if (!Array.isArray(result)) return null;
  const out = new Set<string>();
  for (const entry of result) {
    const listed = typeof entry === 'string' ? entry : (entry as { pubkey?: unknown } | null)?.pubkey;
    if (typeof listed !== 'string') return null;
    out.add(listed);
  }
  return out;
}

export function formatCleanupLog(s: CleanupSummary): string {
  return (
    `[report-cleanup] checked=${s.checked} seen=${s.seen} cleared=${s.cleared} newly_absent=${s.newlyAbsent} ` +
    `banned=${s.banned} suspended=${s.suspended} unknown=${s.unknown} unmarked=${s.unmarked} ` +
    `erased=${s.erased} unconfirmed_chunks=${s.unconfirmedChunks} capped=${s.capped}`
  );
}

export interface CleanupIo {
  lookup(ids: readonly string[]): Promise<{ confirmed: boolean; events: readonly unknown[] }>;
  readLists(): Promise<PubkeyLists | null>;
}

/**
 * Takes the once-a-day slot in one atomic statement: the upsert only changes the
 * row when the last attempt is at least a full interval old. Returns true when
 * this caller won the slot.
 */
export async function claimCleanupRun(db: D1Database, nowSec: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO report_index_meta (key, value) VALUES ('cleanup_last_attempt_at', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE report_index_meta.value <= ?`,
    )
    .bind(nowSec, nowSec - REPORT_CLEANUP_INTERVAL_SECONDS)
    .run();
  return result.meta?.changes === 1;
}

function inList(ids: readonly string[]): string {
  return ids.map(() => '?').join(', ');
}

function* idGroups(ids: readonly string[]): Generator<string[]> {
  for (let i = 0; i < ids.length; i += IDS_PER_STATEMENT) yield ids.slice(i, i + IDS_PER_STATEMENT);
}

function planStatements(db: D1Database, plan: ChunkPlan, nowSec: number): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  // Every update keeps erased_at IS NULL so an erased row is never touched again.
  for (const group of idGroups(plan.seen)) {
    statements.push(
      db
        .prepare(
          `UPDATE report_index SET last_seen_at = ?, hidden_reason = NULL
           WHERE erased_at IS NULL AND report_id IN (${inList(group)})`,
        )
        .bind(nowSec, ...group),
    );
  }
  const byReason = new Map<AbsentReason, string[]>();
  for (const m of plan.mark) byReason.set(m.reason, [...(byReason.get(m.reason) ?? []), m.reportId]);
  for (const [reason, ids] of byReason) {
    for (const group of idGroups(ids)) {
      statements.push(
        db
          .prepare(
            `UPDATE report_index SET hidden_reason = ?
             WHERE erased_at IS NULL AND report_id IN (${inList(group)})`,
          )
          .bind(reason, ...group),
      );
    }
  }
  for (const group of idGroups(plan.erase)) {
    statements.push(
      db
        .prepare(
          `UPDATE report_index SET hidden_reason = 'unknown', erased_at = ?, erased_reason = 'unknown_expired',
             event_json = NULL, reporter_pubkey = ''
           WHERE erased_at IS NULL AND report_id IN (${inList(group)})`,
        )
        .bind(nowSec, ...group),
    );
    // The refs primary key leads with ref_type, so this scans report_index_refs.
    // Erasures are rare (3 of 553 rows in the baseline), so no extra index.
    statements.push(
      db.prepare(`DELETE FROM report_index_refs WHERE report_id IN (${inList(group)})`).bind(...group),
    );
  }
  return statements;
}

export async function runReportCleanup(
  db: D1Database,
  io: CleanupIo,
  nowSec: number,
  opts: { maxRows?: number; idsPerChunk?: number } = {},
): Promise<CleanupSummary> {
  const maxRows = opts.maxRows ?? REPORT_CLEANUP_MAX_ROWS_PER_RUN;
  const idsPerChunk = opts.idsPerChunk ?? REPORT_CLEANUP_IDS_PER_CHUNK;
  const summary: CleanupSummary = {
    checked: 0, seen: 0, cleared: 0, newlyAbsent: 0, banned: 0, suspended: 0, unknown: 0,
    unmarked: 0, erased: 0, unconfirmedChunks: 0, capped: false,
  };

  // Rows still on an erasure clock come before kept (banned/suspended) rows, so a
  // capped run spends its budget where it can change something.
  const { results } = await db
    .prepare(
      `SELECT report_id, reporter_pubkey, hidden_reason, last_seen_at, indexed_at FROM report_index
       WHERE erased_at IS NULL
       ORDER BY CASE WHEN hidden_reason IN ('reporter_banned', 'reporter_suspended') THEN 1 ELSE 0 END,
                coalesce(last_seen_at, indexed_at), report_id
       LIMIT ?`,
    )
    .bind(maxRows + 1)
    .all<CleanupRow>();
  const rows = results ?? [];
  if (rows.length > maxRows) {
    summary.capped = true;
    rows.length = maxRows;
  }
  if (rows.length === 0) return summary;

  const lists = await io.readLists();
  for (let i = 0; i < rows.length; i += idsPerChunk) {
    const chunk = rows.slice(i, i + idsPerChunk);
    const ids = chunk.map((r) => r.report_id);
    const { confirmed, events } = await io.lookup(ids);
    if (!confirmed) {
      summary.unconfirmedChunks = 1;
      break;
    }
    const plan = planChunk(chunk, servedIdsFrom(events, new Set(ids)), lists, nowSec);
    const statements = planStatements(db, plan, nowSec);
    if (statements.length > 0) await db.batch(statements);
    summary.checked += chunk.length;
    for (const k of Object.keys(plan.counts) as Array<keyof CleanupCounts>) summary[k] += plan.counts[k];
  }
  return summary;
}

export async function maybeRunReportCleanup(
  db: D1Database,
  io: CleanupIo,
  nowSec: number,
): Promise<CleanupSummary | null> {
  if (!(await claimCleanupRun(db, nowSec))) return null;
  const summary = await runReportCleanup(db, io, nowSec);
  console.log(formatCleanupLog(summary));
  return summary;
}
