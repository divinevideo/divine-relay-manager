// ABOUTME: Daily cleanup of stored report copies (report_index): pure per-chunk planning plus the D1 runner.
// ABOUTME: Plans stamps, absence marks and erasures, parses relay events and ban lists, and claims the once-a-day slot atomically.

import { verifyEvent, type NostrEvent } from 'nostr-tools';
import { metaStatement, type HiddenReason } from './report-index';

/** D1 caps bound parameters at 100 per statement; stay under it with room for one leading bind. */
const IDS_PER_STATEMENT = 98;

// Reporter matching is exact on purpose: funnelcake enforces bans and suspensions
// byte-exact (see readSuspensionEntry), so an entry differing only in case does
// not hide anything and must not explain an absent report.
//
// Chunk size is 250 because the production baseline returned up to 249 events for
// a chunk of 250 ids, so the relay's result cap is at least that.
//
// Rows are walked in rowid order from a stored cursor, wrapping at the end, so
// each run continues where the last one stopped. Served rows are never erased,
// so the live set only grows; the per-run limit grows with it (see
// cleanupRowLimit) so every live row, kept rows included, is checked at least
// once every REPORT_CLEANUP_ROTATION_DAYS. report_index has a TEXT primary key,
// so rowid is implicit: rows are never deleted (erasure keeps the row), so it is
// never reused, but a VACUUM may renumber it. That only moves where the walk
// resumes; the rotation carries on and no row is skipped for longer than one
// extra pass.

export const REPORT_CLEANUP_INTERVAL_SECONDS = 86_400;
/** Floor of the per-run limit: at or under this many live rows, every row is checked daily. */
export const REPORT_CLEANUP_MIN_ROWS_PER_RUN = 2_500;
export const REPORT_CLEANUP_ROTATION_DAYS = 7;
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
  /** Live rows counted at the start of the run. */
  live: number;
  /** True when the per-run limit is below `live`, so this run checked only part of the rotation. */
  rotating: boolean;
}

/** Rows one run may check: the floor, or a seventh of the live rows when that is more. */
export function cleanupRowLimit(liveRows: number, floor = REPORT_CLEANUP_MIN_ROWS_PER_RUN): number {
  return Math.max(floor, Math.ceil(liveRows / REPORT_CLEANUP_ROTATION_DAYS));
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

    // Erase only a row an earlier run already marked 'unknown', so one miss never
    // erases: a row not yet checked (last_seen_at NULL, clock from indexed_at) or
    // one whose reporter was just unbanned is marked first and erased no sooner
    // than its next check. In steady state the earlier check marked it already.
    if (
      reason === 'unknown' &&
      r.hidden_reason === 'unknown' &&
      nowSec - (r.last_seen_at ?? r.indexed_at) > REPORT_CLEANUP_ERASE_AFTER_SECONDS
    ) {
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
    `erased=${s.erased} unconfirmed_chunks=${s.unconfirmedChunks} live=${s.live} rotating=${s.rotating}`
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

/** Both reads' entries, or null when the later read is unreadable. */
function unionLists(earlier: PubkeyLists, later: PubkeyLists | null): PubkeyLists | null {
  if (!later) return null;
  return {
    banned: new Set([...earlier.banned, ...later.banned]),
    suspended: new Set([...earlier.suspended, ...later.suspended]),
  };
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
  for (const m of plan.mark) {
    const ids = byReason.get(m.reason);
    if (ids) ids.push(m.reportId);
    else byReason.set(m.reason, [m.reportId]);
  }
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
             event_json = NULL, reporter_pubkey = '', target_type = NULL, target_id = NULL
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

export interface CleanupRunOptions {
  /** Floor of the per-run limit (default REPORT_CLEANUP_MIN_ROWS_PER_RUN). */
  minRowsPerRun?: number;
  idsPerChunk?: number;
}

type CursorRow = CleanupRow & { rid: number };

const ROW_COLUMNS = 'rowid AS rid, report_id, reporter_pubkey, hidden_reason, last_seen_at, indexed_at';

export async function runReportCleanup(
  db: D1Database,
  io: CleanupIo,
  nowSec: number,
  opts: CleanupRunOptions = {},
): Promise<CleanupSummary> {
  const idsPerChunk = opts.idsPerChunk ?? REPORT_CLEANUP_IDS_PER_CHUNK;
  const summary: CleanupSummary = {
    checked: 0, seen: 0, cleared: 0, newlyAbsent: 0, banned: 0, suspended: 0, unknown: 0,
    unmarked: 0, erased: 0, unconfirmedChunks: 0, live: 0, rotating: false,
  };

  const counted = await db
    .prepare('SELECT count(*) AS n FROM report_index WHERE erased_at IS NULL')
    .first<{ n: number }>();
  summary.live = counted?.n ?? 0;
  const limit = cleanupRowLimit(summary.live, opts.minRowsPerRun);
  summary.rotating = limit < summary.live;

  const stored = await db
    .prepare("SELECT value FROM report_index_meta WHERE key = 'cleanup_cursor_rowid'")
    .first<{ value: number }>();
  // Walk forward from the cursor to the end, then wrap and walk from the start up
  // to the cursor, never past it, so no row is checked twice in one run.
  const start = stored?.value ?? 0;
  let after = start;
  let wrapped = false;
  let remaining = limit;
  let lists: PubkeyLists | null | undefined;

  while (remaining > 0) {
    const take = Math.min(idsPerChunk, remaining);
    const { results } = wrapped
      ? await db
          .prepare(
            `SELECT ${ROW_COLUMNS} FROM report_index
             WHERE erased_at IS NULL AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`,
          )
          .bind(after, start, take)
          .all<CursorRow>()
      : await db
          .prepare(`SELECT ${ROW_COLUMNS} FROM report_index WHERE erased_at IS NULL AND rowid > ? ORDER BY rowid LIMIT ?`)
          .bind(after, take)
          .all<CursorRow>();
    const chunk = results ?? [];
    if (chunk.length === 0) {
      if (wrapped) break;
      wrapped = true;
      after = 0;
      continue;
    }

    // Lists are read once there is a row to check, and again before any erasure.
    if (lists === undefined) lists = await io.readLists();
    const ids = chunk.map((r) => r.report_id);
    const { confirmed, events } = await io.lookup(ids);
    if (!confirmed) {
      // The cursor stays at the last committed chunk, so the next run retries these rows.
      summary.unconfirmedChunks = 1;
      break;
    }
    const served = servedIdsFrom(events, new Set(ids));
    let plan = planChunk(chunk, served, lists, nowSec);
    if (plan.erase.length > 0 && lists) {
      // Erasure is irreversible, and the lists were read before this lookup: a
      // reporter banned or suspended since then would look unrestricted. Read the
      // lists again and plan against both reads, so a row is erased only when
      // neither names its reporter. An unreadable re-read marks and erases nothing.
      lists = unionLists(lists, await io.readLists());
      plan = planChunk(chunk, served, lists, nowSec);
    }
    const last = chunk[chunk.length - 1].rid;
    // The cursor moves in the same transaction as the chunk's writes.
    await db.batch([...planStatements(db, plan, nowSec), metaStatement(db, 'cleanup_cursor_rowid', last)]);
    summary.checked += chunk.length;
    for (const k of Object.keys(plan.counts) as Array<keyof CleanupCounts>) summary[k] += plan.counts[k];
    remaining -= chunk.length;
    after = last;
  }
  return summary;
}

export async function maybeRunReportCleanup(
  db: D1Database,
  io: CleanupIo,
  nowSec: number,
  opts: CleanupRunOptions = {},
): Promise<CleanupSummary | null> {
  if (!(await claimCleanupRun(db, nowSec))) return null;
  const summary = await runReportCleanup(db, io, nowSec, opts);
  console.log(formatCleanupLog(summary));
  return summary;
}
