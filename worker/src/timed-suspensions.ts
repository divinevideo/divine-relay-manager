// ABOUTME: Timed (auto-expiring) suspensions: the per-account record (one row per pubkey), its
// ABOUTME: compare-and-swap writes, the decision-row helper, and the I/O seam a lift runs through.
import {
  checkSuspensionDuration, DURATION_ERROR, formatSuspensionEnd, SUSPENSION_ACTIONS, suspensionEndsAt,
  type TimedSuspensionView, type UnbanSuspensionChoice, type UnbanSuspensionState,
} from '../../shared/suspension';
import { ageReviewActiveGuard, type AgeReviewEnv } from './age-review';
import { markHumanReviewed } from './human-decision';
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
}

// Automatic lifting is behind a switch, off unless the var is exactly "true". The relay and
// Keycast writes a lift makes cannot be made conditional on the state the tick read, so a
// moderator's action landing in that window could be undone. Until Platform supplies
// conditional enforcement writes (or an alternative is designed and reviewed), the timer only
// alerts when an end passes, a moderator unsuspends by hand, and the person is never told an
// end date. A missing or unrecognised value is off: fail closed.
export interface AutoLiftEnv { TIMED_SUSPENSION_AUTO_LIFT_ENABLED?: string }
export function autoLiftEnabled(env: AutoLiftEnv): boolean {
  return env.TIMED_SUSPENSION_AUTO_LIFT_ENABLED === 'true';
}

// Every ends_at comparison elsewhere must use datetime(ends_at): ISO text ('T') sorts after
// datetime('now') (' ') on the same day, so a lexical compare delays expiry to midnight.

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

// A new suspension (or re-suspension) starts a clean active record. Refused ({ recorded: false }) while a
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
      last_alerted_at = NULL, claimed_at = NULL, version = timed_suspensions.version + 1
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
// that read; every write below compares against the version it checked.
export async function changeSuspensionEnd(
  db: D1Database,
  a: { pubkey: string; endsAt: string | null; moderator: string | null; ifShown?: number | null },
): Promise<ChangeEndResult> {
  const row = await getSuspensionRecord(db, a.pubkey);
  const now = new Date().toISOString();

  // The dialog's version first: a record that moved since (a tick claim included) is a
  // conflict, so the unban reports 'changed' as it does for the other choices.
  if (a.ifShown !== undefined && !suspensionAsShown(row, a.ifShown)) return { kind: 'conflict' };
  if (row && (row.status === 'lifting' || row.status === 'keycast_pending')) return { kind: 'ending' };

  if (row && (row.status === 'active' || row.status === 'cancelled_ban')) {
    const won = await db.prepare(`
      UPDATE timed_suspensions
      SET ends_at = ?, changed_by = ?, changed_at = ?, status = 'active', attempts = 0, last_error = NULL,
          last_attempt_at = NULL, last_alerted_at = NULL, version = version + 1
      WHERE pubkey = ? AND version = ?
      RETURNING end_told, set_at
    `).bind(a.endsAt, a.moderator, now, a.pubkey, row.version).first<{ end_told: number; set_at: string }>();
    return won
      ? { kind: 'changed', previousEndsAt: row.ends_at, created: false, endToldBefore: won.end_told === 1, setAt: won.set_at }
      : { kind: 'conflict' };
  }

  if (row) {
    // lifted / already_lifted / cancelled_unsuspend: a new suspension period starts here.
    // end_told is not reset: the person was told about the earlier period, and the flag carries over.
    const won = await db.prepare(`
      UPDATE timed_suspensions
      SET ends_at = ?, status = 'active', set_by = ?, set_at = ?, changed_by = NULL, changed_at = NULL,
          attempts = 0, last_error = NULL, last_attempt_at = NULL, last_alerted_at = NULL, claimed_at = NULL,
          version = version + 1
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
  'status' | 'attempts' | 'last_error' | 'last_attempt_at' | 'last_alerted_at' | 'claimed_at' | 'end_told'>>;
const CAS_COLUMNS = [
  'status', 'attempts', 'last_error', 'last_attempt_at', 'last_alerted_at', 'claimed_at', 'end_told',
] as const;

// Which notice the told-end flag describes: the period (`set_at`) and the end date (`ends_at`)
// it announced. `ends_at` matters because a late acknowledgement of a dated notice, arriving
// after the unban path set ends_at to NULL, must mark nothing. NULL is matched with IS.
export type EndToldKey = { pubkey: string; setAt: string; endsAt: string | null };

// Sets the flag on exactly the record instance the notice was sent for. Does not touch
// `version`: the flag is bookkeeping, and bumping it would make an in-flight CAS lose for nothing.
// Setting it (told = 1) also needs a live record: every write that ends a suspension leaves
// set_at and ends_at as they were, so a dated notice acknowledged after the suspension ended
// would otherwise mark the ended record, and a later undated suspend would withdraw a date
// from someone already restored. 'lifting' counts as live (the lift has not landed yet);
// 'keycast_pending' does not (the relay lift has landed). Clearing (told = 0) is always safe.
export async function markEndTold(db: D1Database, key: EndToldKey, told: 0 | 1): Promise<boolean> {
  const live = told === 1 ? ` AND status IN ('active','lifting','cancelled_ban')` : '';
  const res = await db.prepare(
    `UPDATE timed_suspensions SET end_told = ? WHERE pubkey = ? AND set_at = ? AND ends_at IS ?${live}`,
  ).bind(told, key.pubkey, key.setAt, key.endsAt).run();
  return res.meta.changes > 0;
}

// Best effort: a failure here never blocks the action that called it. Never bumps `version`.
// Only the record instance `setAt` names is written, so a re-suspend that replaced the record
// since the caller read it keeps its own flag. For the tick's restore, which goes out before
// the record reaches 'lifted'. Every write that ends a live record clears the flag itself;
// see clearEndedEndTold for a record that had already ended.
export async function clearEndTold(db: D1Database, pubkey: string, setAt: string): Promise<void> {
  try {
    await db.prepare('UPDATE timed_suspensions SET end_told = 0 WHERE pubkey = ? AND set_at = ?').bind(pubkey, setAt).run();
  } catch (error) {
    console.error('[clearEndTold] Failed to clear the told-end flag:', error);
  }
}

// After a moderator really ends a suspension (manual Unsuspend, unban End now). An ended record
// is not touched by the ending write. Every write that ends a record clears the flag itself, so
// today an ended record holds 0 and this is a safeguard: it matters once something closes the
// timed record while a newer suspension stands on the relay and keeps the flag (the stand-down
// the conditional-lift change, PR #469, adds). Lifting that newer suspension ends it, so the flag
// goes too. Only ended statuses are written: a re-suspend makes the record active again, so a
// flag set for it is never wiped. Best effort, never throws, never bumps `version`.
export async function clearEndedEndTold(db: D1Database, pubkey: string): Promise<void> {
  try {
    await db.prepare(`
      UPDATE timed_suspensions SET end_told = 0
      WHERE pubkey = ? AND status IN ('lifted','already_lifted','cancelled_unsuspend')
    `).bind(pubkey).run();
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

// Best effort: a failure here never blocks the suspension change itself. Only a human action
// marks the account human reviewed; the timer's own rows must not. False also covers a failed
// markHumanReviewed: deliberately stricter than handleLogDecision, because that mark is what
// stops auto-hide overriding the decision.
export async function recordSuspensionDecision(
  db: D1Database,
  a: { pubkey: string; action: string; reason: string; moderator: string | null; human: boolean },
): Promise<boolean> {
  try {
    await db.prepare(`
      INSERT INTO moderation_decisions (target_type, target_id, action, reason, moderator_pubkey)
      VALUES ('pubkey', ?, ?, ?, ?)
    `).bind(a.pubkey, a.action, a.reason, a.moderator).run();
    if (a.human && !(await markHumanReviewed(db, 'pubkey', a.pubkey))) return false;
    return true;
  } catch (error) {
    console.error('[recordSuspensionDecision] Failed to record decision:', error);
    return false;
  }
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

export interface SuspensionIo {
  readBan(pubkey: string): Promise<boolean | 'unknown'>;
  readSuspension(pubkey: string): Promise<SuspensionEntry | 'unknown'>;
  readKeycastStatus(pubkey: string): Promise<KeycastStatusRead>;
  hasOpenAgeReviewCase(pubkey: string): Promise<boolean>; // throws when it cannot tell
  relayUnsuspend(pubkey: string): Promise<{ success: boolean; error?: string }>;
  keycastActivate(pubkey: string, actor?: string): Promise<KeycastResult>;
  keycastSuspend(pubkey: string, actor?: string): Promise<KeycastResult>;
  // Resolves true only when moderation-service accepted the send (dm_sent true).
  notify(pubkey: string, action: AccountNoticeAction, reason: string, end?: NoticeEnd): Promise<boolean>;
  alert(text: string): Promise<boolean>;
}

export type KeycastLeg = 'ok' | 'not_applicable' | 'failed';

// A synchronous throw becomes a rejection, so allSettled sees it like any other failure.
function started<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return fn();
  } catch (error) {
    return Promise.reject(error);
  }
}

// What follows a relay unsuspend, for both the manual Unsuspend and the timer: the one
// "restored" notice and Keycast back to active, started together. Never throws. The notice
// has no timeout and waitUntil work is cut off about 30s after the response, so a slow
// moderation-service must not hold the Keycast step back, and neither leg's failure stops
// the other. Send-once does not depend on the ordering: Phase 2 never notifies. The Keycast
// result is returned because the timer retries a failed leg without sending the notice again.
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
  if (keycast.status === 'rejected') {
    console.error(`[restoreAfterLift] Keycast activate threw for ${pubkey}:`, keycast.reason);
    return 'failed';
  }
  const res = keycast.value;
  if (res.success) return 'ok';
  if (res.notFound) {
    // Self-custody: no Keycast account, and the relay lift is the whole restore (#269).
    console.log(`[restoreAfterLift] Keycast activate not applicable for ${pubkey}: no keycast account`);
    return 'not_applicable';
  }
  console.error(`[restoreAfterLift] Keycast activate failed for ${pubkey}: ${res.error}`);
  return 'failed';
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
    return { state: 'not_suspended', waitUntil };
  }

  const resuspend = () => waitUntil.push(keycastLeg('suspend', pubkey, () => io.keycastSuspend(pubkey, a.moderator)));

  // The record moved during the relay unban, so no choice is applied and the timer and the
  // person's messages are left as they are. The relay suspension still stands (read above), so
  // Keycast follows it to suspended, as for end_failed. Left banned, the timer would cancel on
  // the Keycast ban and Change end date would refuse it, with no Unban offered (the relay is not
  // banned): a stuck timer. Keycast's signing gate treats banned and suspended alike, so the
  // account is no less restricted.
  // Not while a lift is running: the timer sets Keycast active when it finishes, and a suspend
  // landing after that would never be repaired, so Keycast is left as it is and the outcome is
  // unknown ("left as it was" would be untrue). One statement bumps the version only where no
  // lift is running, so a tick that read the row before it loses its claim rather than racing
  // this suspend. A suspension that ended during the relay unban (lifted, already_lifted,
  // cancelled_unsuspend) is unknown for the same reason as one lifting, and is left as it is,
  // Keycast included: whatever ended it owns the restore.
  const changedSince = async (d1: D1Database): Promise<UnbanChoiceResult> => {
    try {
      const held = await d1.prepare(`
        UPDATE timed_suspensions SET version = version + 1 WHERE pubkey = ? AND status IN ('active','cancelled_ban')
      `).bind(pubkey).run();
      if (held.meta.changes > 0) {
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
      resuspend();
      return { state: 'end_failed', waitUntil };
    }
    // Why the restore is withheld, when it is: the record moved, or could not be checked.
    let withheld: 'changed' | 'unchecked' | null = null;
    if (db && shownVersion === undefined) {
      try {
        await endSuspensionRecord(db, pubkey, 'cancelled_unsuspend');
      } catch (error) {
        // Harmless: the timer later finds the account unsuspended and closes the record.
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
  // rewritten (nor changed_by): only a cancelled_ban row needs its status back to active.
  // Every write compares against the version read here, so a moderator's change or a timer
  // claim landing since wins (F7) rather than being overwritten with this read's end.
  let endsAt: string | null = null;
  let reactivated = false;
  // The resumed record, for the told-end flag: set_at plus ends_at name the notice it describes.
  let resumed: { setAt: string; endTold: boolean } | null = null;
  if (db) {
    try {
      const row = await getSuspensionRecord(db, pubkey);
      if (shownVersion !== undefined && !suspensionAsShown(row, shownVersion)) return changedSince(db);
      if (row && IN_FORCE.includes(row.status)) {
        // A lift in flight wins (F7).
        if (row.status === 'lifting' || row.status === 'keycast_pending') return unknown();
        endsAt = row.ends_at;
        resumed = { setAt: row.set_at, endTold: row.end_told === 1 };
        if (endsAt !== null || row.status === 'cancelled_ban') {
          // An active row changes nothing but its version: a tick that read it before this
          // unban then loses its claim and re-reads next time, after this unban's Keycast
          // suspend, rather than racing it.
          const won = await casSuspensionRecord(db, pubkey, row.version, row.status === 'cancelled_ban'
            ? { status: 'active', attempts: 0, last_error: null, last_alerted_at: null }
            : {});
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
  const recordDb = db;
  if (recordDb && resumed && entry.reason !== 'age_review') {
    const key = { pubkey, setAt: resumed.setAt, endsAt };
    if (a.autoLift && endsAt !== null && new Date(endsAt).getTime() > a.now.getTime()) {
      waitUntil.push(noticeLeg(io, pubkey, 'ACCOUNT_SUSPENSION_CHANGED', 'Suspension resumed', endsAt,
        () => markEndTold(recordDb, key, 1)));
    } else if (resumed.endTold && (!a.autoLift || endsAt === null)) {
      waitUntil.push(noticeLeg(io, pubkey, 'ACCOUNT_SUSPENSION_CHANGED', WITHDRAWN_REASON, END_WITHDRAWN,
        () => markEndTold(recordDb, key, 0)));
    }
  }
  const reason = `Unbanned; suspension resumed ${endsAt ? `until ${formatSuspensionEnd(endsAt)}` : 'with no end date'}`;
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
  return { state: 'resumed', endsAt, decisionRecorded, waitUntil };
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

  const [ban, entry, keycast] = await Promise.all([
    io.readBan(pubkey), io.readSuspension(pubkey), io.readKeycastStatus(pubkey),
  ]);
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

  const endsAt = suspensionEndsAt(checked.duration, new Date());
  let changed: ChangeEndResult;
  try {
    changed = await changeSuspensionEnd(db, { pubkey, endsAt, moderator: moderator ?? null });
  } catch (error) {
    console.error('[handleChangeSuspensionEnd] save failed:', error);
    return refuse(corsHeaders, 503, 'db_unavailable', 'Could not save the suspension end date. Try again.');
  }
  if (changed.kind === 'ending') {
    return refuse(corsHeaders, 409, 'suspension_ending', 'This suspension is ending now. Check again in a few minutes.');
  }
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
const RECOVERED_REASON = 'Timed suspension ended (recovered; restored message may not have gone out)';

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
  // Phase 1 lifts whose restored message was withheld on an unreadable ban re-read.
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
  // `also` is written in the same CAS, for a failure that settles another column too.
  const fail = async (cur: RowCursor, error: string, also: CasFields = {}): Promise<void> => {
    summary.failed += 1;
    console.error(`[timedSuspensionTick] attempt failed for ${cur.pubkey}: ${error}`);
    try {
      await cas(cur, {
        ...also, attempts: cur.attempts + 1, last_error: error.slice(0, STORED_ERROR_CHARS), last_attempt_at: nowIso,
      });
    } catch (casError) {
      console.error(`[timedSuspensionTick] could not record the failed attempt for ${cur.pubkey}:`, errorText(casError));
    }
  };

  // Each row in its own try/catch: a throw is a failed attempt for that row only.
  const eachRow = async (rows: SuspensionRecord[], step: (row: SuspensionRecord, cur: RowCursor) => Promise<void>) => {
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
  // the record version cannot show a case opening: it is asked again here. The ban is read
  // first and the record last, so the record read sits closest to the action. Fails closed:
  // anything but "not banned, no open case, record unchanged" leaves the row for retry.
  // messageWithheld: Phase 1 calls this after the relay lift and before the one restored
  // message. Phase 2 finishes Keycast later but never sends that message (decision 14), so an
  // unreadable re-read there means the person would never be told: alert, for a hand send.
  // (A ban needs no message; a moderator's change sends its own.)
  const clearToRestore = async (cur: RowCursor, a: { messageWithheld: boolean }): Promise<boolean> => {
    let ban: boolean | 'unknown';
    let why = '';
    try {
      ban = await io.readBan(cur.pubkey);
    } catch (error) {
      ban = 'unknown';
      why = `: ${errorText(error)}`;
    }
    if (ban !== false) {
      if (ban !== true && a.messageWithheld) {
        eventLines.set(cur.pubkey,
          `• ${cur.pubkey}: keycast step, the relay lift landed but the ban list could not be re-read, so the `
          + 'restored message was not sent; send it by hand once the account is confirmed not banned');
      }
      await fail(cur, ban === true
        ? 'banned before the restore'
        : `relay ban list unreadable before the restore${why}`);
      return false;
    }
    let caseOpen: unknown;
    let caseWhy = '';
    try {
      caseOpen = await io.hasOpenAgeReviewCase(cur.pubkey);
    } catch (error) {
      caseOpen = 'unknown';
      caseWhy = `: ${errorText(error)}`;
    }
    if (caseOpen !== false) {
      if (a.messageWithheld) {
        // The lift may also have removed the relay suspension age review just applied, and
        // Phase 2 never sends the restored message: a person checks both.
        const what = caseOpen === true ? 'an age-review case opened' : 'the age-review case check failed';
        eventLines.set(cur.pubkey,
          `• ${cur.pubkey}: keycast step, the relay lift landed but ${what} before the restore, so the `
          + 'restored message was not sent and Keycast was left as it is; check the relay suspension, '
          + 'and send the restored message by hand only once no age-review case is open');
      }
      await fail(cur, caseOpen === true
        ? 'age-review case open before the restore'
        : `age-review check failed before the restore${caseWhy}`);
      return false;
    }
    const current = await getSuspensionRecord(db, cur.pubkey);
    if (current?.version !== cur.version) {
      // A moderator acted: their change stands, and nothing is written over it.
      console.log(`[timedSuspensionTick] ${cur.pubkey} changed before the restore; skipped`);
      return false;
    }
    return true;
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
      if (entry.suspended) {
        // The lift never landed: back to active, and Phase 1 retries it.
        if (await cas(cur, { status: 'active', claimed_at: null })) {
          summary.recovered += 1;
          eventLines.set(row.pubkey,
            `• ${row.pubkey}: relay step, stale lift claim recovered; the lift had not landed, so it was returned to active for retry`);
        }
        return;
      }
      // The relay lift landed but the tick stopped before recording it, so the restored
      // message and the decision row may be missing. Finish only the Keycast step.
      if (await cas(cur, { status: 'keycast_pending', attempts: 0, last_error: null, claimed_at: null })) {
        summary.recovered += 1;
        await recordSuspensionDecision(db, {
          pubkey: row.pubkey, action: SUSPENSION_ACTIONS.autoUnsuspend, reason: RECOVERED_REASON,
          moderator: null, human: false,
        });
        eventLines.set(row.pubkey,
          `• ${row.pubkey}: keycast step, stale lift claim recovered; the relay lift had landed, `
          + 'so the restored message may not have gone out');
      }
    });
  } catch (error) {
    console.error('[timedSuspensionTick] stale-claim recovery failed:', errorText(error));
  }

  // Phase 1: due lifts. datetime(ends_at), never a plain text compare (see the note at the top).
  // Prioritize rows waiting the longest since they became due or were last checked. Rows
  // blocked by a hold or an error give other due rows a turn on the next tick.
  // With automatic lifting off, a row alerted in the last ALERT_THROTTLE_HOURS is left out, so
  // it is alerted at most that often and a batch of alerted rows never crowds out the rest.
  try {
    const { results: due } = await db.prepare(`
      SELECT * FROM timed_suspensions
      WHERE status = 'active' AND ends_at IS NOT NULL AND datetime(ends_at) <= datetime(?)
        AND (? OR last_alerted_at IS NULL OR datetime(last_alerted_at) < datetime(?, ?))
      ORDER BY COALESCE(datetime(last_attempt_at), datetime(ends_at)), attempts, ends_at, pubkey LIMIT ?
    `).bind(nowIso, autoLift ? 1 : 0, nowIso, `-${ALERT_THROTTLE_HOURS} hours`, TICK_BATCH).all<SuspensionRecord>();
    await eachRow(due, async (row, cur) => {
      const pubkey = row.pubkey;
      handledInPhase1.add(pubkey);
      // allSettled, so a read that throws never leaves the other running unawaited. A throw
      // reads as unknown, and a known ban from the other source still wins.
      const [banRead, keycastRead] = await Promise.allSettled([io.readBan(pubkey), io.readKeycastStatus(pubkey)]);
      const ban = banRead.status === 'fulfilled' ? banRead.value : 'unknown';
      const keycast = keycastRead.status === 'fulfilled' ? keycastRead.value : 'unknown';
      const why = (read: PromiseSettledResult<unknown>) =>
        (read.status === 'rejected' ? `: ${errorText(read.reason)}` : '');
      // A known ban wins, even over an unreadable answer from the other source.
      if (ban === true || keycast === 'banned') {
        if (await cas(cur, { status: 'cancelled_ban' })) {
          summary.cancelledByBan += 1;
          await recordSuspensionDecision(db, {
            pubkey, action: SUSPENSION_ACTIONS.cancelTimer, reason: 'Account is banned', moderator: null, human: false,
          });
        }
        return;
      }
      if (ban !== false) return fail(cur, `relay ban list unreadable${why(banRead)}`);
      if (keycast !== 'active' && keycast !== 'suspended' && keycast !== 'none') {
        return fail(cur, `Keycast status unreadable${why(keycastRead)}`);
      }

      const hold = await ageReviewHold(cur);
      if (hold === 'hold') { summary.waiting += 1; return; }
      if (hold === 'failed') return;

      const entry = await io.readSuspension(pubkey);
      if (entry === 'unknown') return fail(cur, 'relay suspended list unreadable');
      if (!entry.suspended) {
        // Lifted some other way (age review cleared it, say): done, with no message and no
        // Keycast change (spec decision 12).
        if (await cas(cur, { status: 'already_lifted', end_told: 0 })) {
          summary.alreadyLifted += 1;
          await recordSuspensionDecision(db, {
            pubkey, action: SUSPENSION_ACTIONS.cancelTimer, reason: 'Account was no longer suspended',
            moderator: null, human: false,
          });
        }
        return;
      }
      // An age-review suspension is the age-review flow's to lift, never the timer's.
      if (entry.reason === 'age_review') return fail(cur, 'age_review row');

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
        await cas(cur, sent ? { last_alerted_at: nowIso, last_attempt_at: nowIso } : { last_attempt_at: nowIso });
        return;
      }

      // Claim. Losing means a moderator changed the record since it was read: they win.
      if (!(await cas(cur, { status: 'lifting', claimed_at: nowIso }))) {
        console.log(`[timedSuspensionTick] ${pubkey} changed before the claim; skipped`);
        return;
      }

      let lift: { success: boolean; error?: string } | undefined;
      try {
        lift = await io.relayUnsuspend(pubkey);
      } catch (error) {
        lift = { success: false, error: errorText(error) };
      }
      if (lift?.success !== true) {
        // A failure report (a timeout, say) does not prove the unsuspend did not land. Read the
        // suspended list back: reverting a lift that did land would leave the next tick to mark
        // it already_lifted, with Keycast still suspended and nobody told. A confirmed "not
        // suspended" continues; a confirmed "still suspended" reverts to active and retries.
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
          console.log(`[timedSuspensionTick] unsuspend of ${pubkey} reported failure (${lift?.error ?? 'no error given'}) `
            + 'but the suspended list shows it landed; continuing the lift');
        } else if (back === 'unknown') {
          // fail() keeps the status, so the claim and its claimed_at stand for Phase 0.
          return fail(cur, `relay unsuspend failed: ${lift?.error ?? 'no error given'} (read-back unreadable)`);
        } else {
          summary.failed += 1;
          const error = `relay unsuspend failed: ${lift?.error ?? 'no error given'} (read-back still suspended)`;
          console.error(`[timedSuspensionTick] attempt failed for ${pubkey}: ${error}`);
          await cas(cur, {
            status: 'active', attempts: cur.attempts + 1, last_error: error.slice(0, STORED_ERROR_CHARS),
            last_attempt_at: nowIso, claimed_at: null,
          });
          return;
        }
      }
      // From here a throw leaves the row as it is: 'lifting' (Phase 0 recovers it after
      // STALE_CLAIM_MINUTES and alerts) or 'keycast_pending' (Phase 2 retries Keycast).
      // Never back to 'active': the relay lift has landed.

      // Losing this CAS means a manual Unsuspend ended the record during the relay call and
      // sent its own restored message, so stop with none. The opposite ordering, a manual
      // Unsuspend just after this CAS, sends a second restored message: accepted (F13; manual
      // Unsuspend does not consult the timer record, only the ban list).
      if (!(await cas(cur, { status: 'keycast_pending', attempts: 0, last_error: null, claimed_at: null }))) {
        console.log(`[timedSuspensionTick] ${pubkey} was ended by a moderator during the lift; no message sent`);
        return;
      }
      summary.lifted += 1;
      await recordSuspensionDecision(db, {
        pubkey, action: SUSPENSION_ACTIONS.autoUnsuspend, reason: TIMER_REASON, moderator: null, human: false,
      });
      // A ban or a moderator change since the first reads: no message, no Keycast. The row
      // stays keycast_pending; Phase 2 settles a ban without a call on a later tick.
      if (!(await clearToRestore(cur, { messageWithheld: true }))) return;
      // The restore is going out: the suspension has ended, so the told date no longer applies.
      // Cleared with the restore, not on its acknowledgement; every stand-down above keeps it.
      // Cleared here, not only by the 'lifted' write below: a failed Keycast leg leaves the row
      // keycast_pending (re-suspendable) after the restored message went out. That failure's own
      // write clears it as well, so a failed best-effort clear here cannot leave the date set.
      await clearEndTold(db, pubkey, row.set_at);
      // Start the restored notice and Keycast activation together.
      const leg = await restoreAfterLift(io, pubkey, { reason: TIMER_REASON });
      if (leg === 'failed') return fail(cur, 'Keycast activate failed', { end_told: 0 });
      await cas(cur, { status: 'lifted', end_told: 0 });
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
      const settle = async () => {
        if (await cas(cur, { status: 'lifted', last_error: null, end_told: 0 })) summary.keycastSettled += 1;
      };
      const ban = await io.readBan(pubkey);
      // Unknown first: anything but a plain yes or no is unreadable.
      if (ban !== true && ban !== false) return fail(cur, 'relay ban list unreadable');
      // Banned since the lift: never re-activate Keycast; the ban owns the account now.
      if (ban) return settle();

      const hold = await ageReviewHold(cur);
      if (hold !== 'clear') return;

      const keycast = await io.readKeycastStatus(pubkey);
      // Unknown first: 'unknown' or any value outside the four known ones.
      if (keycast !== 'active' && keycast !== 'banned' && keycast !== 'none' && keycast !== 'suspended') {
        return fail(cur, `Keycast status unreadable (${String(keycast)})`);
      }
      // Nothing left to restore: already active, banned (the ban owns it), or no Keycast account.
      if (keycast !== 'suspended') return settle();
      // Automatic lifting off: a lift whose relay step landed before it was turned off is not
      // finished here. A failed attempt, so Phase 3 alerts a person after a few ticks; a manual
      // Unsuspend sets Keycast active and closes the record.
      if (!autoLift) return fail(cur, 'automatic lifting is off, so Keycast was not set active; unsuspend it by hand');
      if (!(await clearToRestore(cur, { messageWithheld: false }))) return;
      const res = await io.keycastActivate(pubkey);
      if (res.success || res.notFound) return settle();
      return fail(cur, `Keycast activate failed: ${res.error ?? (res.status ? `status ${res.status}` : 'no error given')}`);
    });
  } catch (error) {
    console.error('[timedSuspensionTick] Keycast retry phase failed:', errorText(error));
  }

  // Phase 3: one alert per tick for rows that keep failing (throttled per row) and for any
  // Phase 0 recovery.
  try {
    const { results: stuck } = await db.prepare(`
      SELECT * FROM timed_suspensions
      WHERE status IN ('active','lifting','keycast_pending') AND attempts >= ?
        AND (last_alerted_at IS NULL OR datetime(last_alerted_at) < datetime(?, ?))
      ORDER BY pubkey
    `).bind(LIFT_ALERT_AFTER_ATTEMPTS, nowIso, `-${ALERT_THROTTLE_HOURS} hours`).all<SuspensionRecord>();
    const lines = [...eventLines.values()];
    const linedRows: SuspensionRecord[] = [];
    for (const row of stuck) {
      if (eventLines.has(row.pubkey)) continue;
      const step = row.status === 'keycast_pending' ? 'keycast' : 'relay';
      lines.push(`• ${row.pubkey}: ${step} step, ${row.attempts} attempts, `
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

  return summary;
}
