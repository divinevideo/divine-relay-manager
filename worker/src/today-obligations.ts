// Today inventory and an opt-in human follow-up view. No schema bootstraps or job healing.
import { FOLLOW_UP_PAGE_SIZE, type FollowUpLane, type FollowUp, type FollowUpPage } from '../../shared/today';
// A missing table or failed read leaves just that source unknown, never empty.
import { RESTORE_NOTICE_MAX_ATTEMPTS, RESTORE_NOTICE_WINDOW_HOURS, STALE_CLAIM_MINUTES } from './timed-suspensions';
import { openHoldQuery } from './today-reports';
import { deriveResponseClock, TERMINAL_STATES, toUtcIso } from '../../shared/age-review';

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

// Keep the human list and aggregate on exactly the same predicates. Only
// module constants provide SQL fragments. Dates and pagination are bound.
function followUpSources(nowMs: number) {
  const now = new Date(nowMs).toISOString();
  const weekAgo = new Date(nowMs - 7 * DAY_MS).toISOString();
  const staleBefore = new Date(nowMs - STALE_JOB_MS).toISOString();
  return {
    timers: {
      time: 'COALESCE(ends_at, claimed_at, set_at)',
      // A relay lift can leave a login conflict for a human. The timer's
      // escalation timestamp only confirms that an alert was sent.
      fields: `'timer' AS ref, pubkey, NULL AS eventId,
        CASE WHEN status = 'lifted' THEN 'verify login restoration' ELSE status END AS state`,
      from: `timed_suspensions WHERE (status = 'active' AND datetime(ends_at) <= datetime(?))
        OR status IN ('lifting','keycast_pending')
        OR (status = 'lifted' AND last_error IS NOT NULL)`, values: [now],
    },
    notices: {
      time: 'created_at', fields: 'ref, pubkey, NULL AS eventId, state',
      // Phase 3 of the timer can hand an unsent restoration to a person
      // without a notice attempt. A delivered alert is not proof of repair.
      from: `(SELECT CAST(id AS TEXT) AS ref, pubkey, state, created_at
          FROM account_notices WHERE state IN ('failed','unconfirmed')
            AND julianday(created_at) BETWEEN julianday(?) AND julianday(?)
        UNION ALL SELECT 'restore timer' AS ref, pubkey, restore_notice AS state, restore_notice_at AS created_at
          FROM timed_suspensions WHERE status IN ('lifted','keycast_pending')
            AND restore_notice IN ('failed','unconfirmed','sending')
            AND ((restore_notice_attempts >= ?
                  AND (restore_notice <> 'sending' OR datetime(restore_notice_at) < datetime(?, ?)))
              OR datetime(restore_notice_at) < datetime(?, ?)))`,
      values: [weekAgo, now, RESTORE_NOTICE_MAX_ATTEMPTS, now, `-${STALE_CLAIM_MINUTES} minutes`,
        now, `-${RESTORE_NOTICE_WINDOW_HOURS} hours`],
    },
    bulkJobs: {
      time: 'updated_at', fields: 'job_id AS ref, pubkey, NULL AS eventId, status AS state',
      from: `bulk_jobs WHERE (status IN ('pending','running') AND julianday(updated_at) < julianday(?))
        OR (julianday(updated_at) BETWEEN julianday(?) AND julianday(?) AND
          (status = 'failed' OR (status = 'done' AND (failures <> '[]' OR failures_dropped > 0))))`,
      values: [staleBefore, weekAgo, now],
    },
    tickets: {
      time: 'created_at', fields: 'CAST(ticket_id AS TEXT) AS ref, author_pubkey AS pubkey, event_id AS eventId, status AS state',
      from: "zendesk_tickets WHERE status = 'open'", values: [],
    },
  };
}

export async function readFollowUps(db: D1Database, now: number, lane: FollowUpLane, offset: number): Promise<FollowUpPage> {
  if (lane === 'sensitive') {
    const { results } = await openHoldQuery(db, FOLLOW_UP_PAGE_SIZE + 1, offset)
      .all<{ target_type: string; target_id: string; action: string; at: number | null }>();
    return {
      more: results.length > FOLLOW_UP_PAGE_SIZE,
      rows: results.slice(0, FOLLOW_UP_PAGE_SIZE).map(row => ({
        ref: row.target_type + ':' + row.target_id,
        eventId: row.target_type === 'event' ? row.target_id : null,
        pubkey: row.target_type === 'pubkey' ? row.target_id : null,
        state: row.action, at: row.at === null ? null : row.at * 1000,
      })),
    };
  }
  const { time, fields, from, values } = followUpSources(now)[lane];
  const { results } = await db.prepare(`SELECT ${fields}, ROUND(unixepoch(${time}, 'subsec') * 1000) AS at
    FROM ${from} ORDER BY at, ref, pubkey LIMIT ? OFFSET ?`)
    .bind(...values, FOLLOW_UP_PAGE_SIZE + 1, offset).all<FollowUp>();
  return { rows: results.slice(0, FOLLOW_UP_PAGE_SIZE), more: results.length > FOLLOW_UP_PAGE_SIZE };
}

export async function readObligations(db: D1Database, nowMs: number): Promise<TodayObligations> {
  const active = `state NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})`;

  // Both SQL fragments are fixed by the calls below. Only bound values vary.
  async function count(time: string, from: string, ...values: (string | number)[]): Promise<ObligationCount | null> {
    try {
      // Normalize both ISO and SQLite timestamps before ordering them.
      const query = db.prepare(`SELECT COUNT(*) AS count,
        ROUND(MIN(unixepoch(${time}, 'subsec')) * 1000) AS oldestAt FROM ${from}`);
      return await (values.length ? query.bind(...values) : query).first<ObligationCount>();
    } catch {
      return null;
    }
  }

  async function ageDeadlines(): Promise<ObligationCount | null> {
    try {
      const now = new Date(nowMs);
      // Use the same clock contract as the case screen. An unreadable
      // restricted clock needs a check today, even when marked paused.
      const { results } = await db.prepare(`SELECT state, deadline_at, appeal_deadline_at, clock_paused,
        clock_paused_at, remaining_days_when_paused FROM age_review_cases
        WHERE ${active} LIMIT 10001`).bind(...TERMINAL_STATES)
        .all<Parameters<typeof deriveResponseClock>[0] & { appeal_deadline_at: string | null }>();
      if (results.length > 10_000) return null;
      let count = 0;
      let oldestAt: number | null = null;
      for (const row of results) {
        // An appeal pauses the person's response clock, never the moderator's.
        // Match the queue's deadline precedence, counting a case at most once.
        const appeal = row.appeal_deadline_at !== null;
        const clock = deriveResponseClock(row, now);
        const deadline = appeal ? toUtcIso(row.appeal_deadline_at)
          : clock.clock === 'not_applicable' && row.clock_paused === 0
            ? toUtcIso(row.deadline_at) : clock.deadlineAt;
        if (appeal ? !deadline : clock.clock === 'unknown') {
          count++;
          continue;
        }
        if (deadline && Date.parse(deadline) <= nowMs + 2 * DAY_MS) {
          count++;
          oldestAt = Math.min(oldestAt ?? Infinity, Date.parse(deadline));
        }
      }
      return { count, oldestAt };
    } catch {
      return null;
    }
  }

  const sources = followUpSources(nowMs);
  function followUp(lane: keyof typeof sources) {
    const { time, from, values } = sources[lane];
    return count(time, from, ...values);
  }

  const [ageReview, ageDue, privateHandoffs, timers, notices, bulkJobs, tickets] = await Promise.all([
    // Due is a subset of the open inventory. Its time is the earliest deadline.
    count('created_at', `age_review_cases WHERE ${active}`, ...TERMINAL_STATES),
    ageDeadlines(),
    // Includes attempts in flight. Completion is handoff, not downstream review.
    count('first_received_at', 'private_report_intake WHERE completed_at IS NULL AND redacted_at IS NULL'),
    followUp('timers'), followUp('notices'), followUp('bulkJobs'), followUp('tickets'),
  ]);
  return { ageReview, ageDue, privateHandoffs, timers, notices, bulkJobs, tickets };
}
