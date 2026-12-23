// ABOUTME: Timed (auto-expiring) suspensions: the per-account record (one row per pubkey), its
// ABOUTME: compare-and-swap writes, the decision-row helper, and the I/O seam a lift runs through.
import {
  checkSuspensionDuration, DURATION_ERROR, formatSuspensionEnd, SUSPENSION_ACTIONS, suspensionEndsAt,
  type TimedSuspensionView, type UnbanSuspensionChoice, type UnbanSuspensionState,
} from '../../shared/suspension';
import type { SuspensionMessage } from '../../shared/suspension-message';
import { ageReviewActiveGuard, type AgeReviewEnv } from './age-review';
import { errorNameOnly } from './error-name';
import { markHumanReviewed } from './human-decision';
import { SUSPENSION_NOTE_EXPIRED } from './retention';
import type { KeycastResult } from './keycast-client';
import type { SuspensionEntry } from './suspended-content';

export type SuspensionRecordStatus = 'active' | 'lifting' | 'keycast_pending' | 'lifted'
  | 'already_lifted' | 'cancelled_unsuspend' | 'cancelled_ban';

export interface SuspensionRecord {
  pubkey: string; ends_at: string | null; status: SuspensionRecordStatus;
  set_by: string | null; set_at: string; changed_by: string | null; changed_at: string | null;
  version: number; attempts: number; last_error: string | null; last_attempt_at: string | null;
  last_alerted_at: string | null; claimed_at: string | null;
  end_told: number;
  lift_suspended_at: string | null;
  lift_sent_at: string | null; last_prompted_at: string | null;
  // The restored message for this lift (migration 0028): its state, the sends claimed (the first
  // plus at most one resend), when the latest one was claimed, and when a person was asked to send
  // it by hand.
  restore_notice: RestoreNoticeState | null; restore_notice_attempts: number;
  restore_notice_at: string | null; restore_notice_alerted_at: string | null;
  // Keycast's status_version as read before the first lift attempted for this end (migration 0028).
  // Null when Keycast returned none.
  lift_keycast_version: number | null;
}

export type RestoreNoticeState = 'sending' | 'sent' | 'failed' | 'unconfirmed' | 'withheld';

// Automatic lifting is behind a switch, off unless the var is exactly "true". The lift is
// conditional on the relay suspension and the Keycast status it read, so a ban or a newer
// suspension landing in that window is not undone. The switch stays per environment, so each can turn
// lifting on once it has been checked there. When off, the timer only alerts when an end
// passes, a moderator unsuspends by hand, and the person is never told an end date. A missing
// or unrecognised value is off: fail closed.
export interface AutoLiftEnv { TIMED_SUSPENSION_AUTO_LIFT_ENABLED?: string }
export function autoLiftEnabled(env: AutoLiftEnv): boolean {
  return env.TIMED_SUSPENSION_AUTO_LIFT_ENABLED === 'true';
}

// Every ends_at comparison elsewhere must use datetime(ends_at): ISO text ('T') sorts after
// datetime('now') (' ') on the same day, so a lexical compare delays expiry to midnight.

// How a suspended_at the relay lists stands against a stored lift target, compared as times.
// Only a later one is a newer suspension, so only 'newer' means the target was replaced. An
// earlier one is consistent with the relay's list still catching up (a delete not yet on every
// replica, or a replica without the latest suspension) or with a bad target, so it is never a
// replacement: a failed attempt, retried, and alerted if it persists.
// The relay's conditional unsuspend is meant to draw the same line (funnelcake PR #1662, still in
// review: "Suspension changed" only for a newer stored suspension, a retryable error for an
// older one). Until that lands, the relay can answer "changed" for any difference, and the timer
// closes as replaced on that answer: these list checks cannot stop that.
// Both values must be valid times or the answer is 'unreadable', which is never a replacement
// either. Identical text is no exception: a value that is not a valid time names no suspension.
// suspendedAt stays as listed everywhere else (see SuspensionEntry): it is parsed only to compare.
export type ListedSuspensionOrder = 'same' | 'newer' | 'earlier' | 'unreadable';

// The relay lists RFC 3339 times (chrono's DateTime<Utc>, stored at millisecond precision). This
// accepts that form strictly: every calendar and clock field must be real (Date.parse would roll
// Nov 31 or hour 24 forward), an offset is Z or within +-23:59, and at most nine fraction digits,
// any past the third zero, as the relay's own parse of an expected value requires. The time in
// milliseconds, or null.
const RELAY_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
export function parseRelayTime(value: string): number | null {
  const match = RELAY_TIME.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const fraction = match[7] ?? '';
  if (/[1-9]/.test(fraction.slice(3))) return null;
  const [sign, offsetHours, offsetMinutes] = [match[8], Number(match[9] ?? 0), Number(match[10] ?? 0)];
  if (offsetHours > 23 || offsetMinutes > 59) return null;
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day
    || wall.getUTCHours() !== hour || wall.getUTCMinutes() !== minute || wall.getUTCSeconds() !== second) {
    return null;
  }
  const offsetMs = (sign === '-' ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * 60_000;
  return wall.getTime() + Number(fraction.padEnd(3, '0').slice(0, 3)) - offsetMs;
}
export function compareListedSuspension(listed: string, target: string): ListedSuspensionOrder {
  const l = parseRelayTime(listed);
  const t = parseRelayTime(target);
  if (l === null || t === null) return 'unreadable';
  return l > t ? 'newer' : l < t ? 'earlier' : 'same';
}

// Whether a listed suspension is newer than anything the record describes: later than both the
// record's start and its last end-date change. Relay Manager writes a record only after the relay
// answers, so the suspension a record is for is never later than the record, however slow that
// answer was. A later one is a suspension whose own record is missing: its call reported an error,
// its write failed, or its write has not happened yet. The record's end date is not for that one.
// The relay and this worker stamp these times from different clocks, hence the allowance. A record
// with no readable time describes nothing, so every suspension is newer than it.
const RECORD_CLOCK_ALLOWANCE_MS = 60_000;
function newerThanRecord(listed: string, row: Pick<SuspensionRecord, 'set_at' | 'changed_at'>): boolean {
  const l = parseRelayTime(listed);
  const known = [row.set_at, row.changed_at].map(t => (t === null ? null : parseRelayTime(t)) ?? -Infinity);
  return l !== null && l > Math.max(...known) + RECORD_CLOCK_ALLOWANCE_MS;
}

export async function getSuspensionRecord(db: D1Database, pubkey: string): Promise<SuspensionRecord | null> {
  return db.prepare('SELECT * FROM timed_suspensions WHERE pubkey = ?').bind(pubkey).first<SuspensionRecord>();
}

// Accounts still suspended: 'lifting' counts (a lift in flight, or a stuck claim, has not
// finished, and the account is still suspended on the relay). The tick selects its own due
// rows and does not use this.
const LISTED: readonly SuspensionRecordStatus[] = ['active', 'lifting', 'cancelled_ban'];
export async function listInForceSuspensions(db: D1Database): Promise<SuspensionRecord[]> {
  const { results } = await db.prepare(
    `SELECT * FROM timed_suspensions WHERE status IN (${LISTED.map(s => `'${s}'`).join(',')}) ORDER BY set_at`,
  ).all<SuspensionRecord>();
  return results;
}

// Whether the record is still the one the unban dialog showed ("ask again if it changed").
// The dialog reads listInForceSuspensions, so `shown` is a listed row's version, or null when
// it listed none for the account: null matches no row, or a row that list leaves out. Every
// write that changes the record's state bumps the version (the told-end flag writes deliberately
// do not), so an equal version is the same record state the dialog listed.
export function suspensionAsShown(row: SuspensionRecord | null, shown: number | null): boolean {
  if (shown === null) return row === null || !LISTED.includes(row.status);
  return row?.version === shown;
}

// A new suspension (or re-suspension) starts a clean active record, with no lift target: the
// relay suspension a failed lift aimed at is not this one. Refused ({ recorded: false }) while a
// lift is in flight: the tick's 'lifting' claim must not be overwritten mid-relay-call, or the
// lift would complete against a suspension the moderator just renewed (F12). One statement, so
// the status check and the write cannot be split by a claim. The upsert never writes end_told,
// so the flag carries over from the previous period; RETURNING reads it in the same statement
// as the replace, and no row comes back when the 'lifting' guard refused the write.
export type ReplaceResult = { recorded: false } | { recorded: true; endToldBefore: boolean; setAt: string };
export async function replaceSuspensionRecord(
  db: D1Database,
  a: { pubkey: string; endsAt: string | null; moderator: string | null },
): Promise<ReplaceResult> {
  const now = new Date().toISOString();
  const row = await db.prepare(`
    INSERT INTO timed_suspensions (pubkey, ends_at, status, set_by, set_at)
    VALUES (?, ?, 'active', ?, ?)
    ON CONFLICT(pubkey) DO UPDATE SET
      ends_at = excluded.ends_at, status = 'active', set_by = excluded.set_by, set_at = excluded.set_at,
      changed_by = NULL, changed_at = NULL, attempts = 0, last_error = NULL, last_attempt_at = NULL,
      last_alerted_at = NULL, claimed_at = NULL, lift_suspended_at = NULL, lift_sent_at = NULL, last_prompted_at = NULL,
      restore_notice = NULL, restore_notice_attempts = 0, restore_notice_at = NULL, restore_notice_alerted_at = NULL,
      lift_keycast_version = NULL, version = timed_suspensions.version + 1
    WHERE timed_suspensions.status <> 'lifting'
    RETURNING end_told, set_at
  `).bind(a.pubkey, a.endsAt, a.moderator, now).first<{ end_told: number; set_at: string }>();
  return row ? { recorded: true, endToldBefore: row.end_told === 1, setAt: row.set_at } : { recorded: false };
}

// True when a live record was ended. Terminal rows (and absent ones) are left alone. With
// `ifVersion`, only that version is ended, so a change landing since the caller read it wins.
// 'already_lifted' (an unban that found the account unsuspended) also leaves a lift in progress
// ('lifting', 'keycast_pending') to the tick: the lift that unban saw may be the tick's own, and
// ending the record would make the tick skip the restored message (and, for 'lifting', its
// auto_unsuspend_user row). 'cancelled_unsuspend' ends it: those callers send their own
// restored message when one is due, or alert when they cannot tell.
// The suspension has really ended, so the told end date is forgotten in the same write
// (end_told = 0): a close that does not apply keeps the flag, by construction.
export async function endSuspensionRecord(
  db: D1Database,
  pubkey: string,
  status: 'cancelled_unsuspend' | 'already_lifted',
  ifVersion?: number,
): Promise<boolean> {
  const live = status === 'already_lifted'
    ? `'active','cancelled_ban'`
    : `'active','lifting','keycast_pending','cancelled_ban'`;
  const res = await db.prepare(`
    UPDATE timed_suspensions SET status = ?, changed_by = NULL, changed_at = ?, end_told = 0, version = version + 1
    WHERE pubkey = ? AND status IN (${live})
      AND (? IS NULL OR version = ?)
  `).bind(status, new Date().toISOString(), pubkey, ifVersion ?? null, ifVersion ?? null).run();
  return res.meta.changes > 0;
}

export type ChangeEndResult =
  { kind: 'changed'; previousEndsAt: string | null; created: boolean; endToldBefore: boolean; setAt: string }
  | { kind: 'ending' } | { kind: 'conflict' };

// Read-then-write under a version guard, so a lift or a second moderator landing in between
// makes this write lose ('conflict') instead of silently overriding it. `ifShown` (the unban
// dialog's version, see suspensionAsShown) also makes it lose when the record has moved since
// that read; every write below compares against the version it checked. `ifVersion` is for a caller
// that read the record before it read the relay (null: there was no record): a record that has
// moved since, by a lift that finished in between, say, is a conflict too. Without it, the row a
// finished lift left would be taken for an old period and restarted on an unsuspended account.
export async function changeSuspensionEnd(
  db: D1Database,
  a: {
    pubkey: string; endsAt: string | null; moderator: string | null; ifShown?: number | null; ifVersion?: number | null;
    // The relay's suspended_at for the suspension the caller read, when it read one.
    relaySuspendedAt?: string | null;
  },
): Promise<ChangeEndResult> {
  const row = await getSuspensionRecord(db, a.pubkey);
  const now = new Date().toISOString();

  // The dialog's version first: a record that moved since (a tick claim included) is a
  // conflict, so the unban reports 'changed' as it does for the other choices.
  if (a.ifShown !== undefined && !suspensionAsShown(row, a.ifShown)) return { kind: 'conflict' };
  if (row && (row.status === 'lifting' || row.status === 'keycast_pending')) return { kind: 'ending' };
  if (a.ifVersion !== undefined && (row?.version ?? null) !== a.ifVersion) return { kind: 'conflict' };

  // The same relay suspension with a new end, so its lift target (lift_suspended_at) stays.
  // Unless the caller read a newer suspension on the relay (one whose record write failed): the
  // old target is cleared, so the end is not closed as replaced. An earlier suspended_at is the
  // list still catching up (compareListedSuspension) and keeps the target. The next lift then
  // targets the suspension the due tick reads, as for a row with no target, unless that one landed
  // after this edit (newerThanRecord: changed_at is what adopts the one standing now). The suspension
  // read is not stored as the target: a target means a lift was claimed, which this edit is not.
  // A stored target that is not a valid time is cleared too: no lift can be conditional on it, and
  // the tick's failure for it says to set the end date again.
  // The new end resets the attempts, and with them the evidence of a lift sent before it
  // (lift_sent_at, and the Keycast version read for it): a later "not suspended" is then not taken
  // for the timer's own late lift, and a person is asked to check (closeNotSuspended). The
  // manual-lift prompt stamp resets with the alert stamp, so the new end is prompted afresh.
  if (row && (row.status === 'active' || row.status === 'cancelled_ban')) {
    const stored = row.lift_suspended_at;
    const target = stored !== null && (parseRelayTime(stored) === null
      || (a.relaySuspendedAt && compareListedSuspension(a.relaySuspendedAt, stored) === 'newer')) ? null : stored;
    const won = await db.prepare(`
      UPDATE timed_suspensions
      SET ends_at = ?, changed_by = ?, changed_at = ?, status = 'active', attempts = 0, last_error = NULL,
          last_attempt_at = NULL, last_alerted_at = NULL, lift_suspended_at = ?, lift_sent_at = NULL,
          last_prompted_at = NULL, lift_keycast_version = NULL, version = version + 1
      WHERE pubkey = ? AND version = ?
      RETURNING end_told, set_at
    `).bind(a.endsAt, a.moderator, now, target, a.pubkey, row.version).first<{ end_told: number; set_at: string }>();
    return won
      ? { kind: 'changed', previousEndsAt: row.ends_at, created: false, endToldBefore: won.end_told === 1, setAt: won.set_at }
      : { kind: 'conflict' };
  }

  if (row) {
    // lifted / already_lifted / cancelled_unsuspend: a new suspension period starts here, so the
    // lift target from the old one is cleared. end_told is not reset: the person was told about
    // the earlier period, and the flag carries over.
    const won = await db.prepare(`
      UPDATE timed_suspensions
      SET ends_at = ?, status = 'active', set_by = ?, set_at = ?, changed_by = NULL, changed_at = NULL,
          attempts = 0, last_error = NULL, last_attempt_at = NULL, last_alerted_at = NULL, claimed_at = NULL,
          lift_suspended_at = NULL, lift_sent_at = NULL, last_prompted_at = NULL,
          restore_notice = NULL, restore_notice_attempts = 0, restore_notice_at = NULL, restore_notice_alerted_at = NULL,
          lift_keycast_version = NULL, version = version + 1
      WHERE pubkey = ? AND version = ?
      RETURNING end_told, set_at
    `).bind(a.endsAt, a.moderator, now, a.pubkey, row.version).first<{ end_told: number; set_at: string }>();
    return won
      ? { kind: 'changed', previousEndsAt: null, created: true, endToldBefore: won.end_told === 1, setAt: won.set_at }
      : { kind: 'conflict' };
  }

  const inserted = await db.prepare(`
    INSERT INTO timed_suspensions (pubkey, ends_at, status, set_by, set_at)
    VALUES (?, ?, 'active', ?, ?)
    ON CONFLICT(pubkey) DO NOTHING
    RETURNING end_told, set_at
  `).bind(a.pubkey, a.endsAt, a.moderator, now).first<{ end_told: number; set_at: string }>();
  return inserted
    ? { kind: 'changed', previousEndsAt: null, created: true, endToldBefore: inserted.end_told === 1, setAt: inserted.set_at }
    : { kind: 'conflict' };
}

type CasFields = Partial<Pick<SuspensionRecord,
  'status' | 'attempts' | 'last_error' | 'last_attempt_at' | 'last_alerted_at' | 'claimed_at' | 'end_told'
  | 'lift_suspended_at' | 'lift_sent_at' | 'last_prompted_at' | 'changed_by' | 'changed_at'
  | 'restore_notice' | 'restore_notice_attempts' | 'restore_notice_at' | 'restore_notice_alerted_at'
  | 'lift_keycast_version'>>;
const CAS_COLUMNS = [
  'status', 'attempts', 'last_error', 'last_attempt_at', 'last_alerted_at', 'claimed_at', 'end_told',
  'lift_suspended_at', 'lift_sent_at', 'last_prompted_at', 'changed_by', 'changed_at',
  'restore_notice', 'restore_notice_attempts', 'restore_notice_at', 'restore_notice_alerted_at',
  'lift_keycast_version',
] as const;

// Which notice the told-end flag describes: the period (`set_at`) and the end date (`ends_at`)
// it announced. `ends_at` matters because a late acknowledgement of a dated notice, arriving
// after the unban path set ends_at to NULL, must mark nothing. NULL is matched with IS.
// `liftSuspendedAt`, when set, restricts clearing to while the row still holds that stale lift
// target, so a late withdrawal acknowledgement cannot erase `end_told` after a concurrent
// explicit resume cleared `lift_suspended_at` and re-announced the same date. `changedAt`, when
// set, does the same where there is no target: an adopting resume or a new end moves changed_at.
export type EndToldKey = {
  pubkey: string; setAt: string; endsAt: string | null; liftSuspendedAt?: string; changedAt?: string | null;
};

// Sets the flag on exactly the record instance the notice was sent for. Does not touch
// `version`: the flag is bookkeeping, and bumping it would make an in-flight CAS lose for nothing.
// Setting it (told = 1) also needs a live record: every write that ends a suspension leaves
// set_at and ends_at as they were, so a dated notice acknowledged after the suspension ended
// would otherwise mark the ended record, and a later undated suspend would withdraw a date
// from someone already restored. 'lifting' counts as live (the lift has not landed yet);
// 'keycast_pending' does not (the relay lift has landed). Clearing (told = 0) is always safe
// except when a stale-target withdrawal races an explicit resume adopting the same date
// (guarded by `liftSuspendedAt` or `changedAt`).
export async function markEndTold(db: D1Database, key: EndToldKey, told: 0 | 1): Promise<boolean> {
  const live = told === 1 ? ` AND status IN ('active','lifting','cancelled_ban')` : '';
  const target = key.liftSuspendedAt !== undefined ? ' AND lift_suspended_at = ?' : '';
  const changed = key.changedAt !== undefined ? ' AND changed_at IS ?' : '';
  const bindings = [
    told, key.pubkey, key.setAt, key.endsAt,
    ...(key.liftSuspendedAt !== undefined ? [key.liftSuspendedAt] : []),
    ...(key.changedAt !== undefined ? [key.changedAt] : []),
  ];
  const res = await db.prepare(
    `UPDATE timed_suspensions SET end_told = ? WHERE pubkey = ? AND set_at = ? AND ends_at IS ?${live}${target}${changed}`,
  ).bind(...bindings).run();
  return res.meta.changes > 0;
}

// Best effort: a failure here never blocks the action that called it. Never bumps `version`.
// Only the record instance `setAt` names is written, so a re-suspend that replaced the record
// since the caller read it keeps its own flag. For the tick's restore, which goes out before
// the record reaches 'lifted'. The writes that end a live record clear the flag themselves,
// except the timer's closes that leave a newer suspension standing (a replaced suspension, a
// held-back restore), which keep it; see clearEndedEndTold for clearing an ended record.
// False only when that record instance is gone (a re-suspend replaced it); a failed write is true,
// because it shows nothing about the record.
export async function clearEndTold(db: D1Database, pubkey: string, setAt: string): Promise<boolean> {
  try {
    const res = await db.prepare('UPDATE timed_suspensions SET end_told = 0 WHERE pubkey = ? AND set_at = ?').bind(pubkey, setAt).run();
    return res.meta.changes > 0;
  } catch (error) {
    console.error('[clearEndTold] Failed to clear the told-end flag:', error);
    return true;
  }
}

// After a suspension really ends while the timed record has already ended (manual Unsuspend,
// unban End now, an unban that finds the account no longer suspended). The ending write does not
// touch an ended record. Most closes clear the flag themselves, but the timer's closes that leave
// a newer suspension standing (a replaced suspension, a held-back restore) keep it, because that
// newer suspension still holds the person. Once it ends too, the flag goes here. Only ended
// statuses are written: a re-suspend makes the record active again, so a flag set for it is never
// wiped. Best effort, never throws, never bumps `version`.
export async function clearEndedEndTold(db: D1Database, pubkey: string, ifVersion?: number): Promise<void> {
  try {
    await db.prepare(`
      UPDATE timed_suspensions SET end_told = 0
      WHERE pubkey = ? AND status IN ('lifted','already_lifted','cancelled_unsuspend')
        AND (? IS NULL OR version = ?)
    `).bind(pubkey, ifVersion ?? null, ifVersion ?? null).run();
  } catch (error) {
    console.error('[clearEndedEndTold] Failed to clear the told-end flag:', error);
  }
}

// Compare-and-swap on the version the caller read. False means someone else got there first.
export async function casSuspensionRecord(
  db: D1Database,
  pubkey: string,
  expectedVersion: number,
  set: CasFields,
): Promise<boolean> {
  // undefined means leave the column alone; an explicit null clears it.
  const cols = CAS_COLUMNS.filter(c => set[c] !== undefined);
  const assignments = [...cols.map(c => `${c} = ?`), 'version = version + 1'].join(', ');
  const values = cols.map(c => set[c] as string | number | null);
  const res = await db.prepare(`UPDATE timed_suspensions SET ${assignments} WHERE pubkey = ? AND version = ?`)
    .bind(...values, pubkey, expectedVersion).run();
  return res.meta.changes > 0;
}

// Records what became of a restored message against the send's own claim, not the record version:
// another tick can settle the lift while the send is in flight, and losing a 'sent' then would send
// the message twice. Only the claim it answers is written: the same suspension (set_at) and the
// same send, still 'sending'. Bumps the version, so a resend that read the claim as unanswered loses.
async function recordNoticeOutcome(
  db: D1Database, claim: { pubkey: string; setAt: string; attempt: number }, state: RestoreNoticeState,
): Promise<void> {
  await db.prepare(`
    UPDATE timed_suspensions SET restore_notice = ?, version = version + 1
    WHERE pubkey = ? AND set_at = ? AND restore_notice = 'sending' AND restore_notice_attempts = ?
  `).bind(state, claim.pubkey, claim.setAt, claim.attempt).run();
}

type SuspensionDecision = { pubkey: string; action: string; reason: string; moderator: string | null; human: boolean };
const decisionInsert = (db: D1Database, a: SuspensionDecision) => db.prepare(`
      INSERT INTO moderation_decisions (target_type, target_id, action, reason, moderator_pubkey)
      VALUES ('pubkey', ?, ?, ?, ?)
    `).bind(a.pubkey, a.action, a.reason, a.moderator);

// Best effort: a failure here never blocks the suspension change itself. Only a human action
// marks the account human reviewed; the timer's own rows must not. False also covers a failed
// markHumanReviewed: deliberately stricter than handleLogDecision, because that mark is what
// stops auto-hide overriding the decision.
export async function recordSuspensionDecision(db: D1Database, a: SuspensionDecision): Promise<boolean> {
  try {
    await decisionInsert(db, a).run();
    if (a.human && !(await markHumanReviewed(db, 'pubkey', a.pubkey))) return false;
    return true;
  } catch (error) {
    console.error('[recordSuspensionDecision] Failed to record decision:', error);
    return false;
  }
}

// A human suspend that came with a message: the decision and the message in one transaction, so a
// message always has its decision. If that fails the decision is recorded alone, because it
// matters more; after a failure that did commit, the history shows the suspension twice.
export async function recordSuspensionWithMessage(
  db: D1Database,
  a: Omit<SuspensionDecision, 'human'>,
  message: SuspensionMessage,
): Promise<{ decisionRecorded: boolean; messageRecorded: boolean }> {
  const decision = { ...a, human: true };
  try {
    await db.batch([
      decisionInsert(db, decision),
      db.prepare(`
        INSERT INTO suspension_messages (decision_id, reason, qualifier, ban_warning, note)
        VALUES (last_insert_rowid(), ?, ?, ?, ?)
      `).bind(message.reason, message.qualifier ?? null, message.banWarning ? 1 : 0, message.note ?? null),
    ]);
  } catch (error) {
    // The name only: the failing statement holds the note.
    console.error('[recordSuspensionWithMessage] Failed to save the suspension message:', errorNameOnly(error));
    return { decisionRecorded: await recordSuspensionDecision(db, decision), messageRecorded: false };
  }
  return { decisionRecorded: await markHumanReviewed(db, 'pubkey', a.pubkey), messageRecorded: true };
}

// An account's decisions, newest first, each with the message its suspension was given. Relay
// Manager's only read that returns the note.
export async function readDecisionsWithMessages(
  db: D1Database,
  targetId: string,
  targetType?: 'address',
): Promise<Record<string, unknown>[]> {
  type MessageColumns = { m_reason: string | null; m_qualifier: string | null; m_ban_warning: number | null; m_note: string | null };
  const { results } = await db.prepare(`
    SELECT d.*, m.reason AS m_reason, m.qualifier AS m_qualifier, m.ban_warning AS m_ban_warning,
      CASE WHEN ${SUSPENSION_NOTE_EXPIRED} THEN NULL ELSE m.note END AS m_note
    FROM moderation_decisions d LEFT JOIN suspension_messages m ON m.decision_id = d.id
    WHERE d.target_id = ? ${targetType ? 'AND d.target_type = ?' : ''}
    ORDER BY d.created_at DESC, d.id DESC
  `).bind(...(targetType ? [targetId, targetType] : [targetId])).all<Record<string, unknown> & MessageColumns>();
  return results.map(({ m_reason, m_qualifier, m_ban_warning, m_note, ...decision }) => ({
    ...decision,
    ...(m_reason !== null && {
      suspension_message: {
        reason: m_reason,
        ...(m_qualifier !== null && { qualifier: m_qualifier }),
        ...(m_ban_warning === 1 && { banWarning: true }),
        ...(m_note !== null && { note: m_note }),
      },
    }),
  }));
}

// The row must be one still in force (see listInForceSuspensions): any status other than
// cancelled_ban reads as active here.
export function toSuspensionView(r: SuspensionRecord): TimedSuspensionView {
  return {
    pubkey: r.pubkey,
    endsAt: r.ends_at,
    // A lift in flight still leaves the account suspended, so it reads as active.
    status: r.status === 'cancelled_ban' ? 'cancelled_ban' : 'active',
    setBy: r.set_by,
    setAt: r.set_at,
    changedAt: r.changed_at,
    version: r.version,
  };
}

// ---------------------------------------------------------------------------
// I/O seam. Built in index.ts (liveSuspensionIo), where notifyModerationService
// lives, so this module never imports index.ts; tests pass fakes.
// ---------------------------------------------------------------------------

export type AccountNoticeAction =
  'ACCOUNT_SUSPENDED' | 'ACCOUNT_BANNED' | 'ACCOUNT_RESTORED' | 'ACCOUNT_SUSPENSION_CHANGED';
// Passed as a notice's end to say the suspension no longer has one (moderation-service takes it
// as `endDateWithdrawn: true` on ACCOUNT_SUSPENSION_CHANGED). A moderation-service that predates
// the field answers 400, which notifyModerationService logs and reports as not sent.
export const END_WITHDRAWN = { withdrawn: true } as const;
// The reason sent with END_WITHDRAWN, by every path that withdraws a told end date.
export const WITHDRAWN_REASON = 'Suspension end date withdrawn';
// Matched structurally, so any `{ withdrawn: true }` is honoured, not only this constant.
export type NoticeEnd = string | { withdrawn: true };
export type KeycastStatusRead = 'active' | 'suspended' | 'banned' | 'none' | 'unknown';
// The timer's Keycast read: the status plus Keycast's status_version, or null when Keycast does
// not return one (a build without it) or the status was not readable.
export type KeycastStatusVersioned = { status: KeycastStatusRead; version: number | null };
// What became of a restored message: delivered (dm_sent true), certainly not delivered, or not
// known (a network error, an unexpected answer: it may have gone out). 'timed_out' is not known
// either, told apart because it means the message service is not answering (Phase 2b stops on it).
export type NoticeOutcome = 'sent' | 'not_sent' | 'unknown' | 'timed_out';

export type ConditionalLift =
  | { outcome: 'lifted' }
  | { outcome: 'not_suspended' }
  | { outcome: 'changed' }
  | { outcome: 'failed'; error: string };

export interface SuspensionIo {
  readBan(pubkey: string): Promise<boolean | 'unknown'>;
  readSuspension(pubkey: string): Promise<SuspensionEntry | 'unknown'>;
  readKeycastStatus(pubkey: string): Promise<KeycastStatusRead>;
  // The timer only: the same read, with Keycast's status_version for a conditional activate.
  readKeycastStatusVersioned(pubkey: string): Promise<KeycastStatusVersioned>;
  hasOpenAgeReviewCase(pubkey: string): Promise<boolean>; // throws when it cannot tell
  relayUnsuspend(pubkey: string): Promise<{ success: boolean; error?: string }>;
  // Lifts only if the relay's current suspension is still `expectedSuspendedAt`. Never throws.
  relayUnsuspendIf(pubkey: string, expectedSuspendedAt: string): Promise<ConditionalLift>;
  keycastActivate(
    pubkey: string, actor?: string, opts?: { expectedStatus?: 'suspended'; expectedVersion?: number | null },
  ): Promise<KeycastResult>;
  keycastSuspend(pubkey: string, actor?: string): Promise<KeycastResult>;
  // Resolves true only when moderation-service accepted the send (dm_sent true).
  notify(pubkey: string, action: AccountNoticeAction, reason: string, end?: NoticeEnd): Promise<boolean>;
  // The timer's restored message: what became of it. Never rejects.
  notifyOutcome(pubkey: string, action: AccountNoticeAction, reason: string): Promise<NoticeOutcome>;
  alert(text: string): Promise<boolean>;
}

export type KeycastLeg = 'ok' | 'not_applicable' | 'failed' | 'conflict';

// A synchronous throw becomes a rejection, so allSettled sees it like any other failure.
function started<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return fn();
  } catch (error) {
    return Promise.reject(error);
  }
}

// Maps a settled Keycast activate to the leg. Never throws.
function keycastLegOf(fn: string, pubkey: string, keycast: PromiseSettledResult<KeycastResult>): KeycastLeg {
  if (keycast.status === 'rejected') {
    console.error(`[${fn}] Keycast activate threw for ${pubkey}:`, keycast.reason);
    return 'failed';
  }
  const res = keycast.value;
  if (res.success) return 'ok';
  // Only with a precondition (the timer). A handled outcome, not an error: the timer decides what
  // it means after a re-read, where it settles the lift.
  if (res.conflict) return 'conflict';
  if (res.notFound) {
    // Self-custody: no Keycast account, and the relay lift is the whole restore (#269).
    console.log(`[${fn}] Keycast activate not applicable for ${pubkey}: no keycast account`);
    return 'not_applicable';
  }
  console.error(`[${fn}] Keycast activate failed for ${pubkey}: ${res.error}`);
  return 'failed';
}

// What follows a relay unsuspend on the moderator paths (manual Unsuspend, unban, End now): the
// one "restored" notice and Keycast back to active, started together. Never throws. The notice
// has no timeout and waitUntil work is cut off about 30s after the response, so a slow
// moderation-service must not hold the Keycast step back, and neither leg's failure stops the
// other. Keycast is activated unconditionally: a moderator's restore stands over whatever Keycast
// holds. The timer uses restoreAfterTimedLift.
export async function restoreAfterLift(
  io: SuspensionIo,
  pubkey: string,
  a: { reason: string; moderator?: string },
): Promise<KeycastLeg> {
  const [notice, keycast] = await Promise.allSettled([
    started(() => io.notify(pubkey, 'ACCOUNT_RESTORED', a.reason)),
    started(() => io.keycastActivate(pubkey, a.moderator)),
  ]);
  if (notice.status === 'rejected') {
    console.error(`[restoreAfterLift] restored notice failed for ${pubkey}:`, notice.reason);
  }
  return keycastLegOf('restoreAfterLift', pubkey, keycast);
}

// The timer's restore after its relay lift: the restored notice and a conditional Keycast
// activate, started together as in restoreAfterLift. Keycast activates only an account still
// suspended and, when the timer's read returned a status_version, still at that version: a
// re-suspend landing between the read and a slow activate moves the version, so the activate is
// refused ('conflict') instead of undoing it. expectedVersion null (a Keycast without the field)
// leaves the status-only check. Returns what became of the notice so the timer can record it.
// Never throws.
export async function restoreAfterTimedLift(
  io: SuspensionIo,
  pubkey: string,
  a: { reason: string; expectedVersion: number | null },
): Promise<{ keycast: KeycastLeg; notice: NoticeOutcome }> {
  const [notice, keycast] = await Promise.allSettled([
    started(() => io.notifyOutcome(pubkey, 'ACCOUNT_RESTORED', a.reason)),
    started(() => io.keycastActivate(pubkey, undefined, { expectedStatus: 'suspended', expectedVersion: a.expectedVersion })),
  ]);
  if (notice.status === 'rejected') {
    console.error(`[restoreAfterTimedLift] restored notice failed for ${pubkey}:`, notice.reason);
  }
  return {
    keycast: keycastLegOf('restoreAfterTimedLift', pubkey, keycast),
    notice: notice.status === 'fulfilled' && (notice.value === 'sent' || notice.value === 'not_sent') ? notice.value : 'unknown',
  };
}

// After a manual Unsuspend. The relay suspension is gone, but a ban may still stand: the
// Suspended tab offers Unsuspend on a banned row, and keycastActivate also lifts a Keycast
// ban. So the restore runs only on a confirmed "not banned"; a ban gets neither the notice
// nor Keycast, and an unreadable ban list gets neither plus an alert, so a person checks.
// Never throws.
export async function restoreAfterManualUnsuspend(
  io: SuspensionIo,
  pubkey: string,
  a: { reason: string; moderator?: string; environment?: string },
): Promise<void> {
  let ban: boolean | 'unknown';
  try {
    ban = await io.readBan(pubkey);
  } catch (error) {
    console.error(`[restoreAfterManualUnsuspend] ban read threw for ${pubkey}:`, error);
    ban = 'unknown';
  }
  if (ban === false) {
    await restoreAfterLift(io, pubkey, { reason: a.reason, moderator: a.moderator });
    return;
  }
  if (ban === true) {
    console.log(`[restoreAfterManualUnsuspend] ${pubkey} is banned: no restored notice and no Keycast change`);
    return;
  }
  console.error(`[restoreAfterManualUnsuspend] ban list unreadable for ${pubkey}: no restored notice and no Keycast change`);
  try {
    await io.alert(`:warning: [${a.environment ?? 'unknown'}] An Unsuspend of ${pubkey} could not read the relay ban list, `
      + 'so no restored message was sent and Keycast was left as it is. If the account is not banned, '
      + 'set Keycast active and send the restored message by hand.');
  } catch (error) {
    console.error(`[restoreAfterManualUnsuspend] alert threw for ${pubkey}:`, error);
  }
}

// ---------------------------------------------------------------------------
// Unban: what happens to a running suspension.
// ---------------------------------------------------------------------------

// Never rejects: every Keycast result is logged and swallowed, like enforceKeycastState.
function keycastLeg(op: string, pubkey: string, fn: () => Promise<KeycastResult>): Promise<void> {
  return fn().then(res => {
    if (res.notFound) console.log(`[applyUnbanChoice] Keycast ${op} not applicable for ${pubkey}: no keycast account`);
    else if (!res.success) console.error(`[applyUnbanChoice] Keycast ${op} failed for ${pubkey}: ${res.error}`);
  }).catch(error => console.error(`[applyUnbanChoice] Keycast ${op} threw for ${pubkey}:`, error));
}

// Never rejects. `onSent` runs only once moderation-service accepted the send (notify resolved
// true), to record what the person was told; its failure is logged, never thrown.
function noticeLeg(
  io: SuspensionIo, pubkey: string, action: AccountNoticeAction, reason: string, end?: NoticeEnd,
  onSent?: () => Promise<unknown>, tag = 'applyUnbanChoice',
): Promise<void> {
  return io.notify(pubkey, action, reason, end)
    .then(async sent => {
      if (!sent || !onSent) return;
      try {
        await onSent();
      } catch (error) {
        console.error(`[${tag}] recording the ${action} notice failed for ${pubkey}:`, error);
      }
    })
    .catch(error => console.error(`[${tag}] ${action} notice failed for ${pubkey}:`, error));
}

const IN_FORCE: readonly SuspensionRecordStatus[] = ['active', 'lifting', 'keycast_pending', 'cancelled_ban'];
// Records whose suspension is being lifted or has ended: after a change during the relay unban,
// "left as it was" would be untrue for these, so the unban answers unknown.
const LIFTING_OR_ENDED: readonly SuspensionRecordStatus[] =
  ['lifting', 'keycast_pending', 'lifted', 'already_lifted', 'cancelled_unsuspend'];

export interface UnbanChoiceResult {
  state: UnbanSuspensionState;
  endsAt?: string | null;
  decisionRecorded?: boolean;
  // Best-effort legs (Keycast, notices) already started; the caller keeps them alive.
  waitUntil: Promise<unknown>[];
}

// Runs after the relay unban succeeded. The relay's suspended list is read fresh and is the
// source of truth: 'unknown' never reads as "not suspended", so an unreadable list touches
// nothing. Only for a canonical lowercase pubkey: record keys and relay writes are byte-exact,
// so a differently-cased target could report "ended" while the account stays suspended (F8);
// the caller enforces that. Never throws.
// shownVersion: the timer version the unban dialog showed (null: it showed none). The caller
// refuses a stale one before the relay unban; this re-checks it against a change landing
// during that call. A moved record gets 'changed': no timer write and no message, with Keycast
// following the relay to suspended, or 'unknown' with Keycast left as it is while a lift is
// running (see changedSince). Undefined (callers that send none) checks nothing.
export async function applyUnbanChoice(
  db: D1Database | undefined,
  io: SuspensionIo,
  pubkey: string,
  choice: UnbanSuspensionChoice | undefined,
  a: { moderator?: string; now: Date; environment?: string; shownVersion?: number | null; autoLift: boolean },
): Promise<UnbanChoiceResult> {
  const waitUntil: Promise<unknown>[] = [];
  const moderator = a.moderator ?? null;
  // Only an explicit choice is a decision worth a row; the default is not.
  const decide = (action: string, reason: string) =>
    choice !== undefined && db
      ? recordSuspensionDecision(db, { pubkey, action, reason, moderator, human: true })
      : Promise.resolve<boolean | undefined>(undefined);
  const unknown = (): UnbanChoiceResult => ({ state: 'unknown', waitUntil });
  const changed = (): UnbanChoiceResult => ({ state: 'changed', waitUntil });
  const shownVersion = a.shownVersion;
  // Keycast is left as it is (still banned, after a ban), which is the safe side but changes
  // what every unban used to do. Callers that never show the outcome (moderation-service
  // allow_pubkey, EventDetail, DebugPanel) would leave no other trace, so a person is told.
  const listUnreadable = async (): Promise<UnbanChoiceResult> => {
    try {
      await io.alert(`:warning: [${a.environment ?? 'unknown'}] An unban of ${pubkey} could not read the relay `
        + 'suspended list, so Keycast was left as it is and any suspension choice was not applied. '
        + 'Check its relay suspension and Keycast status.');
    } catch (error) {
      console.error(`[applyUnbanChoice] alert threw for ${pubkey}:`, error);
    }
    return unknown();
  };

  // Snapshot an already-ended record's version before reading the relay, so the !entry.suspended
  // branch below only clears end_told on a record that was already ended before this check, never
  // on one a concurrent timer close (such as closeReplaced) transitioned after the relay read.
  let endedBeforeVersion: number | null = null;
  if (db && typeof shownVersion !== 'number') {
    try {
      const before = await db.prepare('SELECT status, version FROM timed_suspensions WHERE pubkey = ?')
        .bind(pubkey).first<{ status: string; version: number }>();
      if (before && (before.status === 'lifted' || before.status === 'already_lifted' || before.status === 'cancelled_unsuspend')) {
        endedBeforeVersion = before.version;
      }
    } catch (error) {
      console.error(`[applyUnbanChoice] pre-read of ended record failed for ${pubkey}:`, error);
    }
  }

  let entry: Awaited<ReturnType<SuspensionIo['readSuspension']>>;
  try {
    entry = await io.readSuspension(pubkey);
  } catch (error) {
    console.error(`[applyUnbanChoice] suspension read threw for ${pubkey}:`, error);
    return listUnreadable();
  }
  if (entry === 'unknown') {
    console.error(`[applyUnbanChoice] suspended list unreadable for ${pubkey}; Keycast left as it is`);
    return listUnreadable();
  }

  if (!entry.suspended) {
    // Today's behavior: the unban restores the Keycast account. The relay says not suspended,
    // so Keycast follows it even when the record below is left open.
    waitUntil.push(keycastLeg('unban', pubkey, () => io.keycastActivate(pubkey, a.moderator)));
    // Only the record the dialog showed is closed, as in the other branches: a re-suspend whose
    // record landed during the relay unban keeps its timer. A dialog that showed none (null)
    // closes nothing, since any record this could close is one it did not show.
    if (db && shownVersion !== null) {
      try {
        // A lift in progress is left to the tick to finish; this branch sends no message of its own.
        // A close that wins forgets the told end date in the same write; a lift in progress or a
        // moved record keeps the flag.
        await endSuspensionRecord(db, pubkey, 'already_lifted', shownVersion);
      } catch (error) {
        console.error(`[applyUnbanChoice] closing the record failed for ${pubkey}:`, error);
      }
    }
    // The relay no longer lists the account as suspended (one read), so its suspensions have
    // ended. A record the timer had already closed as replaced before this check kept the told end
    // date while the newer suspension stood; that one is over too, so the date goes on that exact
    // version. A record that transitioned to an ended status after the pre-read (for example,
    // closeReplaced for an intervening suspension) is left alone.
    if (db && endedBeforeVersion !== null) await clearEndedEndTold(db, pubkey, endedBeforeVersion);
    return { state: 'not_suspended', waitUntil };
  }

  const resuspend = () => waitUntil.push(keycastLeg('suspend', pubkey, () => io.keycastSuspend(pubkey, a.moderator)));

  // For a caller about to suspend in Keycast without another write to the record. False when no
  // running or paused timer was there to write: a lift in progress and an ended record are left alone.
  const forgetLiftVersion = async (d1: D1Database): Promise<boolean> => (await d1.prepare(`
    UPDATE timed_suspensions SET lift_keycast_version = NULL, version = version + 1
    WHERE pubkey = ? AND status IN ('active','cancelled_ban')
  `).bind(pubkey).run()).meta.changes > 0;

  // The record moved during the relay unban, so no choice is applied and the timer and the
  // person's messages are left as they are. The relay suspension still stands (read above), so
  // Keycast follows it to suspended, as for end_failed. Left banned, the timer would not lift it
  // (it alerts instead) and Change end date would refuse it, with no Unban offered (the relay is
  // not banned): a stuck timer. Keycast's signing gate treats banned and suspended alike, so the
  // account is no less restricted.
  // Not while a lift is running: the timer sets Keycast active when it finishes, and a suspend
  // landing after that would never be repaired, so Keycast is left as it is and the outcome is
  // unknown ("left as it was" would be untrue). One statement bumps the version only where no
  // lift is running, so a tick that read the row before it loses its claim rather than racing
  // this suspend. It also forgets the Keycast version of an earlier lift attempt, which this
  // suspend moves. A suspension that ended during the relay unban (lifted, already_lifted,
  // cancelled_unsuspend) is unknown for the same reason as one lifting, and is left as it is,
  // Keycast included: whatever ended it owns the restore.
  const changedSince = async (d1: D1Database): Promise<UnbanChoiceResult> => {
    try {
      if (await forgetLiftVersion(d1)) {
        resuspend();
        return changed();
      }
      const row = await getSuspensionRecord(d1, pubkey);
      return row && LIFTING_OR_ENDED.includes(row.status) ? unknown() : changed();
    } catch (error) {
      console.error(`[applyUnbanChoice] record check after a change failed for ${pubkey}:`, error);
      return unknown();
    }
  };

  if (choice === 'end_now') {
    // Checked before the relay unsuspend, which cannot be taken back.
    if (db && shownVersion !== undefined) {
      try {
        if (!suspensionAsShown(await getSuspensionRecord(db, pubkey), shownVersion)) return changedSince(db);
      } catch (error) {
        console.error(`[applyUnbanChoice] record read failed for ${pubkey}:`, error);
        return unknown();
      }
    }
    const lifted = await io.relayUnsuspend(pubkey).catch(error => ({
      success: false, error: error instanceof Error ? error.message : String(error),
    }));
    if (!lifted.success) {
      // The unban happened; the suspension did not end. Keycast follows the relay: suspended.
      console.error(`[applyUnbanChoice] relay unsuspend failed for ${pubkey}: ${lifted.error}`);
      // Best effort, before the suspend as in changedSince: kept, the version would refuse the
      // timer's next activate, with Keycast left suspended after the person is told otherwise.
      if (db) {
        try {
          await forgetLiftVersion(db);
        } catch (error) {
          console.error(`[applyUnbanChoice] forgetting the Keycast version failed for ${pubkey}:`, error);
        }
      }
      resuspend();
      return { state: 'end_failed', waitUntil };
    }
    // Why the restore is withheld, when it is: the record moved, or could not be checked.
    let withheld: 'changed' | 'unchecked' | null = null;
    if (db && shownVersion === undefined) {
      try {
        await endSuspensionRecord(db, pubkey, 'cancelled_unsuspend');
      } catch (error) {
        // When the timer reaches the record it finds the account not suspended and usually
        // closes it with no message. If its own earlier attempt is on record (a counted failure
        // with a target stored), it finishes that as a late-landed lift instead: a second
        // restored message, and a Keycast activate that acts only on an account still suspended.
        console.error(`[applyUnbanChoice] cancelling the timer failed for ${pubkey}:`, error);
      }
    } else if (db && shownVersion !== undefined) {
      // Re-read and end only the version read here, so a change that landed during the relay
      // unsuspend (another moderator's end date, or a re-suspend whose relay call may have
      // landed after ours) is neither overwritten nor followed by a restore. A D1 error leaves
      // the record unverified, so it fails closed the same way.
      try {
        const after = await getSuspensionRecord(db, pubkey);
        if (!suspensionAsShown(after, shownVersion)) withheld = 'changed';
        else if (after && IN_FORCE.includes(after.status)
          && !(await endSuspensionRecord(db, pubkey, 'cancelled_unsuspend', after.version))) withheld = 'changed';
      } catch (error) {
        console.error(`[applyUnbanChoice] record check after the relay unsuspend failed for ${pubkey}:`, error);
        withheld = 'unchecked';
      }
    }
    if (withheld) {
      // The relay lift has landed and cannot be taken back, so 'changed' ("left as it was")
      // would be untrue: the account's state is unknown. No restored message and Keycast left
      // as it is (still banned, the safe side), and a person checks.
      console.error(`[applyUnbanChoice] ${pubkey}: suspension record ${withheld} after the relay unsuspend; no restore`);
      const what = withheld === 'changed' ? 'changed while that happened' : 'could not be checked afterwards';
      try {
        await io.alert(`:warning: [${a.environment ?? 'unknown'}] An unban of ${pubkey} ended its relay suspension, `
          + `but its suspension record ${what}, so no restored message was sent and Keycast `
          + 'was left as it is. Check its relay suspension and Keycast status.');
      } catch (error) {
        console.error(`[applyUnbanChoice] alert threw for ${pubkey}:`, error);
      }
      return unknown();
    }
    // The suspension really ended. A live record's told end date was forgotten by the write that
    // ended it; a record that had already ended may still hold it (clearEndedEndTold never throws).
    if (db) await clearEndedEndTold(db, pubkey);
    waitUntil.push(restoreAfterLift(io, pubkey, { reason: 'Account restored by moderator', moderator: a.moderator }));
    const decisionRecorded = await decide(SUSPENSION_ACTIONS.unsuspend, 'Unbanned; suspension ended');
    return { state: 'ended', decisionRecorded, waitUntil };
  }

  if (choice === 'open_ended') {
    // Set when the person was told an end date that this choice takes away.
    let withdraw: (() => Promise<unknown>) | null = null;
    if (db) {
      try {
        const res = await changeSuspensionEnd(db, { pubkey, endsAt: null, moderator, ifShown: shownVersion });
        // F7: a lift in flight or a concurrent edit wins; change nothing further.
        if (res.kind === 'conflict' && shownVersion !== undefined) return changedSince(db);
        if (res.kind !== 'changed') return unknown();
        // Gated by the told flag, not the switch: the withdrawal states no date. Never for an
        // age_review relay row (the age-review flow owns its messages).
        if (res.endToldBefore && entry.reason !== 'age_review') {
          const key = { pubkey, setAt: res.setAt, endsAt: null };
          withdraw = () => markEndTold(db, key, 0);
        }
      } catch (error) {
        console.error(`[applyUnbanChoice] record write failed for ${pubkey}:`, error);
        return unknown();
      }
    }
    resuspend();
    // One message: the withdrawal replaces the plain notice, never both.
    waitUntil.push(withdraw
      ? noticeLeg(io, pubkey, 'ACCOUNT_SUSPENSION_CHANGED', WITHDRAWN_REASON, END_WITHDRAWN, withdraw)
      : noticeLeg(io, pubkey, 'ACCOUNT_SUSPENDED', 'Suspension continues with no end date'));
    const decisionRecorded = await decide(SUSPENSION_ACTIONS.change, 'Unbanned; suspended with no end date');
    return { state: 'open_ended', endsAt: null, decisionRecorded, waitUntil };
  }

  // resume, and the default when no choice was sent. The end stays as it is, so it is never
  // rewritten (nor changed_by, unless the resume adopts a newer suspension, below): only a
  // cancelled_ban row needs its status back to active.
  // Every write compares against the version read here, so a moderator's change or a timer
  // claim landing since wins (F7) rather than being overwritten with this read's end.
  let endsAt: string | null = null;
  let reactivated = false;
  // The resumed record, for the told-end flag: set_at plus ends_at name the notice it describes.
  let resumed: { setAt: string; changedAt: string | null; endTold: boolean } | null = null;
  // Kept targets that no longer identify a suspension this timer can lift.
  let keptUnusableTarget: string | null = null;
  // The relay lists a suspension newer than the record, with no target naming it, and this unban
  // does not adopt it: the timer will refuse to lift it at this end (newerThanRecord).
  let unadopted = false;
  if (db) {
    try {
      const row = await getSuspensionRecord(db, pubkey);
      if (shownVersion !== undefined && !suspensionAsShown(row, shownVersion)) return changedSince(db);
      if (row && IN_FORCE.includes(row.status)) {
        // A lift in flight wins (F7).
        if (row.status === 'lifting' || row.status === 'keycast_pending') return unknown();
        endsAt = row.ends_at;
        resumed = { setAt: row.set_at, changedAt: row.changed_at, endTold: row.end_told === 1 };
        if (endsAt !== null || row.status === 'cancelled_ban') {
          // An active row otherwise changes nothing but its version: a tick that read it before
          // this unban then loses its claim and re-reads next time, after this unban's Keycast
          // suspend, rather than racing it.
          // As in changeSuspensionEnd: when a moderator explicitly resumes and the person is about
          // to be told a future end date (autoLift on, non-age-review), clear an older lift target
          // if the relay lists a newer suspension (one whose record write failed), so the end the
          // person is told is not later closed as replaced. A choice-less unban (allow_pubkey,
          // Coop) or a resume that tells no end date (autoLift off, past end, age_review) keeps the
          // target so the tick still closes the superseded timer as replaced. An earlier
          // suspended_at is the list still catching up, not a newer suspension: the tick will still
          // lift this timer, so neither applies (compareListedSuspension).
          const newerOnRelay = row.lift_suspended_at !== null && entry.suspendedAt !== null
            && compareListedSuspension(entry.suspendedAt, row.lift_suspended_at) === 'newer';
          const willTellEnd = choice === 'resume' && a.autoLift && endsAt !== null
            && new Date(endsAt).getTime() > a.now.getTime() && entry.reason !== 'age_review';
          // An explicit resume can reset an invalid target, like Change end date. A choice-less
          // unban keeps it because the old end date may belong to a different suspension.
          const invalidTarget = row.lift_suspended_at !== null && parseRelayTime(row.lift_suspended_at) === null;
          const resetTarget = (willTellEnd && newerOnRelay) || (choice === 'resume' && invalidTarget);
          keptUnusableTarget = !resetTarget && (newerOnRelay || invalidTarget) ? row.lift_suspended_at : null;
          // The same explicit resume adopts a suspension newer than the record: with no target
          // stored, the tick otherwise refuses to lift it, breaking the end about to be told.
          // Stamped as an end-date change, which is what Change end date does to adopt one.
          const newer = entry.suspendedAt !== null && newerThanRecord(entry.suspendedAt, row);
          const adopts = willTellEnd && newer;
          unadopted = newer && !adopts && (resetTarget || row.lift_suspended_at === null);
          const won = await casSuspensionRecord(db, pubkey, row.version, {
            ...(adopts && { changed_by: moderator, changed_at: new Date().toISOString() }),
            // Restarting a paused timer resets its attempts and alert stamps, and so forgets a lift
            // sent before the ban (as Change end date does). A cleared target takes its sent lift with it.
            ...(row.status === 'cancelled_ban' && {
              status: 'active', attempts: 0, last_error: null, last_alerted_at: null, last_prompted_at: null, lift_sent_at: null,
            }),
            ...(resetTarget && { lift_suspended_at: null, lift_sent_at: null }),
            // This unban suspends in Keycast below, which moves its status_version: a version kept
            // from an earlier lift attempt would refuse the next lift's activate for nothing.
            lift_keycast_version: null,
          });
          if (!won) return unknown();
          reactivated = row.status === 'cancelled_ban';
        }
      }
    } catch (error) {
      console.error(`[applyUnbanChoice] record read or write failed for ${pubkey}:`, error);
      return unknown();
    }
  }
  resuspend();
  // Only a still-future end is told to the person: a past one is lifted by the next tick,
  // which sends the one "restored" notice. Never for an age_review relay row: the timer does not
  // lift those (the age-review flow does), so the end would announce a lift that never comes.
  // Nor while automatic lifting is off (see autoLiftEnabled), for the same reason. The flag is
  // set only once moderation-service confirms the DM was sent.
  // A person who was told an end date gets the withdrawal instead while lifting is off (nothing
  // lifts automatically, so the told date no longer applies, whatever end the record holds), or
  // when the record has no end (an earlier withdrawal was not accepted), as an undated suspend
  // does. Not for an age_review relay row either.
  // An unusable target, or a newer suspension not adopted, leaves the timer unable to lift the
  // current suspension. Withdraw any future end the person was told.
  const cannotLift = keptUnusableTarget !== null || unadopted;
  const recordDb = db;
  if (recordDb && resumed && entry.reason !== 'age_review') {
    const key = { pubkey, setAt: resumed.setAt, endsAt };
    if (!cannotLift && a.autoLift && endsAt !== null && new Date(endsAt).getTime() > a.now.getTime()) {
      waitUntil.push(noticeLeg(io, pubkey, 'ACCOUNT_SUSPENSION_CHANGED', 'Suspension resumed', endsAt,
        () => markEndTold(recordDb, key, 1)));
    } else if (resumed.endTold && (!a.autoLift || endsAt === null
      || (cannotLift && new Date(endsAt).getTime() > a.now.getTime()))) {
      const withdrawKey = keptUnusableTarget !== null ? { ...key, liftSuspendedAt: keptUnusableTarget }
        : unadopted ? { ...key, changedAt: resumed.changedAt } : key;
      waitUntil.push(noticeLeg(io, pubkey, 'ACCOUNT_SUSPENSION_CHANGED', WITHDRAWN_REASON, END_WITHDRAWN,
        () => markEndTold(recordDb, withdrawKey, 0)));
    }
  }
  const reportedEndsAt = cannotLift ? null : endsAt;
  const reason = `Unbanned; suspension resumed ${reportedEndsAt ? `until ${formatSuspensionEnd(reportedEndsAt)}` : 'with no end date'}`;
  const decisionRecorded = await decide(SUSPENSION_ACTIONS.change, reason);
  // The default writes no row of its own, but restarting a timer the ban had paused is a
  // change to the record, so it is recorded. Attributed to whoever unbanned; not a human
  // review, because nobody chose it.
  if (choice === undefined && reactivated && db) {
    await recordSuspensionDecision(db, {
      pubkey, action: SUSPENSION_ACTIONS.resumeTimer, reason: `${reason} (no choice sent; the ban had paused the timer)`,
      moderator, human: false,
    });
  }
  return { state: 'resumed', endsAt: reportedEndsAt, decisionRecorded, waitUntil };
}

// ---------------------------------------------------------------------------
// Routes: list timed suspensions, change a suspension's end date.
// ---------------------------------------------------------------------------

const jsonOut = (data: Record<string, unknown>, status: number, cors: Record<string, string>) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors } });

// autoLift tells the UI whether a passed end lifts on its own or needs a moderator's Unsuspend.
export async function handleListSuspensions(
  env: { DB?: D1Database } & AutoLiftEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.DB) return jsonOut({ success: false, error: 'Database not configured' }, 503, corsHeaders);
  try {
    const rows = await listInForceSuspensions(env.DB);
    return jsonOut({ success: true, suspensions: rows.map(toSuspensionView), autoLift: autoLiftEnabled(env) },
      200, corsHeaders);
  } catch (error) {
    console.error('[handleListSuspensions] read failed:', error);
    return jsonOut({ success: false, error: 'Could not read timed suspensions' }, 503, corsHeaders);
  }
}

const refuse = (cors: Record<string, string>, status: number, code: string, error: string) =>
  jsonOut({ success: false, error, code }, status, cors);

// Change (or add) the end date of an account that is suspended on the relay. The relay is
// the source of truth for "suspended", so it is read fresh and an unreadable list refuses
// (never "not suspended"). Keycast is left alone: only the end date moves.
export async function handleChangeSuspensionEnd(
  request: Request,
  env: AgeReviewEnv & AutoLiftEnv,
  corsHeaders: Record<string, string>,
  ctx: ExecutionContext | undefined,
  moderator: string | undefined,
  io: SuspensionIo,
): Promise<Response> {
  const input: unknown = await request.json().catch(() => null);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return refuse(corsHeaders, 400, 'invalid_body', 'Request body must be a JSON object with a pubkey and a duration');
  }
  const body = input as { pubkey?: unknown; duration?: unknown };
  if (typeof body.pubkey !== 'string' || !/^[0-9a-f]{64}$/.test(body.pubkey)) {
    return refuse(corsHeaders, 400, 'invalid_pubkey', 'pubkey must be 64 lowercase hex characters');
  }
  const pubkey = body.pubkey;
  const checked = checkSuspensionDuration(body.duration);
  if (!checked.ok) return refuse(corsHeaders, 400, 'invalid_duration', DURATION_ERROR);
  const db = env.DB;
  if (!db) return refuse(corsHeaders, 503, 'db_unavailable', 'Database not configured');

  const guarded = await ageReviewActiveGuard(pubkey, env, corsHeaders,
    'This account is under age review. Its suspension is handled from the Age Review flow.',
    { failClosed: true });
  if (guarded) return guarded;

  // Before the relay reads, so a lift that finishes after them moves the version and the write
  // below loses, rather than giving an account already unsuspended a new end date.
  let before: SuspensionRecord | null;
  try {
    before = await getSuspensionRecord(db, pubkey);
  } catch (error) {
    console.error('[handleChangeSuspensionEnd] record read failed:', error);
    return refuse(corsHeaders, 503, 'db_unavailable', 'Could not read the suspension. Try again.');
  }
  const [ban, entry, keycast] = await Promise.all([
    io.readBan(pubkey), io.readSuspension(pubkey), io.readKeycastStatus(pubkey),
  ]);
  const ending = () =>
    refuse(corsHeaders, 409, 'suspension_ending', 'This suspension is ending now. Check again in a few minutes.');
  const banned = refuse(corsHeaders, 409, 'account_banned', 'This account is banned. A ban has no end date to change.');
  // A known ban wins over an unreadable suspension list. Keycast 'unknown' does not block.
  if (ban === true || keycast === 'banned') return banned;
  // 'unknown' is checked before any value is read: an unreadable list is not "not suspended".
  if (ban === 'unknown' || entry === 'unknown') {
    return refuse(corsHeaders, 503, 'status_unavailable', 'Could not read the account status from the relay. Try again.');
  }
  if (!entry.suspended) {
    return refuse(corsHeaders, 409, 'not_suspended', 'This account is not suspended, so there is no end date to change.');
  }
  // The timer never lifts an age_review row (the age-review flow owns it), so an end date here
  // would tell the person their suspension ends on a date when nothing will lift it. The guard
  // above covers an open case; this covers a row left behind, by a denied case's ban, say.
  if (entry.reason === 'age_review') {
    return refuse(corsHeaders, 409, 'age_review_suspension',
      'This suspension is from age review, so it has no end date to change.');
  }
  // The timer lifted the suspension at lift_suspended_at, so a list still showing that one, or an
  // earlier one, is catching up. Only a newer one (or one with no time to compare) can stand.
  if (before?.status === 'lifted' && before.lift_suspended_at !== null && entry.suspendedAt !== null
    && ['same', 'earlier'].includes(compareListedSuspension(entry.suspendedAt, before.lift_suspended_at))) {
    return ending();
  }

  const endsAt = suspensionEndsAt(checked.duration, new Date());
  let changed: ChangeEndResult;
  try {
    changed = await changeSuspensionEnd(db, {
      pubkey, endsAt, moderator: moderator ?? null, relaySuspendedAt: entry.suspendedAt,
      ifVersion: before?.version ?? null,
    });
  } catch (error) {
    console.error('[handleChangeSuspensionEnd] save failed:', error);
    return refuse(corsHeaders, 503, 'db_unavailable', 'Could not save the suspension end date. Try again.');
  }
  if (changed.kind === 'ending') return ending();
  if (changed.kind === 'conflict') {
    return refuse(corsHeaders, 409, 'conflict', 'The suspension changed while you were editing it. Refresh and try again.');
  }

  const decisionRecorded = await recordSuspensionDecision(db, {
    pubkey, action: SUSPENSION_ACTIONS.change,
    reason: `Ends ${endsAt}; was ${changed.previousEndsAt ?? 'no end date'}`,
    moderator: moderator ?? null, human: true,
  });
  // Best effort, and off the response path: the end date is already saved. A send that fails or
  // is refused (a moderation-service that predates the withdrawal answers it with a 400) leaves
  // the told-end flag as it was. The new end is stated only while automatic lifting is on: nothing
  // else will act on it. The flag is set only once moderation-service confirms the DM was sent,
  // keyed to this record and end. While lifting is off, a person who was told an end date gets
  // the withdrawal instead, since nothing lifts automatically and the told date no longer
  // applies; otherwise nothing.
  // An age_review relay row never gets here (refused above), so it never gets the withdrawal.
  const key = { pubkey, setAt: changed.setAt, endsAt };
  const sent = autoLiftEnabled(env)
    ? noticeLeg(io, pubkey, 'ACCOUNT_SUSPENSION_CHANGED', 'Suspension end changed', endsAt,
      () => markEndTold(db, key, 1), 'handleChangeSuspensionEnd')
    : changed.endToldBefore
      ? noticeLeg(io, pubkey, 'ACCOUNT_SUSPENSION_CHANGED', WITHDRAWN_REASON, END_WITHDRAWN,
        () => markEndTold(db, key, 0), 'handleChangeSuspensionEnd')
      : null;
  if (sent) {
    if (ctx) ctx.waitUntil(sent); else await sent;
  }
  return jsonOut({ success: true, endsAt, decisionRecorded }, 200, corsHeaders);
}

// ---------------------------------------------------------------------------
// The scheduler tick: lifts timed suspensions whose end has passed. It unsuspends accounts on
// its own, so it fails closed: any read it cannot trust (ban list, Keycast status, suspended
// list, age-review check) leaves the account suspended and records a failed attempt for retry
// and, past LIFT_ALERT_AFTER_ATTEMPTS, an alert. It never unsuspends on a guess.
// With automatic lifting off (see autoLiftEnabled) it makes no relay or Keycast write and sends
// no message: a due row that would have been lifted gets a throttled alert asking a moderator to
// unsuspend it by hand, and stays active until that Unsuspend closes it. The steps that only
// write the record (a ban cancelling the timer, an account found already unsuspended, a stale
// claim returned to active) run as before.
// ---------------------------------------------------------------------------

export const LIFT_ALERT_AFTER_ATTEMPTS = 3;
export const STALE_CLAIM_MINUTES = 15;
export const TICK_BATCH = 25;
const ALERT_THROTTLE_HOURS = 12;
const ALERT_ERROR_CHARS = 200;
// Slack truncates or refuses very large messages; the rest are summarised as "+N more".
const ALERT_MAX_LINES = 50;
const STORED_ERROR_CHARS = 1000;
const TIMER_REASON = 'Timed suspension ended';
// The restored message after a timer lift (Matt's decision, 2026-12-10): a first send that did not
// certainly go out (unconfirmed, failed, or a 'sending' claim left by a crash) is resent once, on
// a later tick and only after the account is re-checked as clear to restore. A person may get the
// message twice: accepted. If the resend does not go out either, or none could be made within
// RESTORE_NOTICE_WINDOW_HOURS of the first, a person is alerted and the timer stops.
export const RESTORE_NOTICE_MAX_ATTEMPTS = 2;
export const RESTORE_NOTICE_WINDOW_HOURS = 24;
const NOTICE_STATE: Record<NoticeOutcome, RestoreNoticeState> = {
  sent: 'sent', not_sent: 'failed', unknown: 'unconfirmed', timed_out: 'unconfirmed',
};
const RECOVERED_REASON = 'Timed suspension ended (recovered; restored message may not have gone out)';
const NOT_SUSPENDED_REASON = 'Account was no longer suspended';
// The timer cannot always know whether its own lift landed before the newer suspension (the
// relay's "changed" answer and a read showing a newer suspended_at allow both), so the reason
// says only what is certain.
const REPLACED_REASON = 'Suspension was replaced by a newer one; the timer did not lift the newer one';
const SUSPENDED_AGAIN_REASON = 'Suspended again before the restore; restored message not sent and Keycast left as it is';
// Decision rows for a lift whose Keycast step was refused because Keycast was suspended again
// (settleAfterConflict), by what the relay then said: it lists a newer suspension too, it lists
// none, or neither could be confirmed. None says whether a restored message went out: the first
// one starts alongside the Keycast step.
const REFUSED_BOTH_SUSPENDED_REASON = 'Suspended again before Keycast was restored. The newer suspension still applies.';
const REFUSED_KEYCAST_ONLY_REASON = 'Keycast was suspended again by a change the timer did not make. '
  + 'The relay no longer lists the account suspended, and Keycast was left suspended.';
const REFUSED_RELAY_UNCONFIRMED_REASON = 'Keycast was suspended again by a change the timer did not make, and was left suspended. '
  + 'Whether the relay has a newer suspension too could not be confirmed.';
const MANUAL_RESTORE_NOTICE_CHECK =
  'Confirm the account has no ban, suspension, or open age-review case before sending it by hand.';

// lifted counts relay lifts that this tick completed, even if the step after them (the
// pre-restore re-check, or Keycast) then failed; that row is also counted in failed. failed can
// also count one row twice when the write reverting a failed relay call itself throws. keycastSettled counts
// Phase 2 rows finished. recovered counts stale 'lifting' claims released in Phase 0.
// dueForManualLift counts due rows alerted for a hand Unsuspend because automatic lifting is off.
export interface TickSummary { lifted: number; alreadyLifted: number; cancelledByBan: number;
  waiting: number; failed: number; keycastSettled: number; recovered: number; dueForManualLift: number }

// The version and attempts the next write must compare against. Updated after each CAS this
// tick wins, so a throw part-way through records its attempt against the row as it now is.
interface RowCursor { pubkey: string; version: number; attempts: number }

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function runTimedSuspensionTick(
  env: { DB: D1Database; ENVIRONMENT?: string } & AutoLiftEnv,
  io: SuspensionIo,
  now: Date = new Date(),
): Promise<TickSummary> {
  const db = env.DB;
  const nowIso = now.toISOString();
  const autoLift = autoLiftEnabled(env);
  const summary: TickSummary = {
    lifted: 0, alreadyLifted: 0, cancelledByBan: 0, waiting: 0, failed: 0, keycastSettled: 0, recovered: 0,
    dueForManualLift: 0,
  };
  // One-off events alerted once in Phase 3 whatever the attempt count: Phase 0 recoveries, and
  // Phase 1 lifts whose restored message was withheld by the re-check before the restore (an
  // unreadable ban or suspended list, an age-review case, or the account suspended again).
  const eventLines = new Map<string, string>();
  // Rows Phase 1 handled. Phase 2 leaves them to the next tick, so a Keycast step that just
  // failed is not retried at once.
  const handledInPhase1 = new Set<string>();

  const cas = async (cur: RowCursor, set: CasFields): Promise<boolean> => {
    const won = await casSuspensionRecord(db, cur.pubkey, cur.version, set);
    if (won) {
      cur.version += 1;
      if (set.attempts !== undefined) cur.attempts = set.attempts;
    }
    return won;
  };

  // A failed attempt: the status is left as it is, so the row is retried next tick.
  // `also` is written in the same CAS, for a failure that settles another column too. Returns
  // whether it was written.
  const fail = async (cur: RowCursor, error: string, also: CasFields = {}): Promise<boolean> => {
    summary.failed += 1;
    console.error(`[timedSuspensionTick] attempt failed for ${cur.pubkey}: ${error}`);
    try {
      return await cas(cur, {
        ...also, attempts: cur.attempts + 1, last_error: error.slice(0, STORED_ERROR_CHARS), last_attempt_at: nowIso,
      });
    } catch (casError) {
      console.error(`[timedSuspensionTick] could not record the failed attempt for ${cur.pubkey}:`, errorText(casError));
      return false;
    }
  };

  // Ends the timer without lifting: no message, no Keycast change, no retry. For an account the
  // relay no longer suspends, and for one whose relay suspension was replaced by a newer one
  // (the relay's suspended_at is newer than the lift target). Either way the timer's own
  // suspension is gone; a newer one, if any, stays listed with no end, and Change end date can
  // start a new timer from this row. The claim is released, the lift target kept. Losing the
  // compare-and-swap means a moderator changed the record first: they win.
  // The told-end flag follows which close it is. An account no longer suspended has really been
  // restored, so the told end date is forgotten in the same write ('clear'). A replaced
  // suspension still holds the person, who keeps the date they were told ('keep').
  const closeAlreadyLifted = async (cur: RowCursor, reason: string, endTold: 'clear' | 'keep'): Promise<boolean> => {
    const set: CasFields = { status: 'already_lifted', claimed_at: null };
    if (endTold === 'clear') set.end_told = 0;
    if (!(await cas(cur, set))) {
      console.log(`[timedSuspensionTick] ${cur.pubkey} changed before the timer could close it; skipped`);
      return false;
    }
    summary.alreadyLifted += 1;
    await recordSuspensionDecision(db, {
      pubkey: cur.pubkey, action: SUSPENSION_ACTIONS.cancelTimer, reason, moderator: null, human: false,
    });
    return true;
  };
  // closeAlreadyLifted for an account the relay no longer suspends. When the row still holds a
  // lift target but the timer is not finishing that lift (switched off, or no lift of it sent
  // since the last end-date change, see earlierLiftOnRecord), an earlier lift of that target may
  // have landed late: Keycast can then still read suspended and no restored message went out.
  // Closing is still right, so nothing more is written, but a person is told once so the account
  // does not stay half restored unnoticed.
  // A target that is not a valid time gets no restore-repair note: the relay refuses a conditional
  // lift with it, so no lift of the timer's can have landed and there is nothing of its to repair.
  const closeNotSuspended = async (cur: RowCursor, row: SuspensionRecord): Promise<boolean> => {
    const closed = await closeAlreadyLifted(cur, NOT_SUSPENDED_REASON, 'clear');
    if (closed && row.lift_suspended_at !== null) {
      eventLines.set(cur.pubkey,
        `• ${cur.pubkey}: relay step, the relay no longer lists the suspension the timer had tried to lift, `
        + 'so the timer closed without a restore. If that earlier lift landed late, check Keycast and whether '
        + 'a restored message already went out. ' + MANUAL_RESTORE_NOTICE_CHECK);
    }
    return closed;
  };
  const closeReplaced = async (cur: RowCursor, target: string, seen?: string): Promise<boolean> => {
    console.log(`[timedSuspensionTick] ${cur.pubkey}: the relay suspension the timer targets (suspended_at ${target}) `
      + `was replaced by a newer one${seen ? ` (suspended_at ${seen})` : ''}; closing the timer and leaving the newer one`);
    return closeAlreadyLifted(cur, REPLACED_REASON, 'keep');
  };
  // Put the diagnosis and operator action first so Phase 3's shortened errors show them.
  // A stored target that is not a valid time can name no suspension, so no lift can be
  // conditional on it: Change end date clears it (changeSuspensionEnd). Change end date refuses an
  // age_review suspension, which the age-review flow lifts, so that advice is left out there.
  const invalidTargetError = (target: string, ageReview = false): string => `stored lift target ${target} is not a valid time, `
    + (ageReview
      ? 'so no lift can be conditional on it; this is an age-review suspension, handled from the Age Review flow, not by the timer'
      : 'so no lift can be conditional on it; set the end date again to clear it, or unsuspend by hand');
  // A listed suspended_at that is neither the target nor newer than it (compareListedSuspension):
  // not a replacement, so a failed attempt with the target kept.
  const notTargetError = (order: 'earlier' | 'unreadable', listed: string, target: string): string =>
    (order === 'earlier'
      ? `relay listed suspended_at ${listed}, earlier than the lift target ${target}`
      : `relay listed a suspended_at that is not a valid time (${listed}); lift target ${target}`)
    + '; retrying. If this persists, compare both with listsuspendedpubkeys';

  // The timer sent a conditional lift for the stored target (lift_sent_at, written by the claim
  // and by the repair call) since the last moderator write that reset it. Attempts alone are no
  // evidence: they also count failures that sent nothing (an unreadable ban list, an earlier
  // listed suspended_at), so an account found unsuspended after only those was lifted some other
  // way and must not get the timer's restored message.
  const earlierLiftOnRecord = (row: SuspensionRecord): row is SuspensionRecord & { lift_suspended_at: string } =>
    row.lift_sent_at !== null && row.lift_suspended_at !== null;

  // The relay's repair-on-retry contract (funnelcake PR #1662). When its delete landed but its
  // restore row or confirmation then failed, it answers an error and expects the caller to call
  // unsuspendpubkeyif again: the retry finds no row, answers "not suspended", and rewrites the
  // restore row and schedules the CDN purge. Without that call the relay keeps hiding the
  // account's content for up to 48 h. So wherever the timer concludes from a list read that its
  // own lift landed, it makes this call with the stored target before going on. 'continue' on
  // "not suspended" or "lifted" (a lagging list read). 'changed' means a newer suspension stands;
  // the caller closes as replaced. A failure (or a throw, or any other answer) is a failed
  // attempt and sends nothing: the row goes back to active with the target kept and any claim
  // released, so Phase 1's next fresh read finds the timer's earlier lift on record, repeats
  // this call and finishes the lift with its restored message: the timer finishes its own landed
  // lift automatically, so the person is told and Keycast is restored without a person stepping
  // in. From Phase 1 that read is the next tick's. From Phase 0 the row is
  // already due, so Phase 1 usually retries it in the same tick, and two failures there count
  // two attempts: the usual third-attempt alert can then come a tick early.
  // Callers validate the target first. The relay would refuse an invalid time on every retry.
  const repairLandedLift = async (cur: RowCursor, target: string): Promise<'continue' | 'changed' | 'failed'> => {
    let res: ConditionalLift | undefined;
    try {
      res = await io.relayUnsuspendIf(cur.pubkey, target);
    } catch (error) {
      res = { outcome: 'failed', error: errorText(error) };
    }
    const outcome = res?.outcome;
    if (outcome === 'not_suspended' || outcome === 'lifted') return 'continue';
    if (outcome === 'changed') return 'changed';
    const error = `relay repair after a landed lift failed: ${(res?.outcome === 'failed' && res.error) || 'no error given'}`;
    summary.failed += 1;
    console.error(`[timedSuspensionTick] attempt failed for ${cur.pubkey}: ${error}`);
    try {
      // lift_suspended_at is left as it is: the retry is conditional on the same target. The call
      // was a conditional lift sent for it, so it is recorded as one (a claim from before
      // lift_sent_at existed has none), and the next tick's repeat finishes the lift.
      await cas(cur, {
        status: 'active', attempts: cur.attempts + 1, last_error: error.slice(0, STORED_ERROR_CHARS),
        last_attempt_at: nowIso, claimed_at: null, lift_sent_at: nowIso,
      });
    } catch (casError) {
      console.error(`[timedSuspensionTick] could not record the failed attempt for ${cur.pubkey}:`, errorText(casError));
    }
    return 'failed';
  };

  // Each row in its own try/catch: a throw is a failed attempt for that row only.
  const eachRow = async (rows: SuspensionRecord[], step: (row: SuspensionRecord, cur: RowCursor) => Promise<unknown>) => {
    for (const row of rows) {
      const cur: RowCursor = { pubkey: row.pubkey, version: row.version, attempts: row.attempts };
      try {
        await step(row, cur);
      } catch (error) {
        await fail(cur, errorText(error));
      }
    }
  };

  // An open case holds the timer (no attempt, no alert). Anything but a plain yes or no,
  // including a throw, is unknown: fail closed.
  const ageReviewHold = async (cur: RowCursor): Promise<'hold' | 'clear' | 'failed'> => {
    let open: unknown;
    try {
      open = await io.hasOpenAgeReviewCase(cur.pubkey);
    } catch (error) {
      await fail(cur, `age-review check failed: ${errorText(error)}`);
      return 'failed';
    }
    if (open === true) {
      // Record when we checked so held rows yield batch slots to rows we have not checked.
      await cas(cur, { last_attempt_at: nowIso });
      return 'hold';
    }
    if (open === false) return 'clear';
    await fail(cur, 'age-review check gave no answer');
    return 'failed';
  };

  // Re-checked immediately before anything that restores the account (the restored message,
  // Keycast activate). A ban (banpubkey never touches this record), an age-review case or a
  // moderator's change can land after the tick's first reads, and keycastActivate is the same
  // call unban uses, so a stale read could otherwise undo it. The age-review flow writes its
  // case row and then suspends on the relay and in Keycast without touching this record, so
  // the record version cannot show a case opening: it is asked again here. The relay suspended
  // list is read too (decision A): a moderator's suspend that passed its pre-check before the
  // claim can land on the relay after the conditional lift, and its record write is refused
  // while the row is lifting, so the version never moves. After a landed lift, any entry for the
  // pubkey is treated as suspended again, without comparing its suspended_at with the target. That
  // assumes the list read after a lift is caught up. A lagging read that still lists the lifted
  // suspension (or an older one) is wrongly held back here: no restored message, Keycast left
  // suspended. TODO(#470): known limit, not fixed here; it narrows once the relay's synced list
  // reads (funnelcake PR #1637) are deployed. Order: ban, case, relay list, then the record, so the record
  // read sits closest to the action. Fails closed: anything but "not banned, no open case, not
  // suspended, record unchanged" leaves the row for retry, except 'suspended_again', which the
  // caller settles without a restore (holdBackRestore).
  // restoreRead makes those reads, with no writes and no alert lines, so the resend of a restored
  // message (Phase 2b, through restoreCheck) makes the same check as clearToRestore. `why` carries
  // a thrown read's error text.
  type RestoreRead =
    | { kind: 'clear' } | { kind: 'banned' } | { kind: 'ban_unreadable'; why: string }
    | { kind: 'case_open' } | { kind: 'case_unreadable'; why: string }
    | { kind: 'suspended_again' } | { kind: 'list_unreadable'; why: string } | { kind: 'changed' };
  const restoreRead = async (cur: RowCursor): Promise<RestoreRead> => {
    let ban: boolean | 'unknown';
    let why = '';
    try {
      ban = await io.readBan(cur.pubkey);
    } catch (error) {
      ban = 'unknown';
      why = `: ${errorText(error)}`;
    }
    if (ban === true) return { kind: 'banned' };
    if (ban !== false) return { kind: 'ban_unreadable', why };
    let caseOpen: unknown;
    let caseWhy = '';
    try {
      caseOpen = await io.hasOpenAgeReviewCase(cur.pubkey);
    } catch (error) {
      caseOpen = 'unknown';
      caseWhy = `: ${errorText(error)}`;
    }
    if (caseOpen === true) return { kind: 'case_open' };
    if (caseOpen !== false) return { kind: 'case_unreadable', why: caseWhy };
    let entry: SuspensionEntry | 'unknown' | undefined;
    let entryWhy = '';
    try {
      entry = await io.readSuspension(cur.pubkey);
    } catch (error) {
      entry = 'unknown';
      entryWhy = `: ${errorText(error)}`;
    }
    // Any suspended entry, an age_review one included: the newer suspension owns the account.
    if (typeof entry === 'object' && entry !== null && entry.suspended === true) return { kind: 'suspended_again' };
    if (typeof entry !== 'object' || entry === null || entry.suspended !== false) return { kind: 'list_unreadable', why: entryWhy };
    const current = await getSuspensionRecord(db, cur.pubkey);
    if (current?.version !== cur.version) return { kind: 'changed' };
    return { kind: 'clear' };
  };

  // restoreRead in the coarser terms the resend acts on.
  const restoreCheck = async (
    cur: RowCursor,
  ): Promise<'clear' | 'banned' | 'case_open' | 'suspended_again' | 'unreadable' | 'changed'> => {
    const read = await restoreRead(cur);
    switch (read.kind) {
      case 'ban_unreadable': case 'case_unreadable': case 'list_unreadable': return 'unreadable';
      default: return read.kind;
    }
  };

  // restoreRead for a restore about to go out: records the failed attempt, and the alert line when
  // a person has to step in.
  // messageWithheld: Phase 1 calls this after the relay lift and before the first restored message.
  // Phase 2 finishes Keycast later but never sends that message (decision 14), and the resend in
  // Phase 2b is only for a message that was clear to send, or that a crash kept from being tried at
  // all (Phase 0's recovery). So a hold-back here stores 'withheld', and when the person may still
  // need the message, an alert asks for a hand send. (A ban needs no message. A changed record is
  // left as it is: a moderator's change sends its own message, and after an overlapping tick's
  // write the claim stays 'sending', for Phase 2b once it is stale.)
  const clearToRestore = async (
    cur: RowCursor, a: { messageWithheld: boolean },
  ): Promise<'clear' | 'retry' | 'suspended_again'> => {
    const also: CasFields = a.messageWithheld ? { restore_notice: 'withheld' } : {};
    const read = await restoreRead(cur);
    switch (read.kind) {
      case 'clear':
      case 'suspended_again':
        return read.kind;
      case 'banned':
        await fail(cur, 'banned before the restore', also);
        return 'retry';
      case 'ban_unreadable':
        if (a.messageWithheld) {
          eventLines.set(cur.pubkey,
            `• ${cur.pubkey}: keycast step, the relay lift landed but the ban list could not be re-read, so the `
            + 'restored message was not sent. ' + MANUAL_RESTORE_NOTICE_CHECK);
        }
        await fail(cur, `relay ban list unreadable before the restore${read.why}`, also);
        return 'retry';
      case 'case_open':
      case 'case_unreadable': {
        if (a.messageWithheld) {
          // Phase 2 never sends the message. A closed case alone does not show that an account
          // is restored: the relay can still have a newer suspension or a ban.
          const what = read.kind === 'case_open' ? 'an age-review case opened' : 'the age-review case check failed';
          eventLines.set(cur.pubkey,
            `• ${cur.pubkey}: keycast step, the relay lift landed but ${what} before the restore, so the `
            + 'restored message was not sent and Keycast was left as it is. ' + MANUAL_RESTORE_NOTICE_CHECK);
        }
        await fail(cur, read.kind === 'case_open'
          ? 'age-review case open before the restore'
          : `age-review check failed before the restore${read.why}`, also);
        return 'retry';
      }
      case 'list_unreadable':
        if (a.messageWithheld) {
          eventLines.set(cur.pubkey,
            `• ${cur.pubkey}: keycast step, the relay lift landed but the suspended list could not be re-read, so the `
            + 'restored message was not sent. ' + MANUAL_RESTORE_NOTICE_CHECK);
        }
        await fail(cur, `relay suspended list unreadable before the restore${read.why}`, also);
        return 'retry';
      case 'changed':
        // A moderator or an overlapping tick acted: that change stands, and nothing is written over it.
        console.log(`[timedSuspensionTick] ${cur.pubkey} changed before the restore; skipped`);
        return 'retry';
    }
  };

  // Decision A's hold-back: suspended again after the timer's relay lift. The timer's own
  // suspension did end on the relay, so the row settles 'lifted' (out of Phase 2, no retry),
  // with a second automated decision row saying why there was no restore. No restored
  // message, and Keycast is left as it is: still suspended from the timed suspension, which
  // matches the newer one. Losing the compare-and-swap means a moderator changed the record
  // first: they win. Returns whether it settled the row.
  const holdBackRestore = async (
    cur: RowCursor, a: { messageWithheld: boolean; withholdNotice?: boolean },
  ): Promise<boolean> => {
    if (!(await cas(cur, {
      status: 'lifted', last_error: null,
      ...((a.messageWithheld || a.withholdNotice) && { restore_notice: 'withheld' as const }),
    }))) {
      console.log(`[timedSuspensionTick] ${cur.pubkey} changed before the timer could settle its held-back restore; skipped`);
      return false;
    }
    // The first tick may already have sent the notice before a Keycast failure.
    const reason = a.messageWithheld
      ? SUSPENDED_AGAIN_REASON
      : 'Suspended again before the Keycast retry. The newer suspension still applies.';
    await recordSuspensionDecision(db, {
      pubkey: cur.pubkey, action: SUSPENSION_ACTIONS.cancelTimer, reason,
      moderator: null, human: false,
    });
    console.log(`[timedSuspensionTick] ${cur.pubkey}: suspended again after the timer's relay lift; `
      + reason);
    if (a.messageWithheld) {
      eventLines.set(cur.pubkey,
        `• ${cur.pubkey}: keycast step, the relay lift landed but the account was suspended again before the restore, `
        + 'so the restored message was not sent and Keycast was left as it is; the newer suspension stands');
    }
    return true;
  };

  // Keycast refused the timer's conditional activate (409): the account's status, or its
  // status_version, changed since the timer read it. Never retried: a retry would re-read the new
  // version and overwrite whatever caused the refusal. One re-read decides how the lift settles,
  // and in every case the row leaves keycast_pending, so Phase 2 cannot activate it later. Losing
  // the compare-and-swap means a moderator's re-suspend replaced the record: theirs stands.
  // - Active, banned or no account: that change stands, settled quietly.
  // - Still suspended: something suspended it again without touching this record. Age review does
  //   (it suspends on the relay, then in Keycast), and so does a change made in Keycast itself, so
  //   the relay is asked. If it lists a suspension newer than `target` (the one this timer lifted),
  //   the two agree and the newer suspension stands. If it lists none, a person decides which is
  //   right. If it cannot be read, or lists one not known to be newer (a list still catching up
  //   shows the suspension just lifted), the alert must not suggest giving the login back.
  // - Unreadable: settled, and a person checks.
  // When a person has to act, the same write stores the alert in last_error with no last_alerted_at:
  // a settled row is never retried, so it is the only trace if the alert is not delivered. Phase 3
  // sends it, in this tick or a later one. Every other write to 'lifted' leaves last_error null.
  // Unless Keycast reads active (or has no account), the account is not known to be restored, so a
  // restored message that did not certainly go out is withheld, not resent. `notice` is where that
  // message stands; `also` carries the caller's fields into the same write.
  // Returns whether this tick settled the row.
  const settleAfterConflict = async (
    cur: RowCursor, target: string | null, notice: RestoreNoticeState | null, also: CasFields = {},
  ): Promise<boolean> => {
    const pubkey = cur.pubkey;
    let status: KeycastStatusRead;
    try {
      status = await io.readKeycastStatus(pubkey);
    } catch (error) {
      console.error(`[timedSuspensionTick] Keycast re-read after a refused activate threw for ${pubkey}:`, errorText(error));
      status = 'unknown';
    }
    let relay: 'newer' | 'none' | 'unconfirmed' = 'unconfirmed';
    if (status === 'suspended') {
      try {
        const entry: SuspensionEntry | 'unknown' | undefined = await io.readSuspension(pubkey);
        if (typeof entry === 'object' && entry?.suspended === false) relay = 'none';
        else if (typeof entry === 'object' && entry?.suspended === true && entry.suspendedAt !== null && target !== null
          && compareListedSuspension(entry.suspendedAt, target) === 'newer') relay = 'newer';
      } catch (error) {
        console.error(`[timedSuspensionTick] relay re-read after a refused activate threw for ${pubkey}:`, errorText(error));
      }
    }
    const bothSuspended = status === 'suspended' && relay === 'newer';
    const withhold = status !== 'active' && status !== 'none' && notice !== 'sent';
    const messageNote = withhold
      ? ` The restored message may not have arrived, and the timer will not send it again. ${MANUAL_RESTORE_NOTICE_CHECK}`
      : '';
    let alert: string | null = null;
    if (status === 'suspended' && relay === 'none') {
      alert = 'the relay lift landed but Keycast shows the account suspended again by a change the timer did not make. '
        + 'Confirm there is no ban or open age-review case, then decide which is right: suspend it again on the relay, '
        + `or set Keycast active.${messageNote}`;
    } else if (status === 'suspended' && relay === 'unconfirmed') {
      alert = 'Keycast shows the account suspended again by a change the timer did not make, and the relay suspended list '
        + 'could not be read or does not show a newer suspension for certain. Leave Keycast as it is until the relay '
        + `suspension, any ban and any age-review case have been checked.${messageNote}`;
    } else if (status !== 'suspended' && status !== 'active' && status !== 'banned' && status !== 'none') {
      alert = 'Keycast refused the restore because the account changed, and its status could not be re-read. '
        + `Check Keycast and the relay suspension.${messageNote}`;
    }
    const settled = await cas(cur, {
      status: 'lifted', last_error: alert, last_alerted_at: null,
      // A newer suspension still holds the person, who keeps the date they were told (as in
      // holdBackRestore), unless the caller's restore already went out.
      ...(!bothSuspended && { end_told: 0 }),
      ...also,
      ...(withhold && { restore_notice: 'withheld' as const }),
    });
    if (!settled) {
      console.log(`[timedSuspensionTick] ${pubkey}: Keycast refused the activate and the record changed since; `
        + 'the newer change stands');
      return false;
    }
    // The stored alert says what is left to do, so a line this tick raised earlier (Phase 0) goes.
    if (alert !== null) eventLines.delete(pubkey);
    if (status === 'suspended') {
      const reason = relay === 'newer' ? REFUSED_BOTH_SUSPENDED_REASON
        : relay === 'none' ? REFUSED_KEYCAST_ONLY_REASON : REFUSED_RELAY_UNCONFIRMED_REASON;
      await recordSuspensionDecision(db, {
        pubkey, action: SUSPENSION_ACTIONS.cancelTimer, reason, moderator: null, human: false,
      });
      console.log(`[timedSuspensionTick] ${pubkey}: ${reason}`);
    } else if (alert === null) {
      console.log(`[timedSuspensionTick] ${pubkey}: Keycast was no longer suspended at the activate (now ${status}); `
        + 'left as it is, and the lift settled');
    }
    return true;
  };

  // What follows a relay lift that has landed: record it, re-check, then the one restored
  // message and Keycast. Phase 1 calls it after its own lift, and for a late-landed one (an
  // earlier attempt's lift that showed up after its read-back, in a fresh read or as the relay's
  // "not suspended" answer). From here a throw leaves the row as it is: 'lifting' (Phase 0
  // recovers it after STALE_CLAIM_MINUTES and alerts), 'active' for a late-landed lift seen in
  // a fresh read (the next tick finds it again), or 'keycast_pending'
  // (Phase 2 retries Keycast). Never back to 'active' once recorded: the relay lift has landed.
  // `setAt` is the record's set_at as read, naming the period whose told end date the restore clears.
  // `target` is the suspended_at of the suspension that was lifted.
  // `keycastVersion` is the status_version the lift was based on: from the Keycast read before the
  // first lift attempted for this end, so the activate is refused if any Keycast status write
  // landed since (null: a Keycast without the field, and the status-only check applies). It is
  // stored with keycast_pending, so Phase 2's retry stays conditional on the same version.
  // The same write claims the restored message ('sending'): from there on, a message the tick never
  // got to send, or whose outcome was never written, is on record and Phase 2b resends it at most
  // once, when the claim is stale and the account still reads clear.
  const finishLift = async (
    cur: RowCursor, { setAt, target, keycastVersion }: { setAt: string; target: string | null; keycastVersion: number | null },
  ): Promise<void> => {
    const pubkey = cur.pubkey;
    // Losing this CAS means a manual Unsuspend ended the record during the relay call and
    // sent its own restored message, so stop with none. The opposite ordering, a manual
    // Unsuspend just after this CAS, sends a second restored message: accepted (F13; manual
    // Unsuspend does not consult the timer record, only the ban list).
    if (!(await cas(cur, {
      status: 'keycast_pending', attempts: 0, last_error: null, claimed_at: null, lift_keycast_version: keycastVersion,
      restore_notice: 'sending', restore_notice_attempts: 1, restore_notice_at: nowIso,
    }))) {
      console.log(`[timedSuspensionTick] ${pubkey} was ended by a moderator during the lift; no message sent`);
      return;
    }
    summary.lifted += 1;
    await recordSuspensionDecision(db, {
      pubkey, action: SUSPENSION_ACTIONS.autoUnsuspend, reason: TIMER_REASON, moderator: null, human: false,
    });
    // A ban or a moderator change since the first reads: no message, no Keycast. The row
    // stays keycast_pending; Phase 2 settles a ban without a call on a later tick. Suspended
    // again: settled now, with no restore.
    // The held-back restore keeps the told-end flag: the newer suspension still holds the person.
    const check = await clearToRestore(cur, { messageWithheld: true });
    if (check === 'suspended_again') {
      await holdBackRestore(cur, { messageWithheld: true });
      return;
    }
    if (check !== 'clear') return;
    // The restore is going out: the suspension has ended, so the told date no longer applies.
    // Cleared with the restore, not on its acknowledgement; every stand-down above keeps it.
    // Clear here because a failed Keycast leg leaves the row keycast_pending (re-suspendable)
    // after the restored notice has been attempted. If this best-effort clear fails, the
    // Keycast failure write below clears it.
    if (!(await clearEndTold(db, pubkey, setAt))) {
      // A moderator suspended the account again after the re-check: their record stands.
      console.log(`[timedSuspensionTick] ${pubkey} was suspended again before the restored message; no message sent`);
      return;
    }
    // Start the restored notice and Keycast activation together. Keycast activates only an
    // account it still reads as suspended, at the version it read.
    const { keycast: leg, notice } = await restoreAfterTimedLift(io, pubkey, { reason: TIMER_REASON, expectedVersion: keycastVersion });
    // What became of the message rides in the same write that records the Keycast result. When that
    // write loses (another tick settled the row) or throws, it is recorded against its own claim.
    const restore_notice = NOTICE_STATE[notice];
    let recorded = false;
    try {
      if (leg === 'failed') {
        recorded = await fail(cur, 'Keycast activate failed', { end_told: 0, restore_notice });
      } else if (leg === 'conflict') {
        // Changed in Keycast since the tick's Keycast read. The restored message started alongside
        // the activate, so the told end date is forgotten whatever the re-read shows.
        recorded = await settleAfterConflict(cur, target, restore_notice, { end_told: 0, restore_notice });
      } else {
        // The suspension ended even if delivery of the restored notice is unconfirmed.
        recorded = await cas(cur, { status: 'lifted', end_told: 0, restore_notice });
      }
    } finally {
      if (!recorded) await recordNoticeOutcome(db, { pubkey, setAt, attempt: 1 }, restore_notice);
    }
  };

  // Phase 0: release 'lifting' claims a crashed or timed-out tick left behind. A claim whose
  // time cannot be read counts as stale, so a row is never stuck in 'lifting' for good.
  try {
    const { results: stale } = await db.prepare(`
      SELECT * FROM timed_suspensions
      WHERE status = 'lifting' AND (datetime(claimed_at) IS NULL OR datetime(claimed_at) < datetime(?, ?))
      ORDER BY COALESCE(datetime(last_attempt_at), datetime(claimed_at)), pubkey LIMIT ?
    `).bind(nowIso, `-${STALE_CLAIM_MINUTES} minutes`, TICK_BATCH).all<SuspensionRecord>();
    await eachRow(stale, async (row, cur) => {
      const entry = await io.readSuspension(row.pubkey);
      if (entry === 'unknown') return fail(cur, 'relay suspended list unreadable (stale claim)');
      const target = row.lift_suspended_at;
      if (target !== null && parseRelayTime(target) === null) {
        if (!entry.suspended) return closeNotSuspended(cur, row);
        return fail(cur, `${invalidTargetError(target, entry.reason === 'age_review')} (stale claim)`,
          { status: 'active', claimed_at: null });
      }
      if (entry.suspended) {
        // The claim targeted a relay suspension (lift_suspended_at). Read against it now:
        // a newer suspended_at means that suspension was replaced, so the timer closes
        // without lifting. No suspended_at on this read proves nothing either way, and no
        // target stored means an older build's claim: neither writes a null over a stored
        // target nor closes as replaced.
        const listed = entry.suspendedAt;
        if (target !== null && listed !== null) {
          const order = compareListedSuspension(listed, target);
          if (order === 'newer') {
            if (await closeReplaced(cur, target, listed)) {
              summary.recovered += 1;
              eventLines.set(row.pubkey,
                `• ${row.pubkey}: relay step, stale lift claim closed; the suspension it targeted was replaced by a newer one, which was left in place`);
            }
            return;
          }
          if (order !== 'same') {
            // The lift may or may not have landed. Release the claim and keep the target for
            // retry. The attempt count alerts if this persists.
            return fail(cur, `${notTargetError(order, listed, target)} (stale claim)`, { status: 'active', claimed_at: null });
          }
        }
        // The lift never landed: back to active, and Phase 1 retries it. The target is kept,
        // or taken from this read when the claim has none (an older build's) and the read is a
        // valid time, so the retry lifts only that suspension. A null or malformed read never
        // becomes a target, nor does a suspension newer than the record, which Phase 1 refuses.
        const readTarget = listed !== null && parseRelayTime(listed) !== null && !newerThanRecord(listed, row) ? listed : null;
        if (await cas(cur, {
          status: 'active', claimed_at: null, lift_suspended_at: target ?? readTarget,
        })) {
          summary.recovered += 1;
          eventLines.set(row.pubkey,
            `• ${row.pubkey}: relay step, stale lift claim recovered; the lift had not landed, so it was returned to active for retry`);
        }
        return;
      }
      // The relay lift landed but the tick stopped before recording it, so the decision row is
      // missing and the restored message certainly never went out: it is sent only after that
      // record is written. Finish the Keycast step, after the relay's repair call
      // (repairLandedLift). Not when switched off: the timer then makes no relay writes, and the
      // manual Unsuspend a person makes repairs the relay the same way. Not for an older build's
      // claim with no target: there is nothing to condition the call on, and an unconditional
      // unsuspend could lift a newer suspension.
      if (autoLift && target !== null) {
        const repair = await repairLandedLift(cur, target);
        if (repair === 'failed') return;
        if (repair === 'changed') {
          if (await closeReplaced(cur, target)) {
            summary.recovered += 1;
            eventLines.set(row.pubkey,
              `• ${row.pubkey}: relay step, stale lift claim closed; a newer suspension now stands, so the timer closed without a restore`);
          }
          return;
        }
      }
      // The message is recorded as a first send that failed, so Phase 2b makes its one send after
      // its own re-checks (relay, age review, Keycast), or Phase 3 asks a person to.
      if (await cas(cur, {
        status: 'keycast_pending', attempts: 0, last_error: null, claimed_at: null,
        restore_notice: 'failed', restore_notice_attempts: 1, restore_notice_at: nowIso,
      })) {
        summary.recovered += 1;
        await recordSuspensionDecision(db, {
          pubkey: row.pubkey, action: SUSPENSION_ACTIONS.autoUnsuspend, reason: RECOVERED_REASON,
          moderator: null, human: false,
        });
        eventLines.set(row.pubkey,
          `• ${row.pubkey}: keycast step, stale lift claim recovered; the relay lift had landed`
          // On, Phase 2b may send the message later in this same tick, before this line goes out: so
          // it neither says the message was not sent nor gives the hand-send advice. No alert is
          // promised either, as a message dropped for a ban, a case or a newer suspension raises none.
          + (autoLift
            ? '. The timer sends the restored message once, when the account reads clear. '
              + 'Do not send it by hand unless a later alert asks for that.'
            : ', but the restored message was not sent, and automatic lifting is off, so the timer will not send it. '
              + MANUAL_RESTORE_NOTICE_CHECK));
      }
    });
  } catch (error) {
    console.error('[timedSuspensionTick] stale-claim recovery failed:', errorText(error));
  }

  // Phase 1: due lifts. datetime(ends_at), never a plain text compare (see the note at the top).
  // Prioritize rows waiting the longest since they became due or were last checked. Rows
  // blocked by a hold or an error give other due rows a turn on the next tick.
  // With automatic lifting off, a row prompted for a manual lift in the last ALERT_THROTTLE_HOURS
  // is left out, so it is prompted at most that often and a batch of prompted rows never crowds
  // out the rest. The prompt has its own stamp (last_prompted_at): a Phase 3 failure alert
  // (last_alerted_at) does not hold back a prompt that is now due.
  try {
    const { results: due } = await db.prepare(`
      SELECT * FROM timed_suspensions
      WHERE status = 'active' AND ends_at IS NOT NULL AND datetime(ends_at) <= datetime(?)
        AND (? OR last_prompted_at IS NULL OR datetime(last_prompted_at) < datetime(?, ?))
      ORDER BY COALESCE(datetime(last_attempt_at), datetime(ends_at)), attempts, ends_at, pubkey LIMIT ?
    `).bind(nowIso, autoLift ? 1 : 0, nowIso, `-${ALERT_THROTTLE_HOURS} hours`, TICK_BATCH).all<SuspensionRecord>();
    await eachRow(due, async (row, cur) => {
      const pubkey = row.pubkey;
      handledInPhase1.add(pubkey);
      // allSettled, so a read that throws never leaves the other running unawaited. A throw
      // reads as unknown.
      const [banRead, keycastRead] = await Promise.allSettled([io.readBan(pubkey), io.readKeycastStatusVersioned(pubkey)]);
      const ban = banRead.status === 'fulfilled' ? banRead.value : 'unknown';
      const keycast = keycastRead.status === 'fulfilled' ? keycastRead.value?.status : 'unknown';
      // Kept for the activate after the relay lift (finishLift): this read comes first, so a
      // re-suspend in between moves Keycast's version and the activate is refused. The first version
      // stored wins for as long as the timer keeps this end: any earlier attempt's lift may be the
      // one that landed, and this read may already show a suspension made only in Keycast since. A
      // harmless Keycast change in between is refused too, and a person is asked if it still reads
      // suspended (settleAfterConflict).
      const readVersion = keycastRead.status === 'fulfilled' && Number.isSafeInteger(keycastRead.value?.version)
        ? keycastRead.value.version
        : null;
      const keycastVersion = row.lift_keycast_version ?? readVersion;
      const why = (read: PromiseSettledResult<unknown>) =>
        (read.status === 'rejected' ? `: ${errorText(read.reason)}` : '');
      // A relay ban cancels the timer, whatever Keycast answers: every ban goes to the relay. A ban
      // in Keycast alone is handled below, once the relay suspension has been read.
      if (ban === true) {
        if (await cas(cur, { status: 'cancelled_ban' })) {
          summary.cancelledByBan += 1;
          await recordSuspensionDecision(db, {
            pubkey, action: SUSPENSION_ACTIONS.cancelTimer, reason: 'Account is banned', moderator: null, human: false,
          });
        }
        return;
      }
      if (ban !== false) return fail(cur, `relay ban list unreadable${why(banRead)}`);
      if (keycast !== 'banned' && keycast !== 'active' && keycast !== 'suspended' && keycast !== 'none') {
        return fail(cur, `Keycast status unreadable${why(keycastRead)}`);
      }

      const hold = await ageReviewHold(cur);
      if (hold === 'hold') { summary.waiting += 1; return; }
      if (hold === 'failed') return;

      const entry = await io.readSuspension(pubkey);
      if (entry === 'unknown') return fail(cur, 'relay suspended list unreadable');
      // A ban in Keycast alone is a half-done ban or unban (its other write failed), so nothing is
      // lifted or restored. It does not cancel the timer either: an unban's failed Keycast write
      // would then silently drop the end date the person was told. A failed attempt, so a person is
      // asked which it was; Change end date refuses a Keycast ban, so the advice leaves it out.
      if (keycast === 'banned') {
        if (!entry.suspended) return closeNotSuspended(cur, row);
        // For an age-review suspension it may be the denial's relay ban that failed, so the case decides.
        // An open case was held above, and a closed one has no further steps in the Age Review flow.
        return fail(cur, 'banned in Keycast but not on the relay, so not lifted; ' + (entry.reason === 'age_review'
          ? 'this is an age-review suspension: if the case was denied, ban it again; if it was cleared, unsuspend by hand'
          : 'if it should be banned, ban it again, otherwise unsuspend by hand'));
      }
      const storedTarget = row.lift_suspended_at;
      if (storedTarget !== null && parseRelayTime(storedTarget) === null) {
        if (!entry.suspended) return closeNotSuspended(cur, row);
        return fail(cur, invalidTargetError(storedTarget, entry.reason === 'age_review'));
      }
      if (!entry.suspended) {
        // A lift sent by an earlier tick can land after its read-back. Repair it on the relay,
        // then finish the restore. clearToRestore re-checks bans and age-review cases.
        // No claim: the repair call is conditional on the stored target, so it cannot lift a
        // newer suspension, and finishLift's CAS compares the version read here.
        // Switched off, the timer sends no message and writes nothing: it closes as before.
        if (autoLift && earlierLiftOnRecord(row)) {
          console.log(`[timedSuspensionTick] ${pubkey}: an earlier lift of suspended_at ${row.lift_suspended_at} `
            + 'landed after it was reported failed; repairing it on the relay, then finishing the lift');
          const repair = await repairLandedLift(cur, row.lift_suspended_at);
          if (repair === 'changed') return closeReplaced(cur, row.lift_suspended_at);
          if (repair === 'failed') return;
          return finishLift(cur, { setAt: row.set_at, target: row.lift_suspended_at, keycastVersion });
        }
        // Lifted some other way (age review cleared it, say): done, with no message and no
        // Keycast change (spec decision 12).
        return closeNotSuspended(cur, row);
      }
      // An age-review suspension is the age-review flow's to lift, never the timer's.
      if (entry.reason === 'age_review') return fail(cur, 'age_review row');

      // Check the listed time before prompting a moderator or claiming the lift. Once a timer
      // has a target, a missing timestamp also leaves the suspension's identity unconfirmed.
      const listed = entry.suspendedAt;
      if (storedTarget !== null) {
        // With lifting off this read also withholds the manual prompt, so the stored error (what
        // the failure alert shows) carries the by-hand action too.
        if (listed === null) {
          return fail(cur, 'relay listed no suspended_at, so the lift cannot be conditional. '
            + 'If this persists, check it with listsuspendedpubkeys or unsuspend by hand');
        }
        const order = compareListedSuspension(listed, storedTarget);
        if (order === 'newer') return closeReplaced(cur, storedTarget, listed);
        if (order !== 'same') return fail(cur, notTargetError(order, listed, storedTarget));
      } else if (listed !== null && parseRelayTime(listed) === null) {
        // The listed value goes last: it comes from the relay and has no length limit, so the
        // action must sit before it to survive Phase 3's shortened errors.
        return fail(cur, 'relay listed a suspended_at that is not a valid time, so the lift cannot be conditional. '
          + `If this persists, check it with listsuspendedpubkeys or unsuspend by hand. Listed: ${listed}`);
      } else if (listed !== null && newerThanRecord(listed, row)) {
        // This end date is not for that suspension, so it is neither lifted nor prompted for. Not
        // closed as replaced either: the moderator who set it may have been told it failed, or that
        // its end date was saved, so a person is asked. A record write still on its way settles it.
        return fail(cur, 'the relay suspension is newer than its record, so not lifted; to end it, set the end date again '
          + `or unsuspend by hand. Listed: ${listed}`);
      }

      // Automatic lifting off: everything above said this row would be lifted now. No claim,
      // no relay or Keycast write, no message; a moderator is asked to unsuspend it by hand.
      // last_attempt_at moves either way, so an undelivered alert still yields its batch slot.
      if (!autoLift) {
        let sent = false;
        try {
          sent = (await io.alert(`:warning: [${env.ENVIRONMENT ?? 'unknown'}] ${pubkey}: timed suspension ended at `
            + `${formatSuspensionEnd(row.ends_at!)}; automatic lifting is off, so unsuspend it by hand.`)) === true;
        } catch (error) {
          console.error(`[timedSuspensionTick] due alert threw for ${pubkey}:`, errorText(error));
        }
        if (sent) summary.dueForManualLift += 1;
        else console.error(`[timedSuspensionTick] due alert not delivered: ${pubkey} ended at ${row.ends_at}; unsuspend it by hand`);
        // The prompt also stamps last_alerted_at, so Phase 3 does not name the same row again in
        // this tick; only last_prompted_at decides when it is prompted again.
        await cas(cur, sent
          ? { last_prompted_at: nowIso, last_alerted_at: nowIso, last_attempt_at: nowIso }
          : { last_attempt_at: nowIso });
        return;
      }

      // The lift is conditional on the relay suspension it targets (decision B), named by the
      // relay's suspended_at, so a newer suspension landing before it is never lifted at this
      // timer's end. Without a suspended_at there is nothing to condition on: a failed attempt,
      // with no claim (the alert after LIFT_ALERT_AFTER_ATTEMPTS asks a person to look).
      if (listed === null) return fail(cur, 'relay listed no suspended_at, so the lift cannot be conditional');
      const target = storedTarget ?? listed;

      // Claim, recording the target before the relay call, so a crash after it leaves the
      // value a recovered or retried lift may aim at. Losing means a moderator changed the
      // record since it was read: they win. lift_sent_at is written by the same claim: nothing
      // stands between it and the call below, and a crash after the call must still leave the
      // record that a lift of this target was attempted (earlierLiftOnRecord). It means attempted,
      // not delivered: the io reports a request that never left the worker as a failure too, and
      // that is treated the same, as the attempts-based rule before it was. The Keycast version goes
      // with it, so a lift Phase 0 recovers after a crash is still based on the read before it.
      if (!(await cas(cur, {
        status: 'lifting', claimed_at: nowIso, lift_suspended_at: target, lift_sent_at: nowIso,
        lift_keycast_version: keycastVersion,
      }))) {
        console.log(`[timedSuspensionTick] ${pubkey} changed before the claim; skipped`);
        return;
      }

      // The io never throws, but a throw or an answer outside the four outcomes is still a
      // failure, never a lift.
      let lift: ConditionalLift | undefined;
      try {
        lift = await io.relayUnsuspendIf(pubkey, target);
      } catch (error) {
        lift = { outcome: 'failed', error: errorText(error) };
      }
      const outcome = lift?.outcome;
      if (outcome === 'not_suspended') {
        // The timer's own earlier attempt is on record (on the row as read before the claim):
        // its lift landed between this tick's fresh read and this call. It is finished like the
        // fresh-read case above, so the person is told and Keycast is restored. The relay already
        // ran its repair in this same call. autoLift is true here: the switched-off branch
        // returned above.
        if (earlierLiftOnRecord(row)) {
          console.log(`[timedSuspensionTick] ${pubkey}: an earlier lift of suspended_at ${row.lift_suspended_at} `
            + 'landed before this call; finishing the lift');
          return finishLift(cur, { setAt: row.set_at, target: row.lift_suspended_at, keycastVersion });
        }
        return closeNotSuspended(cur, row);
      }
      if (outcome === 'changed') return closeReplaced(cur, target);
      if (outcome !== 'lifted') {
        const liftError = (lift?.outcome === 'failed' && lift.error) || 'no error given';
        // A failure report (a timeout, say) does not prove the unsuspend did not land. Read the
        // suspended list back: reverting a lift that did land would leave the next tick to mark
        // it already_lifted, with Keycast still suspended and nobody told. A confirmed "not
        // suspended" continues, after the relay's repair call. Still suspended at the target
        // reverts to active and retries, keeping the target. Suspended at a newer suspended_at
        // means the target was replaced; an earlier one (the list still catching up) or one that
        // is not a time is handled like still at the target.
        // Unreadable (or a throw) leaves the row 'lifting': Phase 0 settles it by a relay read
        // once the claim is STALE_CLAIM_MINUTES old, and alerts.
        let back: SuspensionEntry | 'unknown';
        try {
          back = await io.readSuspension(pubkey);
        } catch (error) {
          console.error(`[timedSuspensionTick] read-back after a failed unsuspend threw for ${pubkey}:`, errorText(error));
          back = 'unknown';
        }
        if (back !== 'unknown' && back.suspended === false) {
          console.log(`[timedSuspensionTick] unsuspend of ${pubkey} reported failure (${liftError}) `
            + 'but the suspended list shows it landed; continuing the lift');
          // The failure may be the relay's own "retry me" (repairLandedLift). A failed repair
          // returns the row to active, so the next tick repeats it and finishes the lift.
          const repair = await repairLandedLift(cur, target);
          if (repair === 'changed') return closeReplaced(cur, target);
          if (repair === 'failed') return;
        } else if (back === 'unknown') {
          // fail() keeps the status, so the claim and its claimed_at stand for Phase 0.
          return fail(cur, `relay unsuspend failed: ${liftError} (read-back unreadable)`);
        } else {
          const listedBack = back.suspendedAt;
          if (listedBack !== null) {
            const order = compareListedSuspension(listedBack, target);
            if (order === 'newer') return closeReplaced(cur, target, listedBack);
            if (order !== 'same') {
              return fail(cur, `read-back: ${notTargetError(order, listedBack, target)} (relay unsuspend failed: ${liftError})`,
                { status: 'active', claimed_at: null });
            }
          }
          // At the target, earlier, not a time, or with no suspended_at to compare: nothing shows
          // a replacement, and a retry is conditional on the target, so going back to active is safe.
          const seen = listedBack === null ? 'still suspended, no suspended_at listed' : 'still suspended';
          return fail(cur, `relay unsuspend failed: ${liftError} (read-back ${seen})`, { status: 'active', claimed_at: null });
        }
      }
      return finishLift(cur, { setAt: row.set_at, target, keycastVersion });
    });
  } catch (error) {
    console.error('[timedSuspensionTick] due-lift phase failed:', errorText(error));
  }

  // Phase 2: retry the Keycast step of lifts whose relay step landed. Never sends a message
  // (spec decision 14). Oldest attempt first, so one stuck row cannot starve the rest.
  try {
    const { results: pending } = await db.prepare(`
      SELECT * FROM timed_suspensions WHERE status = 'keycast_pending' ORDER BY last_attempt_at, pubkey LIMIT ?
    `).bind(TICK_BATCH).all<SuspensionRecord>();
    await eachRow(pending.filter(row => !handledInPhase1.has(row.pubkey)), async (row, cur) => {
      const pubkey = row.pubkey;
      // The suspension has ended (the relay lift landed): the told end date is forgotten in
      // the same write, whatever Phase 1 managed. A ban settles here too.
      const settle = async (also: CasFields = {}) => {
        if (await cas(cur, { status: 'lifted', last_error: null, end_told: 0, ...also })) summary.keycastSettled += 1;
      };
      const ban = await io.readBan(pubkey);
      // Unknown first: anything but a plain yes or no is unreadable.
      if (ban !== true && ban !== false) return fail(cur, 'relay ban list unreadable');
      // Banned since the lift: never re-activate Keycast; the ban owns the account now.
      // Withhold any unsent restored message here too, so Phase 3 cannot alert for it if
      // automatic lifting is off or the resend window has passed.
      if (ban) return settle(row.restore_notice !== 'sent' ? { restore_notice: 'withheld' } : {});

      const hold = await ageReviewHold(cur);
      if (hold !== 'clear') return;

      const read = await io.readKeycastStatusVersioned(pubkey);
      const keycast = read?.status;
      // Unknown first: 'unknown' or any value outside the four known ones.
      if (keycast !== 'active' && keycast !== 'banned' && keycast !== 'none' && keycast !== 'suspended') {
        return fail(cur, `Keycast status unreadable (${String(keycast)})`);
      }
      // Nothing left to restore: already active, banned (the ban owns it), or no Keycast account.
      // When the told-end flag is still set and no ban owns the account, check whether a newer
      // relay suspension stands before settling, so a self-custodied or already-active account
      // does not forget its promised end date while still suspended on the relay.
      if (keycast !== 'suspended') {
        if (keycast !== 'banned' && row.end_told === 1) {
          let entry: SuspensionEntry | 'unknown' | undefined;
          let entryWhy = '';
          try {
            entry = await io.readSuspension(pubkey);
          } catch (error) {
            entry = 'unknown';
            entryWhy = `: ${errorText(error)}`;
          }
          if (typeof entry === 'object' && entry !== null && entry.suspended === true) {
            if (await holdBackRestore(cur, { messageWithheld: false, withholdNotice: row.restore_notice !== 'sent' })) {
              summary.keycastSettled += 1;
            }
            return;
          }
          if (typeof entry !== 'object' || entry === null || entry.suspended !== false) {
            return fail(cur, `relay suspended list unreadable before settling${entryWhy}`);
          }
        }
        // Banned in Keycast but not on the relay, which is all Phase 2b's re-check reads: a message
        // that did not certainly go out must not be resent.
        return settle(keycast === 'banned' && row.restore_notice !== 'sent' ? { restore_notice: 'withheld' } : {});
      }
      // Automatic lifting off: a lift whose relay step landed before it was turned off is not
      // finished here. A failed attempt, so Phase 3 alerts a person after a few ticks; a manual
      // Unsuspend sets Keycast active and closes the record.
      if (!autoLift) return fail(cur, 'automatic lifting is off, so Keycast was not set active; unsuspend it by hand');
      const check = await clearToRestore(cur, { messageWithheld: false });
      if (check === 'suspended_again') {
        if (await holdBackRestore(cur, { messageWithheld: false, withholdNotice: row.restore_notice !== 'sent' })) {
          summary.keycastSettled += 1;
        }
        return;
      }
      if (check !== 'clear') return;
      // Conditional, like Phase 1: Keycast activates only an account still suspended and still at
      // the status_version the lift was based on. Not the one read above: a suspension made only in
      // Keycast since the lift has moved that one, and adopting it would undo the suspension. With
      // none stored, the read above is all there is, and without one there either the status-only
      // check applies. Left so on purpose: it takes a row in flight from before the column, or a
      // Keycast that returns no version, and automatic lifting has been off in production since it
      // shipped and is turned on only once the Keycast that returns versions is live.
      const expectedVersion = row.lift_keycast_version ?? (Number.isSafeInteger(read.version) ? read.version : null);
      const res = await io.keycastActivate(pubkey, undefined, { expectedStatus: 'suspended', expectedVersion });
      if (res.success || res.notFound) return settle();
      if (res.conflict) {
        // Changed in Keycast since the lift.
        if (await settleAfterConflict(cur, row.lift_suspended_at, row.restore_notice)) summary.keycastSettled += 1;
        return;
      }
      return fail(cur, `Keycast activate failed: ${res.error ?? (res.status ? `status ${res.status}` : 'no error given')}`);
    });
  } catch (error) {
    console.error('[timedSuspensionTick] Keycast retry phase failed:', errorText(error));
  }

  // Phase 2b: resend a restored message that did not certainly go out, once. Only rows whose
  // relay lift landed, within RESTORE_NOTICE_WINDOW_HOURS of the first send, and never in the
  // tick that made the first send. A lift Phase 0 recovered never had a first send: its record says
  // 'failed', and this is its one send, in the same tick if Keycast is already restored. A 'sending'
  // claim counts once it is STALE_CLAIM_MINUTES old (a tick that crashed after claiming); a fresher
  // one may still be in flight. Re-checked first, like the first send: banned, under an open
  // age-review case or suspended again means no resend ('withheld', and no alert: there is nothing
  // to tell the person). Unreadable or changed writes nothing, so a later tick in the window tries
  // again. Each row in its own try/catch, and never counted as a lift attempt.
  // For an open age-review case this is a decision, not a lost message (Matt, 2026-12-10): age
  // review supersedes the suspension and runs to its own end, so the message is dropped for good
  // and is not sent when the case closes.
  // Keycast is read too, because a suspension or ban made only there shows in none of those reads:
  // suspended or banned means no resend, as above. Unreadable waits, and so does a suspended account
  // whose row is still keycast_pending: that is the timer's own activate not yet done.
  // Not with automatic lifting off: Keycast is then left as it is, so the person may have no login
  // to read it with. The alert at the end of the window hands those messages to a person.
  // A resend that times out ends the phase for this tick: the service is not answering, and a
  // batch waiting out the limit in turn would outlast the cron interval. The rows not reached keep
  // their one resend for the next tick.
  try {
    const unconfirmed = !autoLift ? [] : (await db.prepare(`
      SELECT * FROM timed_suspensions
      WHERE status IN ('lifted','keycast_pending') AND restore_notice_attempts < ?
        AND datetime(restore_notice_at) >= datetime(?, ?)
        AND (restore_notice IN ('failed','unconfirmed')
          OR (restore_notice = 'sending' AND datetime(restore_notice_at) < datetime(?, ?)))
      ORDER BY datetime(restore_notice_at), pubkey LIMIT ?
    `).bind(
      RESTORE_NOTICE_MAX_ATTEMPTS, nowIso, `-${RESTORE_NOTICE_WINDOW_HOURS} hours`,
      nowIso, `-${STALE_CLAIM_MINUTES} minutes`, TICK_BATCH,
    ).all<SuspensionRecord>()).results;
    for (const row of unconfirmed.filter(r => !handledInPhase1.has(r.pubkey))) {
      const cur: RowCursor = { pubkey: row.pubkey, version: row.version, attempts: row.attempts };
      try {
        const check = await restoreCheck(cur);
        if (check === 'banned' || check === 'case_open' || check === 'suspended_again') {
          await cas(cur, { restore_notice: 'withheld' });
          console.log(`[timedSuspensionTick] ${row.pubkey}: restored message not resent (${check})`);
          continue;
        }
        if (check !== 'clear') {
          console.log(`[timedSuspensionTick] ${row.pubkey}: restored message resend waits (${check})`);
          continue;
        }
        // A throw is caught below and writes nothing, so it waits like an unreadable answer.
        const keycast = await io.readKeycastStatus(row.pubkey);
        if (keycast === 'banned' || (keycast === 'suspended' && row.status === 'lifted')) {
          await cas(cur, { restore_notice: 'withheld' });
          console.log(`[timedSuspensionTick] ${row.pubkey}: restored message not resent (${keycast} in Keycast)`);
          continue;
        }
        if (keycast !== 'active' && keycast !== 'none') {
          console.log(`[timedSuspensionTick] ${row.pubkey}: restored message resend waits (Keycast ${String(keycast)})`);
          continue;
        }
        if (!(await cas(cur, {
          restore_notice: 'sending', restore_notice_attempts: RESTORE_NOTICE_MAX_ATTEMPTS, restore_notice_at: nowIso,
        }))) {
          console.log(`[timedSuspensionTick] ${row.pubkey} changed before the restored message resend; skipped`);
          continue;
        }
        let outcome: NoticeOutcome;
        try {
          outcome = await io.notifyOutcome(row.pubkey, 'ACCOUNT_RESTORED', TIMER_REASON);
        } catch (error) {
          console.error(`[timedSuspensionTick] restored message resend threw for ${row.pubkey}:`, errorText(error));
          outcome = 'unknown';
        }
        const state = NOTICE_STATE[outcome] ?? 'unconfirmed';
        await recordNoticeOutcome(db, { pubkey: row.pubkey, setAt: row.set_at, attempt: RESTORE_NOTICE_MAX_ATTEMPTS }, state);
        console.log(`[timedSuspensionTick] ${row.pubkey}: restored message resent (${state})`);
        if (outcome === 'timed_out') {
          console.error('[timedSuspensionTick] the message service is not answering; the other resends wait for the next tick');
          break;
        }
      } catch (error) {
        console.error(`[timedSuspensionTick] restored message resend failed for ${row.pubkey}:`, errorText(error));
      }
    }
  } catch (error) {
    console.error('[timedSuspensionTick] restored message resend phase failed:', errorText(error));
  }

  // Phase 3: one alert per tick for rows that keep failing (throttled per row), for any Phase 0
  // recovery, and for a lift settled after a Keycast refusal that a person has to look at
  // (settleAfterConflict): that row stores its own text, printed in full, and is named until one
  // alert with it was delivered, then never again.
  try {
    const { results: stuck } = await db.prepare(`
      SELECT * FROM timed_suspensions
      WHERE (status IN ('active','lifting','keycast_pending') AND attempts >= ?
          AND (last_alerted_at IS NULL OR datetime(last_alerted_at) < datetime(?, ?)))
        OR (status = 'lifted' AND last_error IS NOT NULL AND last_alerted_at IS NULL)
      ORDER BY pubkey
    `).bind(LIFT_ALERT_AFTER_ATTEMPTS, nowIso, `-${ALERT_THROTTLE_HOURS} hours`).all<SuspensionRecord>();
    const lines = [...eventLines.values()];
    const linedRows: SuspensionRecord[] = [];
    for (const row of stuck) {
      if (eventLines.has(row.pubkey)) continue;
      const step = row.status === 'keycast_pending' ? 'keycast' : 'relay';
      lines.push(row.status === 'lifted'
        ? `• ${row.pubkey}: keycast step, ${row.last_error}`
        : `• ${row.pubkey}: ${step} step, ${row.attempts} attempts, `
          + `last error: ${(row.last_error ?? 'none').slice(0, ALERT_ERROR_CHARS)}`);
      linedRows.push(row);
    }
    if (lines.length > 0) {
      const shown = lines.slice(0, ALERT_MAX_LINES);
      const more = lines.length - shown.length;
      const text = `:rotating_light: [${env.ENVIRONMENT ?? 'unknown'}] ${lines.length} timed suspension(s) not lifting\n`
        + shown.join('\n') + (more > 0 ? `\n+${more} more` : '');
      // Only rows named in the message are marked; the rest are named on a later tick.
      const namedRows = linedRows.slice(0, Math.max(0, ALERT_MAX_LINES - eventLines.size));
      let sent = false;
      try {
        sent = (await io.alert(text)) === true;
      } catch (error) {
        console.error('[timedSuspensionTick] alert threw:', errorText(error));
      }
      if (!sent) {
        // No webhook, or it failed: the log is the trace, so it carries every line, uncapped.
        // Not marked, so the next tick retries the stuck rows.
        console.error(`[timedSuspensionTick] alert not delivered: [${env.ENVIRONMENT ?? 'unknown'}] `
          + `${lines.length} timed suspension(s) not lifting\n${lines.join('\n')}`);
      } else {
        for (const row of namedRows) {
          try {
            await casSuspensionRecord(db, row.pubkey, row.version, { last_alerted_at: nowIso });
          } catch (error) {
            console.error(`[timedSuspensionTick] could not mark ${row.pubkey} alerted:`, errorText(error));
          }
        }
      }
    }
  } catch (error) {
    console.error('[timedSuspensionTick] alert phase failed:', errorText(error));
  }

  // Phase 3, restored messages: one alert per tick naming each restored message the timer has
  // given up on, so a person sends it by hand. Given up on: the resend did not go out (or a
  // 'sending' claim from it is stale), or no resend went out within the window. Each row is
  // named once: marked only when the alert was delivered, so an undelivered one is retried.
  // Marked after the alert, not claimed before it, so two overlapping ticks can both name a row:
  // a duplicate alert is better than one lost to a crash between the claim and the alert.
  try {
    const { results: givenUp } = await db.prepare(`
      SELECT * FROM timed_suspensions
      WHERE status IN ('lifted','keycast_pending') AND restore_notice IN ('failed','unconfirmed','sending')
        AND restore_notice_alerted_at IS NULL
        AND ((restore_notice_attempts >= ?
              AND (restore_notice <> 'sending' OR datetime(restore_notice_at) < datetime(?, ?)))
          OR datetime(restore_notice_at) < datetime(?, ?))
      ORDER BY datetime(restore_notice_at), pubkey
    `).bind(
      RESTORE_NOTICE_MAX_ATTEMPTS, nowIso, `-${STALE_CLAIM_MINUTES} minutes`, nowIso, `-${RESTORE_NOTICE_WINDOW_HOURS} hours`,
    ).all<SuspensionRecord>();
    if (givenUp.length > 0) {
      const lineFor = (row: SuspensionRecord) => {
        const failed = row.restore_notice === 'failed';
        const resent = row.restore_notice_attempts >= RESTORE_NOTICE_MAX_ATTEMPTS;
        // A resend that certainly failed says nothing about the first send, which may have arrived:
        // only a single failed attempt rules out a message already there.
        const what = failed && resent ? 'the automatic resend of the restored message could not be sent. '
          : `the restored message ${failed ? 'could not be sent' : 'may not have arrived'}${resent
            ? ', even after the automatic resend. '
            : `, and no automatic resend went out within ${RESTORE_NOTICE_WINDOW_HOURS} hours. `}`;
        const check = failed
          ? (resent ? 'Check the Messages view first: an earlier one may be there. ' : '')
          : 'Check the Messages view first: it may be there. ';
        return `• ${row.pubkey}: ${what}${check}${MANUAL_RESTORE_NOTICE_CHECK}`;
      };
      const named = givenUp.slice(0, ALERT_MAX_LINES);
      const more = givenUp.length - named.length;
      const text = `:envelope: [${env.ENVIRONMENT ?? 'unknown'}] ${givenUp.length} restored message(s) not confirmed\n`
        + named.map(lineFor).join('\n') + (more > 0 ? `\n+${more} more` : '');
      let sent = false;
      try {
        sent = (await io.alert(text)) === true;
      } catch (error) {
        console.error('[timedSuspensionTick] restored message alert threw:', errorText(error));
      }
      if (!sent) {
        // The log is the trace, uncapped. Not marked, so the next tick names them again.
        console.error(`[timedSuspensionTick] restored message alert not delivered: [${env.ENVIRONMENT ?? 'unknown'}] `
          + `${givenUp.length} restored message(s) not confirmed\n${givenUp.map(lineFor).join('\n')}`);
      } else {
        for (const row of named) {
          try {
            await casSuspensionRecord(db, row.pubkey, row.version, { restore_notice_alerted_at: nowIso });
          } catch (error) {
            console.error(`[timedSuspensionTick] could not mark ${row.pubkey}'s restored message alerted:`, errorText(error));
          }
        }
      }
    }
  } catch (error) {
    console.error('[timedSuspensionTick] restored message alert phase failed:', errorText(error));
  }

  return summary;
}
