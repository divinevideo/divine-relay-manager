// Aggregate-only reads for Today. No schema bootstraps, job healing, or case data.
// A missing table or failed read leaves just that source unknown, never empty.
import { TERMINAL_STATES } from '../../shared/age-review';

export type ObligationCount = {
  count: number;
  /** Earliest relevant instant in UTC epoch milliseconds, or null if unavailable. */
  oldestAt: number | null;
};

export type TodayObligations = Record<
  'ageReview' | 'ageDue' | 'privateHandoffs' | 'timers' | 'notices' | 'bulkJobs' | 'tickets',
  ObligationCount | null
>;

const DAY_MS = 86_400_000;
// Keep aligned with STALE_JOB_MS in bulk-moderate.ts. Its status handler changes
// stale rows to failed, which a read-only briefing must never do.
const STALE_JOB_MS = 30 * 60_000;

export async function readObligations(db: D1Database, nowMs: number): Promise<TodayObligations> {
  const now = new Date(nowMs).toISOString();
  const weekAgo = new Date(nowMs - 7 * DAY_MS).toISOString();
  const staleBefore = new Date(nowMs - STALE_JOB_MS).toISOString();
  const active = `state NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})`;

  // Both SQL fragments are fixed by the calls below. Only bound values vary.
  async function count(time: string, from: string, ...values: string[]): Promise<ObligationCount | null> {
    try {
      // Normalize both ISO and SQLite timestamps before ordering them.
      const query = db.prepare(`SELECT COUNT(*) AS count,
        ROUND(MIN(unixepoch(${time}, 'subsec')) * 1000) AS oldestAt FROM ${from}`);
      return await (values.length ? query.bind(...values) : query).first<ObligationCount>();
    } catch {
      return null;
    }
  }

  const [ageReview, ageDue, privateHandoffs, timers, notices, bulkJobs, tickets] = await Promise.all([
    // Due is a subset of the open inventory. Its time is the earliest deadline.
    count('created_at', `age_review_cases WHERE ${active}`, ...TERMINAL_STATES),
    count('deadline_at', `age_review_cases WHERE ${active} AND clock_paused = 0
      AND julianday(deadline_at) <= julianday(?, '+48 hours')`, ...TERMINAL_STATES, now),
    // Includes attempts in flight. Completion is handoff, not downstream review.
    count('first_received_at', 'private_report_intake WHERE completed_at IS NULL AND redacted_at IS NULL'),
    count('COALESCE(ends_at, claimed_at, set_at)', `timed_suspensions WHERE
      (status = 'active' AND datetime(ends_at) <= datetime(?)) OR status IN ('lifting','keycast_pending')`, now),
    // Notice attempts and completed job problems have no resolution flag. Show
    // seven days of history, but keep unfinished stale jobs visible at any age.
    count('created_at', `account_notices WHERE state IN ('failed','unconfirmed')
      AND julianday(created_at) BETWEEN julianday(?) AND julianday(?)`, weekAgo, now),
    count('updated_at', `bulk_jobs WHERE
      (status IN ('pending','running') AND julianday(updated_at) < julianday(?))
      OR (julianday(updated_at) BETWEEN julianday(?) AND julianday(?) AND
        (status = 'failed' OR (status = 'done' AND (failures <> '[]' OR failures_dropped > 0))))`,
      staleBefore, weekAgo, now),
    // Local ticket links only. This cannot establish the live support backlog.
    count('created_at', "zendesk_tickets WHERE status = 'open'"),
  ]);
  return { ageReview, ageDue, privateHandoffs, timers, notices, bulkJobs, tickets };
}
