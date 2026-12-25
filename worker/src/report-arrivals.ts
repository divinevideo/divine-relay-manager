// ABOUTME: First-seen time per report id (#324), and when the listener finished running its handler on it (#458).
// ABOUTME: The reporter's client sets created_at, so "which report is newer" is decided by arrival.

// D1 allows at most 100 bound parameters per statement, and each chunk binds
// one per id for reads and two (three with the processed stamp) per row for
// writes, so neither exceeds that cap.
const READ_CHUNK = 100;
const WRITE_CHUNK = 50;
const WRITE_PROCESSED_CHUNK = 33;

/**
 * How long a report may sit recorded but unprocessed before the retry runs it
 * again. The retry skips any report whose handler is still running in this
 * instance, however long it takes (the approved-minor Keycast lookup has no
 * timeout), and after a restart nothing of the old handling is left running.
 * So the grace is defence in depth, not the guard: it keeps a report out of
 * the retry while its first handling would normally finish, which takes
 * seconds (NIP-86 calls of up to 15 s each, a 3 s profile read). With the
 * five-minute cron, a report the listener lost is processed again within
 * about a quarter of an hour.
 */
export const REPORT_PROCESSING_GRACE_SECONDS = 600;
/**
 * Reports one retry run handles. Each handling can make a few dozen D1 queries
 * and a few relay calls, and the run shares its Worker invocation's limits, so
 * it stays small; a retry is needed only after an eviction or a failed stamp.
 */
export const REPORT_RETRY_BATCH_SIZE = 10;
/**
 * Time between two retries of the same report. A report that is still
 * unprocessed after a retry is usually one whose stamp failed or whose
 * handling failed partway, often on a passing D1 or relay error; waiting half
 * an hour gives that time to clear, and keeps a report that fails every time
 * from taking a slot on every cron.
 */
export const REPORT_RETRY_BACKOFF_SECONDS = 1800;
/**
 * Retries per report before it is given up, with one alert to a person. Five
 * tries half an hour apart span about two hours after the grace period, enough
 * to ride out a passing outage. A report still failing after that has a cause
 * that will not clear by itself, and every retry can add duplicate decision
 * rows, so it goes to a person rather than retrying for ever.
 */
export const REPORT_RETRY_MAX_ATTEMPTS = 5;
/**
 * Time a retry waits for Keycast's answer on whether a reported account is an
 * approved minor. The retry runs in the catch-up slot, so a stalled lookup
 * would hold back every later retry and catch-up. Ten tries at this limit stay
 * well under the five-minute cron. A timeout leaves the report for its next
 * try. The live listener has no limit, as before.
 */
export const REPORT_RETRY_KEYCAST_TIMEOUT_MS = 5_000;

/**
 * The first-arrival write statements, chunked within D1's 100-parameter cap.
 * With `processedAt`, the rows are also stamped processed (a report recorded with
 * nothing to run). First arrival wins either way: an existing row keeps both.
 */
export function reportArrivalStatements(
  db: D1Database,
  reportIds: readonly string[],
  seenAt: number,
  processedAt?: number,
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  const size = processedAt === undefined ? WRITE_CHUNK : WRITE_PROCESSED_CHUNK;
  for (let i = 0; i < reportIds.length; i += size) {
    const chunk = reportIds.slice(i, i + size);
    const params: Array<string | number> = [];
    if (processedAt === undefined) {
      for (const reportId of chunk) params.push(reportId, seenAt);
      statements.push(db
        .prepare(`INSERT OR IGNORE INTO report_arrivals (report_id, first_seen_at) VALUES ${chunk.map(() => '(?, ?)').join(', ')}`)
        .bind(...params));
    } else {
      for (const reportId of chunk) params.push(reportId, seenAt, processedAt);
      statements.push(db
        .prepare(`INSERT OR IGNORE INTO report_arrivals (report_id, first_seen_at, processed_at) VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}`)
        .bind(...params));
    }
  }
  return statements;
}

/** Stamps a report processed (its handler ran). The first stamp wins; a report with no arrival row is left alone. */
export async function markReportProcessed(db: D1Database, reportId: string, processedAt: number): Promise<void> {
  await db.prepare('UPDATE report_arrivals SET processed_at = ? WHERE report_id = ? AND processed_at IS NULL')
    .bind(processedAt, reportId).run();
}

/**
 * Reports to retry: recorded at or before `seenBy`, never stamped processed,
 * tried fewer than REPORT_RETRY_MAX_ATTEMPTS times, and not tried since
 * `triedBy`. Untouched reports first, then the oldest attempt or deferral.
 * Otherwise a full page of deferred receipts can keep first place forever
 * without consuming a retry. Only read IDs here. The same
 * batch may still be running when one of these reports is erased.
 */
export async function findUnprocessedReportIds(
  db: D1Database,
  seenBy: number,
  triedBy: number,
  limit: number,
): Promise<string[]> {
  const { results } = await db.prepare(`SELECT report_id FROM report_arrivals
    WHERE processed_at IS NULL AND first_seen_at <= ?
      AND retry_attempts < ? AND (retry_last_at IS NULL OR retry_last_at <= ?)
    ORDER BY retry_last_at IS NOT NULL, retry_last_at, retry_attempts, first_seen_at, report_id LIMIT ?`)
    .bind(seenBy, REPORT_RETRY_MAX_ATTEMPTS, triedBy, limit)
    .all<{ report_id: string }>();
  return (results ?? []).map(row => row.report_id);
}

/**
 * Counts one retry of a report, before its handler runs, so a retry that dies
 * still counts. Reads the current copy in the same statement. An erased or
 * missing copy has null event_json. If a live handler already stamped the
 * report processed, no attempt is counted and no row is returned.
 */
export async function markRetryAttempt(
  db: D1Database,
  reportId: string,
  at: number,
): Promise<{ event_json: string | null } | null> {
  return db.prepare(`UPDATE report_arrivals SET retry_attempts = retry_attempts + 1, retry_last_at = ?
    WHERE report_id = ? AND processed_at IS NULL
    RETURNING (SELECT event_json FROM report_index
      WHERE report_index.report_id = report_arrivals.report_id AND erased_at IS NULL) AS event_json`)
    .bind(at, reportId).first<{ event_json: string | null }>();
}

/** Gives back a counted try whose handler never ran (the listener was stopped first). */
export async function refundRetryAttempt(db: D1Database, reportId: string): Promise<void> {
  await db.prepare(`UPDATE report_arrivals SET retry_attempts = retry_attempts - 1
    WHERE report_id = ? AND processed_at IS NULL AND retry_attempts > 0`).bind(reportId).run();
}

/**
 * Reports given up: still unprocessed after REPORT_RETRY_MAX_ATTEMPTS tries,
 * the last at or before `triedBy` (so that try has had time to finish), and
 * not yet alerted on.
 */
export async function findAbandonedReports(db: D1Database, triedBy: number, limit: number): Promise<string[]> {
  const { results } = await db.prepare(`SELECT report_id FROM report_arrivals
    WHERE processed_at IS NULL AND retry_attempts >= ? AND retry_alerted_at IS NULL AND retry_last_at <= ?
    ORDER BY first_seen_at LIMIT ?`).bind(REPORT_RETRY_MAX_ATTEMPTS, triedBy, limit).all<{ report_id: string }>();
  return (results ?? []).map(row => row.report_id);
}

/** Records that a person was alerted about these given-up reports, so the alert goes once. */
export async function markRetryAlerted(db: D1Database, reportIds: readonly string[], at: number): Promise<void> {
  for (let i = 0; i < reportIds.length; i += READ_CHUNK - 1) {
    const chunk = reportIds.slice(i, i + READ_CHUNK - 1);
    await db.prepare(`UPDATE report_arrivals SET retry_alerted_at = ? WHERE report_id IN (${chunk.map(() => '?').join(', ')})`)
      .bind(at, ...chunk).run();
  }
}

/** The first-arrival write as a statement, so a caller can batch it with others. */
export function reportArrivalStatement(db: D1Database, reportId: string, seenAt: number): D1PreparedStatement {
  return reportArrivalStatements(db, [reportId], seenAt)[0];
}

/** First arrival wins: a replayed or concurrently delivered report keeps its original time. */
export async function recordReportArrival(db: D1Database, reportId: string, seenAt: number): Promise<void> {
  await reportArrivalStatement(db, reportId, seenAt).run();
}

/**
 * Ids with no row (never seen live) are absent from the map. One statement per
 * chunk of ids, all sent in a single batch: the feed asks for thousands of ids,
 * and one round trip per chunk would add up to hundreds of serial queries.
 */
export async function readReportArrivals(
  db: D1Database,
  reportIds: readonly string[],
): Promise<Map<string, number>> {
  const arrivals = new Map<string, number>();
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < reportIds.length; i += READ_CHUNK) {
    const chunk = reportIds.slice(i, i + READ_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    statements.push(
      db
        .prepare(`SELECT report_id, first_seen_at FROM report_arrivals WHERE report_id IN (${placeholders})`)
        .bind(...chunk),
    );
  }
  if (statements.length === 0) return arrivals;
  const results = await db.batch<{ report_id: string; first_seen_at: number }>(statements);
  for (const result of results) {
    for (const row of result.results ?? []) arrivals.set(row.report_id, row.first_seen_at);
  }
  return arrivals;
}
