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
 * again. Within one listener instance, the in-memory claim keeps a report it
 * is still handling from a second run, however long that handling takes (the
 * approved-minor Keycast lookup has no timeout, so a handling is not bounded
 * overall). The grace covers only the claim being pushed out of its 5,000-id
 * memory while a handling still runs. The bounded steps are NIP-86 calls of up
 * to 15 s each and a 3 s profile read, so ten minutes is many times a typical
 * slow handling, and with the five-minute cron a report the listener lost is
 * processed again within about a quarter of an hour.
 */
export const REPORT_PROCESSING_GRACE_SECONDS = 600;
/**
 * Reports one retry run handles. Each handling can make a few dozen D1 queries
 * and a few relay calls, and the run shares its Worker invocation's limits, so
 * it stays small; a retry is needed only after an eviction or a failed stamp.
 */
export const REPORT_RETRY_BATCH_SIZE = 10;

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
 * Reports recorded at or before `seenBy` and never stamped processed, oldest
 * first, with the stored copy of each. `event_json` is null when there is no
 * copy, or the copy was erased (a deletion or vanish): such a report is not
 * processed again.
 */
export async function findUnprocessedReports(
  db: D1Database,
  seenBy: number,
  limit: number,
): Promise<Array<{ report_id: string; event_json: string | null }>> {
  const { results } = await db.prepare(`SELECT a.report_id AS report_id, i.event_json AS event_json
    FROM report_arrivals a
    LEFT JOIN report_index i ON i.report_id = a.report_id AND i.erased_at IS NULL
    WHERE a.processed_at IS NULL AND a.first_seen_at <= ?
    ORDER BY a.first_seen_at LIMIT ?`).bind(seenBy, limit).all<{ report_id: string; event_json: string | null }>();
  return results ?? [];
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
