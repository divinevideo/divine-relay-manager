// First contact is a question, never an age determination or enforcement action.
import { getUserStatus, type KeycastEnv } from './keycast-client';
import { readPubkeyBan, type Nip86Env } from './nip86';
import { readSuspensionEntry } from './suspended-content';
import type { NoticeOutcome } from './timed-suspensions';

function activation(value?: string): number | null {
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace('Z', '.000Z') ? ms : null;
}

export function queueAgeCheck(from?: string, reportedAt?: number): boolean {
  const start = activation(from);
  const now = Date.now();
  return start !== null && reportedAt !== undefined && Number.isSafeInteger(reportedAt)
    && reportedAt >= start && reportedAt <= now && reportedAt > now - 86400000;
}

type Send = (pubkey: string, signal: AbortSignal) => Promise<NoticeOutcome>;

// Re-evaluate all local protections in the *write* after fetching credentials and
// checking Keycast. No automation if this account was already reviewed recently.
const eligible = `state = 'open_reported' AND version = 0
  AND created_via IN ('report','private_report') AND suspected_age_band = 'age_13_15'
  AND clock_paused = 0 AND appeal_deadline_at IS NULL AND moderation_started_at IS NULL
  AND moderator_pubkey IS NULL AND closed_at IS NULL AND redacted_at IS NULL
  AND zendesk_ticket_id IS NULL AND reporter_pubkey <> pubkey
  AND created_at > datetime('now','-1 day') AND created_at >= datetime(?,'unixepoch')
  AND NOT EXISTS (SELECT 1 FROM age_review_activity a WHERE a.case_id = age_review_cases.id)
  AND NOT EXISTS (SELECT 1 FROM protected_minor_subjects s
    JOIN protected_minor_account_bindings b ON b.subject_id = s.subject_id
    WHERE b.pubkey = age_review_cases.pubkey AND b.unbound_at IS NULL AND s.classification_state = 'active')
  AND NOT EXISTS (SELECT 1 FROM age_review_cases prior
    WHERE prior.pubkey = age_review_cases.pubkey AND prior.id <> age_review_cases.id
      AND (prior.closed_at IS NULL OR datetime(prior.closed_at) >= datetime('now','-30 days')))
  AND NOT EXISTS (SELECT 1 FROM age_review_cases recent
    WHERE recent.age_check_at >= datetime('now','-1 day')
      AND recent.reporter_pubkey = age_review_cases.reporter_pubkey)`;

// One oldest case per five-minute tick. A durable unknown claim *before* the
// network operation makes a crash or lost response a human follow-up, not a resend.
export async function processAgeCheck(
  db: D1Database, env: KeycastEnv & Nip86Env & { AGE_CHECK_FROM?: string },
  prepare: () => Promise<Send | null>,
): Promise<void> {
  const start = activation(env.AGE_CHECK_FROM);
  if (start === null || start > Date.now()) return;
  const row = await db.prepare(`SELECT id, pubkey FROM age_review_cases
    WHERE age_check_status = 'queued' ORDER BY created_at, id LIMIT 1`).first<{ id: string; pubkey: string }>();
  if (!row) return;

  const target = "id = ? AND pubkey = ? AND age_check_status = 'queued'";
  const manual = async () => {
    await db.prepare(`UPDATE age_review_cases SET age_check_status = 'manual' WHERE ${target}`)
      .bind(row.id, row.pubkey).run();
  };
  if (!await db.prepare(`SELECT 1 FROM age_review_cases WHERE ${target} AND ${eligible}`)
    .bind(row.id, row.pubkey, start / 1000).first()) return manual();

  // A broken binding must not leave the oldest row blocking the whole queue.
  let send: Send | null;
  try {
    const status = await getUserStatus(row.pubkey, env, { timeoutMs: 5000, requireMinorClassification: true });
    if (!status.success || status.verified_minor !== false || status.status !== 'active') return manual();
    send = await prepare();
    if (!send) return manual();
    // Keycast can lag a relay action. Read both lists fresh, after any slow
    // credential lookup and immediately before the local eligibility claim.
    const [ban, suspension] = await Promise.all([
      readPubkeyBan(row.pubkey, env),
      readSuspensionEntry(row.pubkey, env),
    ]);
    if (ban !== false || suspension === 'unknown' || suspension.suspended !== false) return manual();
  } catch {
    return manual();
  }
  const claim = await db.prepare(`UPDATE age_review_cases SET age_check_status = 'unknown', age_check_at = datetime('now')
    WHERE ${target} AND ${eligible}
      AND NOT EXISTS (SELECT 1 FROM age_review_cases WHERE age_check_at > datetime('now','-4 minutes'))`)
    .bind(row.id, row.pubkey, start / 1000).run();
  if (claim.meta.changes !== 1) return;

  const outcome = await send(row.pubkey, AbortSignal.timeout(15000));
  if (outcome === 'sent' || outcome === 'not_sent') {
    await db.prepare(`UPDATE age_review_cases SET age_check_status = ?
      WHERE id = ? AND age_check_status = 'unknown'`).bind(outcome, row.id).run();
  }
}
