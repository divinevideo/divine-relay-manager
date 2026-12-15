// ABOUTME: Real-D1 tests for the timed-suspension scheduler tick: due lifts, ban and age-review
// ABOUTME: holds, moderator races, retries, stale-claim recovery and alerts, over a fake SuspensionIo.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import { formatSuspensionEnd } from '../../shared/suspension';
import {
  applyUnbanChoice, changeSuspensionEnd, endSuspensionRecord, handleChangeSuspensionEnd, replaceSuspensionRecord, runTimedSuspensionTick, TICK_BATCH,
  type AccountNoticeAction, type KeycastStatusRead, type KeycastStatusVersioned, type SuspensionIo, type SuspensionRecord,
} from '../src/timed-suspensions';
import { liveSuspensionIo, tickSuspensionIo } from '../src/timed-suspensions-io';
import { emptyManagementState, managementFake, suspension } from '../src/test-helpers/management-fake';

const PK = 'e5'.repeat(32);
const PK2 = 'f6'.repeat(32);
// The relay's suspended_at for the suspension the timer lifts, and a later one that replaced it.
const SA1 = '2026-11-30T12:00:00.000Z';
const SA2 = '2026-11-30T13:00:00.000Z';
// An earlier suspended_at than the target: a list read still catching up (a delete not yet on
// every replica, or a replica without the latest suspension), never a replacement.
const SA0 = '2026-11-30T11:00:00.000Z';
// SA1's time in another spelling: the same suspension.
const SA1_SPELLED = '2026-11-30T12:00:00Z';

// A same-day literal: a lexical compare of ISO ends_at ('T') against datetime(now) (' ')
// would wrongly read 13:59 as later than 14:00 on the same day (Review Focus 1).
const NOW = new Date('2026-11-20T14:00:00.000Z');
const ONE_MIN_AGO = '2026-11-20T13:59:00.000Z';
const ONE_MIN_AHEAD = '2026-11-20T14:01:00.000Z';
const at = (minutesFromNow: number) => new Date(NOW.getTime() + minutesFromNow * 60_000);
// When the timer sent an earlier conditional lift (lift_sent_at), for rows whose earlier lift is on record.
const SENT_EARLIER = at(-30).toISOString();

let mf: Miniflare;
let DB: D1Database;

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
  });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => { await mf?.dispose(); });
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await DB.prepare('DELETE FROM timed_suspensions').run();
  await DB.prepare('DELETE FROM moderation_decisions').run();
  await DB.prepare('DELETE FROM moderation_targets').run();
});

// The switch on, so every test outside the switch-off block sees today's lift.
const env = () => ({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true' });
// No default parameter: envOff(undefined) must mean a missing value, not 'false'.
const envOff = (...value: [] | [string | undefined]) =>
  ({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: value.length ? value[0] : 'false' });

type Seed = Partial<Pick<SuspensionRecord,
  'status' | 'ends_at' | 'attempts' | 'last_error' | 'last_attempt_at' | 'last_alerted_at' | 'claimed_at' | 'version'
  | 'end_told' | 'lift_suspended_at' | 'lift_sent_at' | 'last_prompted_at' | 'set_at' | 'changed_at'
  | 'restore_notice' | 'restore_notice_attempts' | 'restore_notice_at' | 'restore_notice_alerted_at'
  | 'lift_keycast_version'>>;
// set_at defaults to SA1: the record is for the relay suspension at SA1, so SA2 is one it does not know.
async function seed(pubkey: string, s: Seed = {}) {
  await DB.prepare(`
    INSERT INTO timed_suspensions
      (pubkey, ends_at, status, set_by, set_at, version, attempts, last_error, last_attempt_at, last_alerted_at, claimed_at,
       end_told, lift_suspended_at, lift_sent_at, last_prompted_at, changed_at,
       restore_notice, restore_notice_attempts, restore_notice_at, restore_notice_alerted_at, lift_keycast_version)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    pubkey, s.ends_at === undefined ? ONE_MIN_AGO : s.ends_at, s.status ?? 'active', s.set_at ?? SA1, s.version ?? 1,
    s.attempts ?? 0, s.last_error ?? null, s.last_attempt_at ?? null, s.last_alerted_at ?? null, s.claimed_at ?? null,
    s.end_told ?? 0, s.lift_suspended_at ?? null, s.lift_sent_at ?? null, s.last_prompted_at ?? null,
    s.changed_at ?? null,
    s.restore_notice ?? null, s.restore_notice_attempts ?? 0, s.restore_notice_at ?? null, s.restore_notice_alerted_at ?? null,
    s.lift_keycast_version ?? null,
  ).run();
}
const record = (pubkey = PK) =>
  DB.prepare('SELECT * FROM timed_suspensions WHERE pubkey = ?').bind(pubkey).first<SuspensionRecord>();
const decisions = async (pubkey = PK) => (await DB.prepare(
  'SELECT action, reason, moderator_pubkey FROM moderation_decisions WHERE target_id = ? ORDER BY id',
).bind(pubkey).all<{ action: string; reason: string; moderator_pubkey: string | null }>()).results;
const humanReviewed = async (pubkey = PK) => (await DB.prepare(
  'SELECT COUNT(*) AS n FROM moderation_targets WHERE target_id = ?',
).bind(pubkey).first<{ n: number }>())!.n;

// The relay agrees with the record: suspended at SA1 until the record shows the timer's relay
// lift landed (keycast_pending or lifted). So the re-read before a restore (decision A) sees the
// lift, and a Phase 2 row seeded keycast_pending reads not suspended.
async function relayFollowsRecord(pubkey: string): Promise<Awaited<ReturnType<SuspensionIo['readSuspension']>>> {
  const row = await DB.prepare('SELECT status FROM timed_suspensions WHERE pubkey = ?').bind(pubkey).first<{ status: string }>();
  return row?.status === 'keycast_pending' || row?.status === 'lifted'
    ? { suspended: false }
    : { suspended: true, reason: 'policy', suspendedAt: SA1 };
}

// Keycast too: suspended until the record shows the whole lift done.
async function keycastFollowsRecord(pubkey: string): Promise<KeycastStatusRead> {
  const row = await DB.prepare('SELECT status FROM timed_suspensions WHERE pubkey = ?').bind(pubkey).first<{ status: string }>();
  return row?.status === 'lifted' ? 'active' : 'suspended';
}

type FakeIo = { [K in keyof SuspensionIo]: ReturnType<typeof vi.fn> & SuspensionIo[K] };
function fakeIo(over: Partial<SuspensionIo> = {}): FakeIo {
  const base: SuspensionIo = {
    readBan: async () => false,
    readSuspension: relayFollowsRecord,
    readKeycastStatus: keycastFollowsRecord,
    readKeycastStatusVersioned: async () => ({ status: 'suspended', version: null }),
    hasOpenAgeReviewCase: async () => false,
    relayUnsuspend: async () => ({ success: true }),
    relayUnsuspendIf: async () => ({ outcome: 'lifted' }),
    keycastActivate: async () => ({ success: true }),
    keycastSuspend: async () => ({ success: true }),
    notify: async () => true,
    // Replaced below unless a test sets it.
    notifyOutcome: async () => 'sent',
    alert: async () => true,
  };
  // The versioned read follows readKeycastStatus (version null: a Keycast without status_version),
  // so a test that overrides only readKeycastStatus still steers the tick.
  const merged: SuspensionIo = {
    ...base,
    readKeycastStatusVersioned: async (pk) => ({ status: await merged.readKeycastStatus(pk), version: null }),
    ...over,
  };
  const io = Object.fromEntries(
    Object.entries(merged).map(([k, fn]) => [k, vi.fn(fn as (...a: unknown[]) => unknown)]),
  ) as unknown as FakeIo;
  // The restored message's outcome follows the (mocked) notify unless a test sets it, so io.notify
  // still counts every send and a test that overrides only notify still steers the tick.
  if (!over.notifyOutcome) {
    io.notifyOutcome = vi.fn(async (pk: string, action: AccountNoticeAction, reason: string) =>
      ((await io.notify(pk, action, reason)) ? 'sent' as const : 'unknown' as const)) as FakeIo['notifyOutcome'];
  }
  return io;
}

// Answers in order; the last one repeats. Each entry may be a function, run at that call.
function inTurn<T>(...answers: Array<T | (() => Promise<T>)>): () => Promise<T> {
  let i = 0;
  return async () => {
    const a = answers[Math.min(i++, answers.length - 1)];
    return typeof a === 'function' ? (a as () => Promise<T>)() : a;
  };
}

// D1 with the first statement that `matches` picks out replaced by a failed call.
function failingOnce(matches: (sql: string) => boolean): { db: D1Database; failed: () => boolean } {
  let failed = false;
  const db = new Proxy(DB, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (!failed && matches(sql)) { failed = true; throw new Error('D1 blip'); }
          return target.prepare(sql);
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db, failed: () => failed };
}

// D1 that runs `first` just before the first statement that `matches` picks out.
function runningBefore(matches: (sql: string) => boolean, first: () => Promise<unknown>): D1Database {
  let ran = false;
  return new Proxy(DB, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (ran || !matches(sql)) return statement;
          ran = true;
          return { bind: (...args: unknown[]) => ({ run: async () => { await first(); return statement.bind(...args).run(); } }) };
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

// A send in flight: `started` resolves when it begins, and `answer` settles it.
function heldSend<T>() {
  let begin!: () => void;
  let answer!: (v: T) => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const answered = new Promise<T>(resolve => { answer = resolve; });
  return { started, answer, send: async () => { begin(); return answered; } };
}

// A Keycast with status_version: every status write moves it, and a conditional activate is
// refused unless the account is suspended at the version named.
function keycastAt(version: number, status: KeycastStatusRead = 'suspended') {
  const kc = { status, version };
  const activate: SuspensionIo['keycastActivate'] = async (_pk, _actor, opts) => {
    if (kc.status !== 'suspended' || (typeof opts?.expectedVersion === 'number' && opts.expectedVersion !== kc.version)) {
      return { success: false, status: 409, conflict: true, error: '409: {"error":"status_mismatch: x"}' };
    }
    kc.status = 'active';
    kc.version += 1;
    return { success: true };
  };
  return {
    kc, activate,
    suspendInKeycastOnly: () => { kc.status = 'suspended'; kc.version += 1; },
    reads: {
      readKeycastStatus: async () => kc.status,
      readKeycastStatusVersioned: async () => ({ status: kc.status, version: kc.version }),
    },
  };
}

// A moderator re-suspends the account (B4's write), as it would land mid-tick.
const reSuspend = () => replaceSuspensionRecord(DB, { pubkey: PK, endsAt: '2026-12-01T00:00:00.000Z', moderator: 'ab'.repeat(32) });

// Nothing that would unsuspend, restore or tell the person happened.
function expectNoLift(io: FakeIo) {
  expect(io.relayUnsuspend).not.toHaveBeenCalled();
  expect(io.relayUnsuspendIf).not.toHaveBeenCalled();
  expect(io.notify).not.toHaveBeenCalled();
  expect(io.keycastActivate).not.toHaveBeenCalled();
}

describe('scheduler batch fairness', () => {
  const earlierPubkeys = Array.from({ length: TICK_BATCH }, (_, i) => i.toString(16).padStart(64, '0'));

  it('reaches due rows beyond a full batch of age-review holds', async () => {
    await Promise.all(earlierPubkeys.map(pubkey => seed(pubkey, { ends_at: at(-2).toISOString() })));
    await seed(PK2);
    const io = fakeIo({ hasOpenAgeReviewCase: async pubkey => pubkey !== PK2 });

    expect((await runTimedSuspensionTick(env(), io, NOW)).waiting).toBe(TICK_BATCH);
    await runTimedSuspensionTick(env(), io, at(5));

    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK2, SA1]]);
    expect(await record(PK2)).toMatchObject({ status: 'lifted' });
    expect(await record(earlierPubkeys[0])).toMatchObject({ status: 'active', attempts: 0 });
  });

  it('reaches a Keycast retry beyond a full batch of age-review holds', async () => {
    await Promise.all(earlierPubkeys.map(pubkey => seed(pubkey, { status: 'keycast_pending' })));
    await seed(PK2, { status: 'keycast_pending' });
    const io = fakeIo({ hasOpenAgeReviewCase: async pubkey => pubkey !== PK2 });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(io.keycastActivate).not.toHaveBeenCalled();
    await runTimedSuspensionTick(env(), io, at(5));

    expect(io.keycastActivate.mock.calls).toEqual([[PK2, undefined, { expectedStatus: 'suspended', expectedVersion: null }]]);
    expect(await record(PK2)).toMatchObject({ status: 'lifted' });
  });

  it('reaches a stale claim beyond a full batch of failed recoveries', async () => {
    const oldest = { status: 'lifting', claimed_at: at(-20).toISOString() } as const;
    await Promise.all(earlierPubkeys.map(pubkey => seed(pubkey, oldest)));
    await seed(PK2, { status: 'lifting', claimed_at: at(-16).toISOString() });
    const io = fakeIo({ readSuspension: async pubkey => pubkey === PK2 ? { suspended: false } : 'unknown' });

    expect((await runTimedSuspensionTick(env(), io, NOW)).recovered).toBe(0);
    expect((await runTimedSuspensionTick(env(), io, at(5))).recovered).toBe(1);
    expect(await record(PK2)).toMatchObject({ status: 'lifted' });
  });
});

describe('due lifts', () => {
  it('lifts a record that ended one minute ago today', async () => {
    await seed(PK);
    const io = fakeIo();

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(1);
    expect(io.relayUnsuspendIf).toHaveBeenCalledWith(PK, SA1);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.notify.mock.calls[0][0]).toBe(PK);
    expect(io.notify.mock.calls[0][1]).toBe('ACCOUNT_RESTORED');
    // The restored message carries no end time.
    expect(io.notify.mock.calls[0][3]).toBeUndefined();
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect((await record())!.status).toBe('lifted');
    expect(await decisions()).toEqual([
      { action: 'auto_unsuspend_user', reason: 'Timed suspension ended', moderator_pubkey: null },
    ]);
    // The timer is not a human decision.
    expect(await humanReviewed()).toBe(0);
    expect(summary).toMatchObject({ lifted: 1, failed: 0 });
  });

  it('leaves a record ending one minute from now alone', async () => {
    await seed(PK, { ends_at: ONE_MIN_AHEAD });
    const io = fakeIo();

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.readBan).not.toHaveBeenCalled();
    expectNoLift(io);
    expect((await record())).toMatchObject({ status: 'active', attempts: 0, version: 1 });
  });

  it('leaves an open-ended suspension alone', async () => {
    await seed(PK, { ends_at: null });
    const io = fakeIo();

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.readBan).not.toHaveBeenCalled();
    expect((await record())).toMatchObject({ status: 'active', version: 1 });
  });

  it('treats Keycast "no account" as a finished restore', async () => {
    await seed(PK);
    const io = fakeIo({ keycastActivate: async () => ({ success: false, notFound: true }) });

    await runTimedSuspensionTick(env(), io, NOW);

    expect((await record())!.status).toBe('lifted');
    expect(io.notify).toHaveBeenCalledTimes(1);
  });
});

describe('ban checks', () => {
  it('a ban on the relay cancels the timer with no lift, message or Keycast change', async () => {
    await seed(PK);
    const io = fakeIo({ readBan: async () => true });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect((await record())).toMatchObject({ status: 'cancelled_ban', attempts: 0 });
    expect(await decisions()).toEqual([
      { action: 'cancel_suspension_timer', reason: 'Account is banned', moderator_pubkey: null },
    ]);
    expect(await humanReviewed()).toBe(0);
    expect(summary.cancelledByBan).toBe(1);
  });

  // An unban whose Keycast write failed leaves Keycast banned with no relay ban. Cancelling on
  // that would drop the end date the person was told, with nobody asked to look.
  it.each([['on', env], ['off', envOff]] as const)(
    'a ban only in Keycast lifts nothing, keeps the timer and alerts (lifting %s)', async (_label, e) => {
      await seed(PK);
      const io = fakeIo({ readKeycastStatus: async () => 'banned' });

      for (const m of [0, 5, 10, 15]) await runTimedSuspensionTick(e(), io, at(m));

      expectNoLift(io);
      expect(await record()).toMatchObject({ status: 'active', attempts: 4, lift_suspended_at: null });
      expect(await decisions()).toEqual([]);
      expect(io.alert).toHaveBeenCalledTimes(1);
      expect(io.alert.mock.calls[0][0]).toMatch(/banned in Keycast but not on the relay.*ban it again.*unsuspend by hand/);
    });

  // The age-review denial's relay ban may be what failed, so the alert makes the case decide.
  it('a ban only in Keycast over an age-review suspension says to go by the case', async () => {
    await seed(PK, { attempts: 2 });
    const io = fakeIo({
      readKeycastStatus: async () => 'banned',
      readSuspension: async () => ({ suspended: true, reason: 'age_review', suspendedAt: SA1 }),
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    const alert = io.alert.mock.calls[0][0] as string;
    expect(alert).toMatch(/banned in Keycast but not on the relay.*age-review suspension.*if the case was denied, ban it again; if it was cleared, unsuspend by hand/);
    expect(alert).not.toContain('otherwise unsuspend by hand');
  });

  // Nothing left to lift, so nothing to keep alerting about; and the timer's own earlier lift is not
  // finished with a restored message while Keycast says banned.
  it.each([[null], [SA1]])('a ban only in Keycast closes the timer when the relay no longer suspends (earlier lift of %s)', async (target) => {
    await seed(PK, { lift_suspended_at: target, lift_sent_at: target && SENT_EARLIER });
    const io = fakeIo({ readKeycastStatus: async () => 'banned', readSuspension: async () => ({ suspended: false }) });

    await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect((await record())!.status).toBe('already_lifted');
  });

  it('a ban only in Keycast waits for an open age-review case, with no attempt counted', async () => {
    await seed(PK);
    const io = fakeIo({ readKeycastStatus: async () => 'banned', hasOpenAgeReviewCase: async () => true });

    await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'active', attempts: 0 });
  });

  it('a relay ban that shows up after a Keycast-only read cancels the timer', async () => {
    await seed(PK);
    const io = fakeIo({ readBan: inTurn<boolean>(false, true), readKeycastStatus: async () => 'banned' });

    await runTimedSuspensionTick(env(), io, NOW);
    await runTimedSuspensionTick(env(), io, at(5));

    expectNoLift(io);
    expect((await record())!.status).toBe('cancelled_ban');
  });

  it('a Keycast ban with an unreadable relay ban list counts an attempt and lifts nothing', async () => {
    await seed(PK);
    const io = fakeIo({
      readBan: async () => { throw new Error('relay socket'); },
      readKeycastStatus: async () => 'banned',
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'active', attempts: 1 });
  });

  it('a known ban wins over an unreadable Keycast status', async () => {
    await seed(PK);
    const io = fakeIo({ readBan: async () => true, readKeycastStatus: async () => 'unknown' });

    await runTimedSuspensionTick(env(), io, NOW);

    expect((await record())!.status).toBe('cancelled_ban');
  });

  it.each([
    ['ban list', { readBan: async () => 'unknown' as const }],
    ['Keycast status', { readKeycastStatus: async () => 'unknown' as const }],
    ['suspended list', { readSuspension: async () => 'unknown' as const }],
    ['age-review check', { hasOpenAgeReviewCase: async () => { throw new Error('db down'); } }],
    ['age-review answer (not a boolean)', { hasOpenAgeReviewCase: async () => undefined as unknown as boolean }],
    ['Keycast status (unexpected value)', { readKeycastStatus: async () => 'deleted' as never }],
    ['ban list (read throws)', { readBan: async () => { throw new Error('relay socket'); } }],
    ['Keycast status (read throws)', { readKeycastStatus: async () => { throw new Error('keycast socket'); } }],
  ])('an unreadable %s counts an attempt and lifts nothing', async (_label, over) => {
    await seed(PK);
    const io = fakeIo(over as Partial<SuspensionIo>);

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', attempts: 1, last_attempt_at: NOW.toISOString() });
    expect(row.last_error).toBeTruthy();
    expect(await decisions()).toEqual([]);
    expect(summary.failed).toBe(1);
  });
});

describe('holds and already-lifted', () => {
  it('waits while an age-review case is open, with no attempt counted', async () => {
    await seed(PK);
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(io.readSuspension).not.toHaveBeenCalled();
    expect((await record())).toMatchObject({ status: 'active', attempts: 0, last_error: null, last_attempt_at: NOW.toISOString() });
    expect(io.alert).not.toHaveBeenCalled();
    expect(summary.waiting).toBe(1);
  });

  it('marks a record already lifted when the relay no longer suspends the account, with no message or Keycast change', async () => {
    await seed(PK);
    const io = fakeIo({ readSuspension: async () => ({ suspended: false }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect((await record())!.status).toBe('already_lifted');
    expect(await decisions()).toEqual([
      { action: 'cancel_suspension_timer', reason: 'Account was no longer suspended', moderator_pubkey: null },
    ]);
    expect(summary.alreadyLifted).toBe(1);
  });

  it('never lifts a suspended row whose reason is age_review', async () => {
    await seed(PK);
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'age_review', suspendedAt: SA1 }) });

    await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect((await record())).toMatchObject({ status: 'active', attempts: 1, last_error: 'age_review row' });
  });
});

describe('moderator races', () => {
  it('skips the row when its version moved between read and claim', async () => {
    await seed(PK);
    const io = fakeIo({
      hasOpenAgeReviewCase: async () => {
        await DB.prepare('UPDATE timed_suspensions SET version = version + 1 WHERE pubkey = ?').bind(PK).run();
        return false;
      },
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect((await record())).toMatchObject({ status: 'active', attempts: 0, claimed_at: null, version: 2 });
  });

  it('sends no message when a manual unsuspend lands between the relay lift and the post-lift CAS', async () => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: async () => {
        // The moderator's Unsuspend ends the record (and sends its own message) first.
        await endSuspensionRecord(DB, PK, 'cancelled_unsuspend');
        return { outcome: 'lifted' as const };
      },
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(1);
    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect((await record())!.status).toBe('cancelled_unsuspend');
    expect(await decisions()).toEqual([]);
  });

  it('an unban that sees the lift land during the relay call leaves it to the tick: one message, one row', async () => {
    await seed(PK);
    // The unban reads the relay after the tick's unsuspend landed, so it finds the account
    // unsuspended and sends no message of its own.
    const unbanIo = fakeIo({ readSuspension: async () => ({ suspended: false }) });
    const io = fakeIo({
      relayUnsuspendIf: async () => {
        await applyUnbanChoice(DB, unbanIo, PK, undefined, { now: NOW, autoLift: true });
        return { outcome: 'lifted' as const };
      },
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(unbanIo.notify).not.toHaveBeenCalled();
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.notify.mock.calls[0].slice(0, 2)).toEqual([PK, 'ACCOUNT_RESTORED']);
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect((await record())!.status).toBe('lifted');
    expect(await decisions()).toEqual([
      { action: 'auto_unsuspend_user', reason: 'Timed suspension ended', moderator_pubkey: null },
    ]);
    expect(summary.lifted).toBe(1);
  });

  // An unban whose record moved during its relay unban sets Keycast suspended. A tick that read
  // the row before that must not go on to lift it: its Keycast activate could land before the
  // unban's suspend, leaving the account lifted on the relay and suspended in Keycast with
  // nothing to repair it. The unban bumps the version, so that tick loses its claim.
  it('a tick that read the row before an unban\'s Keycast suspend loses its claim', async () => {
    // The dialog showed version 1. A change moved the row to 2 during the relay unban, and
    // this tick selected it at 2.
    await seed(PK, { version: 2 });
    const unbanIo = fakeIo();
    let unbanState: string | undefined;
    const io = fakeIo({
      hasOpenAgeReviewCase: async () => {
        const res = await applyUnbanChoice(DB, unbanIo, PK, 'resume', { now: NOW, shownVersion: 1, autoLift: true });
        await Promise.all(res.waitUntil);
        unbanState = res.state;
        return false;
      },
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(unbanState).toBe('changed');
    expect(unbanIo.keycastSuspend).toHaveBeenCalledTimes(1);
    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'active', claimed_at: null });
  });

  it('the same unban landing after the post-lift CAS (keycast_pending) still gets the one message', async () => {
    await seed(PK);
    const unbanIo = fakeIo({ readSuspension: async () => ({ suspended: false }) });
    const io = fakeIo({
      // The first call is the pre-lift hold check; the second is clearToRestore's re-check,
      // after the record went keycast_pending and before its record re-read.
      hasOpenAgeReviewCase: inTurn<boolean>(false, async () => {
        await applyUnbanChoice(DB, unbanIo, PK, undefined, { now: NOW, autoLift: true });
        return false;
      }),
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.hasOpenAgeReviewCase).toHaveBeenCalledTimes(2);
    expect(unbanIo.notify).not.toHaveBeenCalled();
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.notify.mock.calls[0].slice(0, 2)).toEqual([PK, 'ACCOUNT_RESTORED']);
    expect((await record())!.status).toBe('lifted');
    expect(await decisions()).toEqual([
      { action: 'auto_unsuspend_user', reason: 'Timed suspension ended', moderator_pubkey: null },
    ]);
  });
});

// The lift names the relay suspension it read (decision B), so a suspension that replaced it
// is never lifted at the old one's end.
describe('conditional lift (Phase 1)', () => {
  type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
  const at1: Read = { suspended: true, reason: 'policy', suspendedAt: SA1 };
  const at2: Read = { suspended: true, reason: 'policy', suspendedAt: SA2 };
  const REPLACED = {
    action: 'cancel_suspension_timer', reason: 'Suspension was replaced by a newer one; the timer did not lift the newer one',
    moderator_pubkey: null,
  };

  it('claims with the suspended_at it read and lifts only that value', async () => {
    await seed(PK);
    let claimed: SuspensionRecord | null = null;
    const io = fakeIo({
      relayUnsuspendIf: async () => {
        claimed = await record();
        return { outcome: 'lifted' as const };
      },
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
    // The target is written by the claim, before the relay call.
    expect(claimed).toMatchObject({ status: 'lifting', lift_suspended_at: SA1, lift_sent_at: NOW.toISOString() });
    expect(await record()).toMatchObject({ status: 'lifted', lift_suspended_at: SA1 });
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ lifted: 1, failed: 0 });
  });

  it('changed: closes already_lifted with the replaced reason, no message, no Keycast, no retry', async () => {
    await seed(PK);
    const io = fakeIo({ relayUnsuspendIf: async () => ({ outcome: 'changed' as const }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);
    // Past the stale-claim window, so a row left lifting or active would be picked up again.
    await runTimedSuspensionTick(env(), io, at(16));

    expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(1);
    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'already_lifted', claimed_at: null, attempts: 0, lift_suspended_at: SA1 });
    expect(await decisions()).toEqual([REPLACED]);
    expect(summary).toMatchObject({ alreadyLifted: 1, lifted: 0, failed: 0 });
    expect(io.alert).not.toHaveBeenCalled();
  });

  it('not_suspended: closes already_lifted, no message or Keycast', async () => {
    await seed(PK);
    const io = fakeIo({ relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'already_lifted', claimed_at: null });
    expect(await decisions()).toEqual([
      { action: 'cancel_suspension_timer', reason: 'Account was no longer suspended', moderator_pubkey: null },
    ]);
    expect(summary).toMatchObject({ alreadyLifted: 1, lifted: 0, failed: 0 });
  });

  it('failed with a read-back at the same suspended_at reverts to active, counts the attempt, keeps the target', async () => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: async () => ({ outcome: 'failed' as const, error: 'timeout after 15000ms' }),
      readSuspension: inTurn<Read>(at1, at1),
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.readSuspension).toHaveBeenCalledTimes(2);
    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', attempts: 1, claimed_at: null, lift_suspended_at: SA1 });
    expect(row.last_error).toContain('read-back still suspended');
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ failed: 1, alreadyLifted: 0 });
  });

  it('failed with a read-back at a newer suspended_at closes as changed', async () => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: async () => ({ outcome: 'failed' as const, error: 'timeout after 15000ms' }),
      readSuspension: inTurn<Read>(at1, at2),
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'already_lifted', claimed_at: null, attempts: 0 });
    expect(await decisions()).toEqual([REPLACED]);
    expect(summary).toMatchObject({ alreadyLifted: 1, failed: 0 });
  });

  // An earlier suspended_at, or one that is not a time, is no replacement either: handled like a
  // read-back still at the target, a retry conditional on SA1.
  it.each([
    ['an earlier suspended_at', SA0, `read-back: relay listed suspended_at ${SA0}, earlier than the lift target ${SA1}`],
    ['a suspended_at that is not a time', 'yesterday', `read-back: relay listed a suspended_at that is not a valid time (yesterday); lift target ${SA1}`],
  ])('failed with a read-back that lists %s reverts to active, counts the attempt, keeps the target', async (_label, listed, why) => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: async () => ({ outcome: 'failed' as const, error: 'timeout after 15000ms' }),
      readSuspension: inTurn<Read>(at1, { suspended: true, reason: 'policy', suspendedAt: listed }),
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', attempts: 1, claimed_at: null, lift_suspended_at: SA1 });
    expect(row.last_error).toContain(why);
    expect(row.last_error).toContain('compare both with listsuspendedpubkeys');
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ failed: 1, alreadyLifted: 0 });
  });

  // Nothing to compare, so not proof of a replacement: a retry (still conditional on SA1) and,
  // past LIFT_ALERT_AFTER_ATTEMPTS, an alert, rather than closing the timer for good.
  it('failed with a read-back that lists no suspended_at reverts to active and keeps the target', async () => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: async () => ({ outcome: 'failed' as const, error: 'timeout after 15000ms' }),
      readSuspension: inTurn<Read>(at1, { suspended: true, reason: 'policy', suspendedAt: null }),
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(await record()).toMatchObject({ status: 'active', attempts: 1, claimed_at: null, lift_suspended_at: SA1 });
    expect((await record())!.last_error).toContain('no suspended_at listed');
    expect(await decisions()).toEqual([]);
  });

  it('failed with a read-back showing not suspended continues the lift, after the relay\'s repair call', async () => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: inTurn<Awaited<ReturnType<SuspensionIo['relayUnsuspendIf']>>>(
        { outcome: 'failed', error: 'timeout after 15000ms' }, { outcome: 'not_suspended' }),
      readSuspension: inTurn<Read>(at1, { suspended: false }),
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1], [PK, SA1]]);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect(await record()).toMatchObject({ status: 'lifted', lift_suspended_at: SA1 });
    expect(summary).toMatchObject({ lifted: 1, failed: 0 });
  });

  it('failed with an unreadable read-back stays lifting', async () => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: async () => ({ outcome: 'failed' as const, error: 'timeout after 15000ms' }),
      readSuspension: inTurn<Read>(at1, 'unknown'),
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
    expect(io.relayUnsuspend).not.toHaveBeenCalled();
    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'lifting', attempts: 1, claimed_at: NOW.toISOString(), lift_suspended_at: SA1 });
    expect(row.last_error).toContain('read-back unreadable');
  });

  it('Unknown method from an old relay counts failed attempts and lifts nothing; the third attempt alerts', async () => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: async () => ({ outcome: 'failed' as const, error: 'Unknown method: unsuspendpubkeyif' }),
    });

    await runTimedSuspensionTick(env(), io, NOW);
    await runTimedSuspensionTick(env(), io, at(5));
    expect(io.alert).not.toHaveBeenCalled();
    await runTimedSuspensionTick(env(), io, at(10));

    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1], [PK, SA1], [PK, SA1]]);
    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'active', attempts: 3, lift_suspended_at: SA1 });
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect((io.alert.mock.calls[0][0] as string).split('\n')[1])
      .toMatch(new RegExp(`^• ${PK}: relay step, 3 attempts, last error: relay unsuspend failed: Unknown method: unsuspendpubkeyif`));
  });

  // Review Focus 2: with no suspended_at there is nothing to make the lift conditional on.
  it('a suspended entry with no suspended_at is a failed attempt with no claim', async () => {
    await seed(PK);
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: null }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    // version 1 -> 2: only the failed-attempt write, no claim.
    expect(await record()).toMatchObject({
      status: 'active', attempts: 1, claimed_at: null, lift_suspended_at: null, version: 2,
      last_error: 'relay listed no suspended_at, so the lift cannot be conditional',
    });
    expect(summary).toMatchObject({ failed: 1, lifted: 0 });
  });

  it('a retry targets the stored value: a fresh read at a newer suspended_at closes as changed without a lift call', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => at2 });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    // version 1 -> 2: the close only, no claim.
    expect(await record()).toMatchObject({ status: 'already_lifted', claimed_at: null, lift_suspended_at: SA1, version: 2 });
    expect(await decisions()).toEqual([REPLACED]);
    expect(summary).toMatchObject({ alreadyLifted: 1, failed: 0 });
  });

  // Only a later suspended_at is a replacement. An earlier one is a list read still catching up,
  // so it is a counted failure that keeps the target, with no claim and no lift call.
  it('a retry whose fresh read lists an earlier suspended_at counts a failure and keeps the target', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: SA0 }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', attempts: 2, claimed_at: null, lift_suspended_at: SA1, version: 2 });
    expect(row.last_error).toContain(`suspended_at ${SA0}, earlier than the lift target ${SA1}`);
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ failed: 1, alreadyLifted: 0 });
  });

  it('a fresh read that keeps listing an earlier suspended_at alerts on the third attempt', async () => {
    await seed(PK, { lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: SA0 }) });

    await runTimedSuspensionTick(env(), io, NOW);
    await runTimedSuspensionTick(env(), io, at(5));
    expect(io.alert).not.toHaveBeenCalled();
    await runTimedSuspensionTick(env(), io, at(10));

    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'active', attempts: 3, lift_suspended_at: SA1 });
    expect(await decisions()).toEqual([]);
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect((io.alert.mock.calls[0][0] as string).split('\n')[1]).toMatch(new RegExp(`^• ${PK}: relay step, 3 attempts, `));
  });

  it('a retry whose fresh read lists a suspended_at that is not a time counts a failure and keeps the target', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: 'yesterday' }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', attempts: 2, claimed_at: null, lift_suspended_at: SA1, version: 2 });
    expect(row.last_error).toContain('not a valid time (yesterday)');
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ failed: 1, alreadyLifted: 0 });
  });

  // Compared as times, so another spelling of the target's time is the same suspension. The lift
  // still passes the stored target as it was listed.
  it('a retry whose fresh read spells the target\'s time differently lifts the stored target', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1 });
    const io = fakeIo({
      readSuspension: inTurn<Read>(
        { suspended: true, reason: 'policy', suspendedAt: SA1_SPELLED },
        { suspended: false },
      ),
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
    expect(await record()).toMatchObject({ status: 'lifted', lift_suspended_at: SA1 });
    expect(summary).toMatchObject({ lifted: 1, alreadyLifted: 0, failed: 0 });
  });

  // Only a conditional lift the timer actually sent is evidence of an earlier lift. Change end date
  // keeps the target but forgets the sent lift; a list-only failure after it is counted but is no
  // lift, so an account then found unsuspended (lifted some other way) closes without a repair
  // call or a restored message, and a person is asked to check.
  it('after Change end date, an earlier read then not suspended closes without a repair or a restored message', async () => {
    await seed(PK, { attempts: 2, lift_suspended_at: SA1, lift_sent_at: at(-30).toISOString() });
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: ONE_MIN_AGO, moderator: 'ab'.repeat(32) }))
      .toMatchObject({ kind: 'changed', created: false });
    expect(await record()).toMatchObject({ attempts: 0, lift_suspended_at: SA1, lift_sent_at: null });
    const io = fakeIo({ readSuspension: inTurn<Read>({ suspended: true, reason: 'policy', suspendedAt: SA0 }, { suspended: false }) });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'active', attempts: 1, lift_suspended_at: SA1, lift_sent_at: null });
    const second = await runTimedSuspensionTick(env(), io, at(5));

    expectNoLift(io);
    expect((await record())!.status).toBe('already_lifted');
    expect(await decisions()).toEqual([
      { action: 'cancel_suspension_timer', reason: 'Account was no longer suspended', moderator_pubkey: null },
    ]);
    expect(second).toMatchObject({ alreadyLifted: 1, lifted: 0 });
    const alerts = io.alert.mock.calls.map(c => c[0] as string).join('\n');
    expect(alerts).toContain('the relay no longer lists the suspension the timer had tried to lift');
    // A valid target: the repair-skipped note belongs only to a target that is not a valid time.
    expect(alerts).not.toContain('restore repair');
  });

  // With a lift the timer did send, an earlier read in between does not lose it: the account then
  // found unsuspended is the timer's own late lift, finished with the repair call and the message.
  it('a sent lift, an earlier read, then not suspended: repairs and finishes the lift', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: at(-30).toISOString() });
    const io = fakeIo({
      readSuspension: inTurn<Read>({ suspended: true, reason: 'policy', suspendedAt: SA0 }, { suspended: false }),
      relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }),
    });

    await runTimedSuspensionTick(env(), io, NOW);
    await runTimedSuspensionTick(env(), io, at(5));

    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.notify.mock.calls[0].slice(0, 2)).toEqual([PK, 'ACCOUNT_RESTORED']);
    expect(await record()).toMatchObject({ status: 'lifted' });
  });

  // A stored target that is not a valid time can name no suspension, so no lift can be
  // conditional on it, even when the list shows the very same text. A failed attempt that says
  // what to do, with no claim and no lift call.
  it.each([
    ['a valid suspended_at', SA1],
    ['the same invalid text', '2026-11-31T12:00:00.000Z'],
  ])('a stored target that is not a valid time fails closed against %s', async (_label, listed) => {
    await seed(PK, { attempts: 1, lift_suspended_at: '2026-11-31T12:00:00.000Z' });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: listed }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', attempts: 2, claimed_at: null, lift_suspended_at: '2026-11-31T12:00:00.000Z' });
    expect(row.last_error).toContain('stored lift target 2026-11-31T12:00:00.000Z is not a valid time');
    expect(row.last_error).toContain('set the end date again to clear it, or unsuspend by hand');
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ failed: 1, alreadyLifted: 0 });
  });

  it('a stored target that is not a valid time fails closed when the read lists no suspended_at', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: 'garbage' });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: null }) });

    await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect((await record())!.last_error).toContain('stored lift target garbage is not a valid time');
  });

  // A first read with a malformed suspended_at is never stored as the target, so a later valid
  // read is lifted normally.
  it.each([['not a time', 'garbage'], ['a day past the end of the month', '2026-11-31T12:00:00.000Z']])(
    'a first read whose suspended_at is %s fails with no claim and stores no target; a later valid read lifts', async (_label, listed) => {
      await seed(PK);
      const io = fakeIo({
        readSuspension: inTurn<Read>(
          { suspended: true, reason: 'policy', suspendedAt: listed },
          { suspended: true, reason: 'policy', suspendedAt: SA1 },
          { suspended: false },
        ),
      });

      await runTimedSuspensionTick(env(), io, NOW);

      expectNoLift(io);
      const row = (await record())!;
      expect(row).toMatchObject({ status: 'active', attempts: 1, claimed_at: null, lift_suspended_at: null, lift_sent_at: null, version: 2 });
      // The action comes before the relay's value, so a long value cannot push it past the alert cut.
      expect(row.last_error).toBe('relay listed a suspended_at that is not a valid time, so the lift cannot be conditional. '
        + `If this persists, check it with listsuspendedpubkeys or unsuspend by hand. Listed: ${listed}`);

      const second = await runTimedSuspensionTick(env(), io, at(5));
      expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
      expect(await record()).toMatchObject({ status: 'lifted', lift_suspended_at: SA1 });
      expect(second).toMatchObject({ lifted: 1 });
    });

  // A stored target and a fresh read with no suspended_at: nothing says the suspension was
  // replaced, so it is a counted failure that keeps the target, never a close as replaced.
  it('a retry whose fresh read has no suspended_at keeps the stored target and counts a failure', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: null }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(await record()).toMatchObject({
      status: 'active', attempts: 2, claimed_at: null, lift_suspended_at: SA1, version: 2,
      last_error: 'relay listed no suspended_at, so the lift cannot be conditional. If this persists, check it with listsuspendedpubkeys or unsuspend by hand',
    });
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ failed: 1, alreadyLifted: 0 });
  });

  // A lift reported failed whose read-back still showed the target may land later. The next tick
  // then finds the account not suspended; with the timer's own attempt on record, that is the
  // timer's lift, so it is finished (restored message, Keycast) rather than closed quietly with
  // Keycast still suspended and nobody told.
  it('a failed lift that landed after its read-back is finished on the next tick', async () => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: inTurn<Awaited<ReturnType<SuspensionIo['relayUnsuspendIf']>>>(
        { outcome: 'failed', error: 'timeout after 15000ms' }, { outcome: 'not_suspended' }),
      readSuspension: inTurn<Read>(at1, at1, { suspended: false }),
    });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'active', attempts: 1, lift_suspended_at: SA1 });
    expect(io.notify).not.toHaveBeenCalled();

    const second = await runTimedSuspensionTick(env(), io, at(5));

    // The lift, then the repair call on the next tick (the relay's repair-on-retry contract).
    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1], [PK, SA1]]);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.notify.mock.calls[0].slice(0, 2)).toEqual([PK, 'ACCOUNT_RESTORED']);
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect(await record()).toMatchObject({ status: 'lifted', attempts: 0, last_error: null, claimed_at: null });
    expect(await decisions()).toEqual([
      { action: 'auto_unsuspend_user', reason: 'Timed suspension ended', moderator_pubkey: null },
    ]);
    expect(second).toMatchObject({ lifted: 1, alreadyLifted: 0, failed: 0 });
  });

  // Both halves are needed: attempts alone can be other failures (an unreadable ban list), and a
  // target alone survives a same-period end change that reset the attempts. A target alone still
  // alerts a person once: an earlier lift of it may have landed late, leaving Keycast suspended.
  it.each([
    ['no earlier attempt and no target', { attempts: 0 }, false],
    ['earlier failures but no target', { attempts: 2 }, false],
    ['a target but no earlier attempt', { attempts: 0, lift_suspended_at: SA1 }, true],
    // Failed attempts that never sent a lift (list reads, say) are no evidence of one.
    ['a target and earlier failures but no lift sent', { attempts: 2, lift_suspended_at: SA1 }, true],
  ])('not suspended with %s closes without a restore', async (_label, s, alerts) => {
    await seed(PK, s);
    const io = fakeIo({ readSuspension: async () => ({ suspended: false }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect((await record())!.status).toBe('already_lifted');
    expect(await decisions()).toEqual([
      { action: 'cancel_suspension_timer', reason: 'Account was no longer suspended', moderator_pubkey: null },
    ]);
    expect(summary).toMatchObject({ alreadyLifted: 1, lifted: 0 });
    if (alerts) {
      expect(io.alert).toHaveBeenCalledTimes(1);
      expect(io.alert.mock.calls[0][0]).toContain('the relay no longer lists the suspension the timer had tried to lift');
      expect(io.alert.mock.calls[0][0]).toContain(
        'Confirm the account has no ban, suspension, or open age-review case before sending it by hand.');
    } else {
      expect(io.alert).not.toHaveBeenCalled();
    }
  });

  // A moderator's manual Unsuspend landing between the timer's read and its close: the
  // moderator's change stands, and the timer, having closed nothing, alerts about nothing.
  it('not suspended with a target, but a moderator ended the record first: no close and no alert', async () => {
    await seed(PK, { lift_suspended_at: SA1 });
    const io = fakeIo({
      readSuspension: async () => {
        await endSuspensionRecord(DB, PK, 'cancelled_unsuspend');
        return { suspended: false };
      },
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect((await record())!.status).toBe('cancelled_unsuspend');
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ alreadyLifted: 0 });
    expect(io.alert).not.toHaveBeenCalled();
  });

  it('an age-review case holds a late-landed lift too: nothing is finished', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1 });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true, readSuspension: async () => ({ suspended: false }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(io.readSuspension).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'active', attempts: 1 });
    expect(summary.waiting).toBe(1);
  });
});

// With no target stored, the tick would otherwise aim at whatever suspension the relay lists,
// including one the record knows nothing about (a re-suspend whose record write is missing).
describe('a relay suspension newer than the record', () => {
  const listed = (suspendedAt: string) => fakeIo({
    readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt }),
  });
  const after = (iso: string, ms: number) => new Date(new Date(iso).getTime() + ms).toISOString();

  it.each([['on', env], ['off', envOff]] as const)(
    'is not lifted or prompted for, and alerts once (lifting %s)', async (_label, e) => {
      await seed(PK);
      const io = listed(SA2);

      for (const m of [0, 5, 10, 15, 20]) await runTimedSuspensionTick(e(), io, at(m));

      expectNoLift(io);
      expect(await record()).toMatchObject({ status: 'active', attempts: 5, lift_suspended_at: null, last_prompted_at: null });
      expect(await decisions()).toEqual([]);
      expect(io.alert).toHaveBeenCalledTimes(1);
      expect(io.alert.mock.calls[0][0]).toMatch(/newer than its record.*set the end date again.*unsuspend by hand/);
    });

  it('a minute of clock difference is allowed, and no more', async () => {
    await seed(PK);
    const io = listed(after(SA1, 60_001));
    await runTimedSuspensionTick(env(), io, NOW);
    expectNoLift(io);

    const within = listed(after(SA1, 60_000));
    await runTimedSuspensionTick(env(), within, at(5));
    expect(within.relayUnsuspendIf).toHaveBeenCalledWith(PK, after(SA1, 60_000));
  });

  it('an end date set after the suspension landed adopts it', async () => {
    await seed(PK, { changed_at: SA2 });
    const io = listed(SA2);
    await runTimedSuspensionTick(env(), io, NOW);
    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA2]]);
  });

  it('setting the end date again makes a refused timer lift', async () => {
    await seed(PK);
    const io = listed(SA2);
    await runTimedSuspensionTick(env(), io, NOW);
    expectNoLift(io);

    await changeSuspensionEnd(DB, { pubkey: PK, endsAt: ONE_MIN_AHEAD, moderator: null, relaySuspendedAt: SA2 });
    await runTimedSuspensionTick(env(), io, at(5));
    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA2]]);
  });

  it('a record whose own times cannot be read lifts nothing', async () => {
    await seed(PK, { set_at: 'garbage' });
    const io = listed(SA1);
    await runTimedSuspensionTick(env(), io, NOW);
    expectNoLift(io);
    expect((await record())!.attempts).toBe(1);
  });
});

// The route reads the relay, the timer acts, then the route writes: the write must not treat what
// the timer did in between as the state the moderator saw.
describe('Change end date racing the record', () => {
  const change = (io: FakeIo, db: D1Database = DB) => handleChangeSuspensionEnd(new Request('https://api.example/', {
    method: 'POST', body: JSON.stringify({ pubkey: PK, duration: { value: 3, unit: 'days' } }),
  }), { ...env(), DB: db } as never, {}, undefined, undefined, io);
  const suspendedThen = (during: () => Promise<unknown>) => fakeIo({
    readSuspension: async () => {
      await during();
      return { suspended: true, reason: 'policy', suspendedAt: SA1 };
    },
  });

  it('a lift that finishes after the relay read is a conflict: no new end, no message', async () => {
    await seed(PK);
    const io = suspendedThen(() => runTimedSuspensionTick(env(), fakeIo(), NOW));

    const res = await change(io);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'conflict' });
    expect(await record()).toMatchObject({ status: 'lifted', ends_at: ONE_MIN_AGO });
    expect(io.notify).not.toHaveBeenCalled();
    expect((await decisions()).map(d => d.action)).toEqual(['auto_unsuspend_user']);
  });

  it('a record that first appears after the relay read is a conflict, and its end stands', async () => {
    const io = suspendedThen(reSuspend);

    const res = await change(io);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'conflict' });
    expect(await record()).toMatchObject({ status: 'active', ends_at: '2026-12-01T00:00:00.000Z' });
    expect(io.notify).not.toHaveBeenCalled();
  });

  it('a lift still running at the write says the suspension is ending', async () => {
    await seed(PK);
    const io = suspendedThen(() => DB.prepare(
      `UPDATE timed_suspensions SET status = 'lifting', version = version + 1`).run());
    const res = await change(io);
    expect(await res.json()).toMatchObject({ code: 'suspension_ending' });
  });

  it('a finished record that nothing moved still starts a new period', async () => {
    await seed(PK, { status: 'lifted' });
    const io = suspendedThen(async () => {});
    expect((await change(io)).status).toBe(200);
    expect(await record()).toMatchObject({ status: 'active' });
  });

  // The timer lifted the suspension at SA1, so a list that still shows it (or an earlier one) is behind.
  it.each([[SA1], [SA0], [SA1_SPELLED]])('a lifted record whose suspension is still listed (%s) is refused as ending', async (suspendedAt) => {
    await seed(PK, { status: 'lifted', lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt }) });

    const res = await change(io);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'suspension_ending' });
    expect(await record()).toMatchObject({ status: 'lifted', ends_at: ONE_MIN_AGO });
    expect(io.notify).not.toHaveBeenCalled();
  });

  it.each([
    ['a newer suspension over a lifted record', 'lifted', SA2],
    ['no listed time over a lifted record', 'lifted', null],
    ['the same suspension over a record not lifted by the timer', 'cancelled_unsuspend', SA1],
    ['the same suspension over an active record with a lift target', 'active', SA1],
  ] as const)('%s still takes a new end', async (_label, status, suspendedAt) => {
    await seed(PK, { status, lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt }) });
    expect((await change(io)).status).toBe(200);
    expect(await record()).toMatchObject({ status: 'active' });
  });

  it('an unreadable record is refused before anything is written', async () => {
    const broken = { prepare: (sql: string) => {
      if (sql.startsWith('SELECT * FROM timed_suspensions')) throw new Error('D1 unavailable');
      return DB.prepare(sql);
    } } as unknown as D1Database;
    const io = fakeIo();
    const res = await change(io, broken);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'db_unavailable' });
    expect(io.notify).not.toHaveBeenCalled();
  });
});

// The relay's repair-on-retry contract (funnelcake PR #1662): when its delete landed but its
// restore row or confirmation failed, it answers an error and expects unsuspendpubkeyif again.
// The retry finds no row, answers "not suspended", and rewrites the restore row (and schedules
// the CDN purge). So wherever Relay Manager concludes from a list read that the timer's own lift
// landed, it calls unsuspendpubkeyif once more with the stored target before going on.
describe('repair on retry after a landed lift', () => {
  type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
  type Lift = Awaited<ReturnType<SuspensionIo['relayUnsuspendIf']>>;
  const at1: Read = { suspended: true, reason: 'policy', suspendedAt: SA1 };
  const notSuspended: Read = { suspended: false };
  const LIFTED = { action: 'auto_unsuspend_user', reason: 'Timed suspension ended', moderator_pubkey: null };
  const REPLACED = {
    action: 'cancel_suspension_timer', reason: 'Suspension was replaced by a newer one; the timer did not lift the newer one',
    moderator_pubkey: null,
  };
  const FAILED: Lift = { outcome: 'failed', error: 'restore row write failed' };

  // The lift finished: one restored message, then Keycast activated only if still suspended.
  async function expectFinished(io: FakeIo) {
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.notify.mock.calls[0].slice(0, 2)).toEqual([PK, 'ACCOUNT_RESTORED']);
    expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: null }]]);
    expect(await record()).toMatchObject({ status: 'lifted', attempts: 0, last_error: null, claimed_at: null });
    expect(await decisions()).toEqual([LIFTED]);
  }

  describe('Phase 1, a fresh read shows the timer\'s earlier lift landed', () => {
    it.each([['not_suspended'], ['lifted']] as const)(
      'calls unsuspendpubkeyif with the stored target first; %s finishes the lift', async (outcome) => {
        await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER });
        const io = fakeIo({ readSuspension: async () => notSuspended, relayUnsuspendIf: async () => ({ outcome }) });

        const summary = await runTimedSuspensionTick(env(), io, NOW);

        // The fresh read lists no suspended_at, so the target can only be the stored one.
        expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
        expect(io.relayUnsuspendIf.mock.invocationCallOrder[0]).toBeLessThan(io.notify.mock.invocationCallOrder[0]);
        await expectFinished(io);
        expect(summary).toMatchObject({ lifted: 1, alreadyLifted: 0, failed: 0 });
      });

    it('changed: closes as replaced, no message, no Keycast', async () => {
      await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER });
      const io = fakeIo({ readSuspension: async () => notSuspended, relayUnsuspendIf: async () => ({ outcome: 'changed' as const }) });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'already_lifted', claimed_at: null, lift_suspended_at: SA1 });
      expect(await decisions()).toEqual([REPLACED]);
      expect(summary).toMatchObject({ alreadyLifted: 1, lifted: 0, failed: 0 });
    });

    it.each([
      ['fails', async () => FAILED],
      ['throws', async () => { throw new Error('socket closed'); }],
      // An answer outside the four outcomes is a failure, never a go-ahead, like the main lift.
      ['answers outside the four outcomes', async () => undefined],
    ])('the repair call %s: the row stays active for the next tick, nothing sent', async (_label, repair) => {
      await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER });
      const io = fakeIo({ readSuspension: async () => notSuspended, relayUnsuspendIf: repair as SuspensionIo['relayUnsuspendIf'] });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      const row = (await record())!;
      expect(row).toMatchObject({ status: 'active', attempts: 2, claimed_at: null, lift_suspended_at: SA1 });
      expect(row.last_error).toMatch(/^relay repair after a landed lift failed: /);
      expect(await decisions()).toEqual([]);
      expect(summary).toMatchObject({ failed: 1, lifted: 0, alreadyLifted: 0 });

      // The next tick repairs and finishes.
      io.relayUnsuspendIf.mockImplementation(async () => ({ outcome: 'not_suspended' as const }));
      await runTimedSuspensionTick(env(), io, at(5));
      await expectFinished(io);
    });
  });

  describe('Phase 1, the lift reported failure but the read-back shows it landed', () => {
    it.each([['not_suspended'], ['lifted']] as const)(
      'calls unsuspendpubkeyif again with the claimed target; %s finishes the lift', async (outcome) => {
        await seed(PK);
        const io = fakeIo({
          readSuspension: inTurn<Read>(at1, notSuspended),
          relayUnsuspendIf: inTurn<Lift>(FAILED, { outcome }),
        });

        const summary = await runTimedSuspensionTick(env(), io, NOW);

        expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1], [PK, SA1]]);
        await expectFinished(io);
        expect(summary).toMatchObject({ lifted: 1, failed: 0 });
      });

    it('changed: closes as replaced, no message, no Keycast', async () => {
      await seed(PK);
      const io = fakeIo({
        readSuspension: inTurn<Read>(at1, notSuspended),
        relayUnsuspendIf: inTurn<Lift>(FAILED, { outcome: 'changed' }),
      });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(2);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'already_lifted', claimed_at: null, lift_suspended_at: SA1 });
      expect(await decisions()).toEqual([REPLACED]);
      expect(summary).toMatchObject({ alreadyLifted: 1, lifted: 0, failed: 0 });
    });

    // Back to active with the target kept, so the next tick's fresh read takes the late-lift path,
    // repeats the repair and finishes: the timer finishes its own landed lift automatically, so the
    // person is told and Keycast is restored.
    it('the repair call fails too: back to active with an attempt counted and the target kept, nothing sent; the next tick finishes', async () => {
      await seed(PK);
      const io = fakeIo({
        readSuspension: inTurn<Read>(at1, notSuspended),
        relayUnsuspendIf: inTurn<Lift>(FAILED, FAILED, { outcome: 'not_suspended' }),
      });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(2);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      const row = (await record())!;
      expect(row).toMatchObject({ status: 'active', attempts: 1, claimed_at: null, lift_suspended_at: SA1 });
      expect(row.last_error).toMatch(/^relay repair after a landed lift failed: /);
      expect(await decisions()).toEqual([]);
      expect(summary).toMatchObject({ failed: 1, lifted: 0 });

      await runTimedSuspensionTick(env(), io, at(5));
      expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1], [PK, SA1], [PK, SA1]]);
      await expectFinished(io);
    });
  });

  describe('Phase 0, a stale claim whose lift landed', () => {
    // Stored target SA2, so the call can only have taken it from the row.
    const stale = { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: SA2 } as const;

    it.each([['not_suspended'], ['lifted']] as const)(
      'calls unsuspendpubkeyif with the stored target; %s goes on to the Keycast step, then the one restored message', async (outcome) => {
        await seed(PK, stale);
        const io = fakeIo({ readSuspension: async () => notSuspended, relayUnsuspendIf: async () => ({ outcome }) });

        const summary = await runTimedSuspensionTick(env(), io, NOW);

        expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA2]]);
        // Phase 2 finishes Keycast in the same tick, and the message follows it.
        expect(io.keycastActivate).toHaveBeenCalledTimes(1);
        expect(io.notify.mock.calls).toEqual([[PK, 'ACCOUNT_RESTORED', 'Timed suspension ended']]);
        expect(io.notify.mock.invocationCallOrder[0]).toBeGreaterThan(io.keycastActivate.mock.invocationCallOrder[0]);
        expect((await record())!.status).toBe('lifted');
        expect(summary.recovered).toBe(1);
        expect(await decisions()).toEqual([{
          action: 'auto_unsuspend_user',
          reason: 'Timed suspension ended (recovered; restored message may not have gone out)',
          moderator_pubkey: null,
        }]);
      });

    it('changed: closes as replaced with an event line, no Keycast', async () => {
      await seed(PK, stale);
      const io = fakeIo({ readSuspension: async () => notSuspended, relayUnsuspendIf: async () => ({ outcome: 'changed' as const }) });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'already_lifted', claimed_at: null, lift_suspended_at: SA2 });
      expect(await decisions()).toEqual([REPLACED]);
      expect(summary).toMatchObject({ recovered: 1, alreadyLifted: 1 });
      expect(io.alert).toHaveBeenCalledTimes(1);
      expect(io.alert.mock.calls[0][0]).toContain(`• ${PK}: relay step, stale lift claim closed; a newer suspension`);
    });

    // Back to active (target kept, claim released) rather than left lifting, so Phase 1 repeats the
    // repair and finishes the lift with the restored message, instead of a recovery that cannot
    // send it.
    it('the repair call fails: back to active with an attempt counted and the target kept, nothing sent; the next tick finishes', async () => {
      await seed(PK, stale);
      const io = fakeIo({
        readSuspension: async () => notSuspended,
        relayUnsuspendIf: inTurn<Lift>(FAILED, { outcome: 'not_suspended' }),
        // Hold Phase 1 on the first tick, so this tick shows only the recovery.
        hasOpenAgeReviewCase: inTurn<boolean>(true, false),
      });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA2]]);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      const row = (await record())!;
      // The repair call is a conditional lift the timer sent for the stored target, so it is
      // recorded as one even for a claim written before lift_sent_at existed.
      expect(row).toMatchObject({ status: 'active', attempts: 1, claimed_at: null, lift_suspended_at: SA2, lift_sent_at: NOW.toISOString() });
      expect(row.last_error).toMatch(/^relay repair after a landed lift failed: /);
      expect(await decisions()).toEqual([]);
      expect(summary).toMatchObject({ recovered: 0, failed: 1 });

      await runTimedSuspensionTick(env(), io, at(5));
      expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA2], [PK, SA2]]);
      expect(io.notify).toHaveBeenCalledTimes(1);
      expect(io.notify.mock.calls[0].slice(0, 2)).toEqual([PK, 'ACCOUNT_RESTORED']);
      expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: null }]]);
      expect(await record()).toMatchObject({ status: 'lifted', attempts: 0, claimed_at: null });
      expect(await decisions()).toEqual([LIFTED]);
    });

    it('a repair call that keeps failing alerts on the third attempt', async () => {
      await seed(PK, stale);
      const io = fakeIo({ readSuspension: async () => notSuspended, relayUnsuspendIf: async () => FAILED,
        hasOpenAgeReviewCase: inTurn<boolean>(true, false) });

      await runTimedSuspensionTick(env(), io, NOW);
      await runTimedSuspensionTick(env(), io, at(5));
      expect(io.alert).not.toHaveBeenCalled();
      await runTimedSuspensionTick(env(), io, at(10));

      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'active', attempts: 3, lift_suspended_at: SA2 });
      expect(io.alert).toHaveBeenCalledTimes(1);
      expect((io.alert.mock.calls[0][0] as string).split('\n')[1])
        .toMatch(new RegExp(`^• ${PK}: relay step, 3 attempts, last error: relay repair after a landed lift failed`));
    });

    it('switched off: no repair call; the claim goes to the Keycast step as before', async () => {
      await seed(PK, stale);
      const io = fakeIo({ readSuspension: async () => notSuspended });

      const summary = await runTimedSuspensionTick(envOff(), io, NOW);

      expect(io.relayUnsuspendIf).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())!.status).toBe('keycast_pending');
      expect(summary.recovered).toBe(1);
      // Nothing is sent while off, so the line does not promise it, and the 24-hour alert hands
      // the message to a person.
      expect(await record()).toMatchObject({ restore_notice: 'failed', restore_notice_attempts: 1, restore_notice_at: NOW.toISOString() });
      expect(String(io.alert.mock.calls[0][0]).split('\n')[1]).toBe(`• ${PK}: keycast step, stale lift claim recovered; the relay lift had landed, `
        + 'but the restored message was not sent, and automatic lifting is off, so the timer will not send it. '
        + 'Confirm the account has no ban, suspension, or open age-review case before sending it by hand.');
      await runTimedSuspensionTick(envOff(), io, at(25 * 60));
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.alert.mock.calls.map(c => String(c[0])).join('\n')).toContain(
        `• ${PK}: the restored message could not be sent, and no automatic resend went out within 24 hours. Confirm`);
    });
  });

  describe('Phase 1, the relay answers not suspended to the conditional call', () => {
    // An earlier attempt's lift landed between this tick's fresh read and its relay call: the
    // timer's own landed lift, finished so the person is told and Keycast is restored. The relay
    // already repaired in that same call, so no second call.
    it('with the timer\'s earlier attempt on record, finishes the lift', async () => {
      await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER });
      const io = fakeIo({
        readSuspension: inTurn<Read>(at1, notSuspended),
        relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }),
      });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
      await expectFinished(io);
      expect(summary).toMatchObject({ lifted: 1, alreadyLifted: 0, failed: 0 });
    });

    it.each([
      ['no earlier attempt and no target', { attempts: 0 }, false],
      ['earlier failures but no target', { attempts: 2 }, false],
      ['a target but no earlier attempt', { attempts: 0, lift_suspended_at: SA1 }, true],
      // Failed attempts that never sent a lift (list reads, say) are no evidence of one.
      ['a target and earlier failures but no lift sent', { attempts: 2, lift_suspended_at: SA1 }, true],
    ])('with %s, closes without a restore', async (_label, s, alerts) => {
      await seed(PK, s);
      const io = fakeIo({ readSuspension: async () => at1, relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }) });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(1);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())!.status).toBe('already_lifted');
      expect(await decisions()).toEqual([
        { action: 'cancel_suspension_timer', reason: 'Account was no longer suspended', moderator_pubkey: null },
      ]);
      expect(summary).toMatchObject({ alreadyLifted: 1, lifted: 0 });
      if (alerts) {
        expect(io.alert).toHaveBeenCalledTimes(1);
        expect(io.alert.mock.calls[0][0]).toContain('the relay no longer lists the suspension the timer had tried to lift');
        expect(io.alert.mock.calls[0][0]).toContain(
          'Confirm the account has no ban, suspension, or open age-review case before sending it by hand.');
      } else {
        expect(io.alert).not.toHaveBeenCalled();
      }
    });
  });
});

describe('the Keycast status version the timer read', () => {
  type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
  const at1: Read = { suspended: true, reason: 'policy', suspendedAt: SA1 };
  const notSuspended: Read = { suspended: false };
  const versioned = (version: number | null) => async () => ({ status: 'suspended' as const, version });

  it('Phase 1 activates against the version it read before the lift', async () => {
    await seed(PK);
    const io = fakeIo({ readKeycastStatusVersioned: versioned(41) });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: 41 }]]);
    // Read before the relay lift, so a re-suspend between the two moves the version.
    expect(io.readKeycastStatusVersioned.mock.invocationCallOrder[0])
      .toBeLessThan(io.relayUnsuspendIf.mock.invocationCallOrder[0]);
    expect(await record()).toMatchObject({ status: 'lifted' });
  });

  it('a late-landed lift repaired from a fresh read carries the Phase 1 read\'s version', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER });
    const io = fakeIo({
      readSuspension: async () => notSuspended, relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }),
      readKeycastStatusVersioned: versioned(17),
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: 17 }]]);
  });

  it('the relay\'s not-suspended answer for the timer\'s earlier lift carries the Phase 1 read\'s version', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER });
    const io = fakeIo({
      readSuspension: inTurn<Read>(at1, notSuspended),
      relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }),
      readKeycastStatusVersioned: versioned(23),
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: 23 }]]);
  });

  it('Phase 2 with no stored version (a row already pending at upgrade) activates against its own read', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 1 });
    const io = fakeIo({ readKeycastStatusVersioned: versioned(9) });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: 9 }]]);
    expect(await record()).toMatchObject({ status: 'lifted' });
  });

  // Phase 2 reads Keycast afresh, and adopting that read's version would undo a suspension made
  // only in Keycast since the lift. It sends the version the lift was based on instead.
  it('a Keycast-only suspension between ticks is not undone by Phase 2, and a person is told', async () => {
    await seed(PK);
    const keycast = keycastAt(5);
    let timedOut = false;
    const io = fakeIo({
      ...keycast.reads,
      keycastActivate: async (...args) => {
        if (timedOut) return keycast.activate(...args);
        timedOut = true;
        return { success: false, error: 'timed out' };
      },
    });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'keycast_pending', lift_keycast_version: 5 });
    keycast.suspendInKeycastOnly();
    await runTimedSuspensionTick(env(), io, at(5));
    await runTimedSuspensionTick(env(), io, at(10));

    expect(keycast.kc).toEqual({ status: 'suspended', version: 6 });
    expect(io.keycastActivate.mock.calls.map(c => c[2]?.expectedVersion)).toEqual([5, 5]);
    expect(await record()).toMatchObject({ status: 'lifted' });
    expect(io.alert.mock.calls.map(c => String(c[0])).join('\n')).toContain(`${PK}: keycast step, the relay lift landed but Keycast shows`);
  });

  it('a D1 failure while settling a refused activate does not lead to a later activate', async () => {
    await seed(PK);
    const keycast = keycastAt(5);
    let suspended = false;
    const io = fakeIo({
      ...keycast.reads,
      keycastActivate: async (...args) => {
        if (!suspended) { suspended = true; keycast.suspendInKeycastOnly(); }
        return keycast.activate(...args);
      },
    });
    const { db, failed } = failingOnce(sql => suspended && /^UPDATE timed_suspensions SET status = \?/.test(sql));

    await runTimedSuspensionTick({ ...env(), DB: db }, io, NOW);
    expect(failed()).toBe(true);
    expect(await record()).toMatchObject({ status: 'keycast_pending' });
    await runTimedSuspensionTick(env(), io, at(5));
    await runTimedSuspensionTick(env(), io, at(10));

    expect(keycast.kc).toEqual({ status: 'suspended', version: 6 });
    expect(await record()).toMatchObject({ status: 'lifted' });
  });

  it('a lift recovered from a crashed tick activates against the version that tick read', async () => {
    await seed(PK);
    const keycast = keycastAt(5);
    const io = fakeIo({ ...keycast.reads, keycastActivate: keycast.activate });
    // The claim and the relay lift land; every later write of that tick fails, as in a crash.
    let lifted = false;
    io.relayUnsuspendIf.mockImplementation(async () => { lifted = true; return { outcome: 'lifted' as const }; });
    const crashed = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (lifted && !sql.trimStart().startsWith('SELECT')) throw new Error('gone');
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    await runTimedSuspensionTick({ ...env(), DB: crashed }, io, NOW);
    expect(await record()).toMatchObject({ status: 'lifting', lift_keycast_version: 5 });
    keycast.suspendInKeycastOnly();
    io.readSuspension.mockImplementation(async () => ({ suspended: false }));
    await runTimedSuspensionTick(env(), io, at(20));

    expect(io.keycastActivate.mock.calls.map(c => c[2]?.expectedVersion)).toEqual([5]);
    expect(keycast.kc).toEqual({ status: 'suspended', version: 6 });
  });

  // The lift that landed was an earlier tick's, so the version that tick read is the one it was
  // based on; this tick's read may already show a Keycast-only suspension made since.
  it.each([
    ['a fresh read', inTurn<Read>(notSuspended)],
    ['the relay\'s not-suspended answer', inTurn<Read>(at1, notSuspended)],
  ])('a late-landed lift found by %s activates against the version its own tick read', async (_label, readSuspension) => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER, lift_keycast_version: 11 });
    const io = fakeIo({
      readSuspension, relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }),
      readKeycastStatusVersioned: versioned(12),
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: 11 }]]);
  });

  // Phase 2 then retries from the record, so the version used has to be the one left there. The
  // fresh-read path makes no claim, so only the write that records the lift can leave it.
  it.each([
    ['a fresh read, with none stored', null, 12, inTurn<Read>(notSuspended)],
    ['the relay\'s not-suspended answer', 11, 11, inTurn<Read>(at1, notSuspended)],
  ])('a late-landed lift found by %s leaves the version it used for the Keycast retry', async (_label, stored, used, readSuspension) => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER, lift_keycast_version: stored });
    const io = fakeIo({
      readSuspension, relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }),
      readKeycastStatusVersioned: inTurn<KeycastStatusVersioned>({ status: 'suspended', version: 12 }, { status: 'suspended', version: 13 }),
      keycastActivate: async () => ({ success: false, error: 'timed out' }),
    });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'keycast_pending', lift_keycast_version: used });
    await runTimedSuspensionTick(env(), io, at(5));

    expect(io.keycastActivate.mock.calls.map(c => c[2]?.expectedVersion)).toEqual([used, used]);
  });

  // An earlier attempt's lift may be the one that landed, so a retry keeps that attempt's version:
  // a newer read can already hold a suspension made only in Keycast since.
  it('a retried lift keeps the version the period\'s first attempt read, through a crash too', async () => {
    await seed(PK);
    const keycast = keycastAt(5);
    const io = fakeIo({
      ...keycast.reads, keycastActivate: keycast.activate,
      relayUnsuspendIf: async () => ({ outcome: 'failed' as const, error: 'timed out' }),
    });
    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'active', lift_keycast_version: 5 });

    // Suspended only in Keycast, then the retry's tick stops right after its relay call.
    keycast.suspendInKeycastOnly();
    let stopped = false;
    io.relayUnsuspendIf.mockImplementation(async () => { stopped = true; return { outcome: 'lifted' as const }; });
    const crashed = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (stopped && !sql.trimStart().startsWith('SELECT')) throw new Error('gone');
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    await runTimedSuspensionTick({ ...env(), DB: crashed }, io, at(5));
    expect(await record()).toMatchObject({ status: 'lifting', lift_keycast_version: 5 });
    io.readSuspension.mockImplementation(async () => ({ suspended: false }));
    await runTimedSuspensionTick(env(), io, at(25));

    expect(io.keycastActivate.mock.calls.map(c => c[2]?.expectedVersion)).toEqual([5]);
    expect(keycast.kc).toEqual({ status: 'suspended', version: 6 });
  });

  it('a retried lift that lands sends the first attempt\'s version, so a Keycast change in between reaches a person', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER, lift_keycast_version: 11 });
    const keycast = keycastAt(12);
    const io = fakeIo({ ...keycast.reads, keycastActivate: keycast.activate });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate.mock.calls.map(c => c[2]?.expectedVersion)).toEqual([11]);
    expect(keycast.kc).toEqual({ status: 'suspended', version: 12 });
    expect(await record()).toMatchObject({ status: 'lifted' });
    expect(io.alert.mock.calls.map(c => String(c[0])).join('\n')).toContain(`${PK}: keycast step, the relay lift landed but Keycast shows`);
  });

  it('Phase 2 with no stored version and none read sends the status-only precondition', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 1 });
    const io = fakeIo({ readKeycastStatusVersioned: versioned(null) });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: null }]]);
  });

  it('a Keycast without status_version gets the status-only precondition', async () => {
    await seed(PK);
    const io = fakeIo({ readKeycastStatusVersioned: versioned(null) });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: null }]]);
  });
});

describe('failures and retries', () => {
  it('a relay failure returns the record to active with attempts + 1', async () => {
    await seed(PK);
    const io = fakeIo({ relayUnsuspendIf: async () => ({ outcome: 'failed' as const, error: 'relay said no' }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', attempts: 1, claimed_at: null, last_attempt_at: NOW.toISOString() });
    expect(row.last_error).toContain('relay said no');
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ lifted: 0, failed: 1 });
  });

  it('a relay answer outside the four outcomes counts as a failure', async () => {
    await seed(PK);
    const io = fakeIo({ relayUnsuspendIf: async () => undefined as never });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.notify).not.toHaveBeenCalled();
    expect((await record())).toMatchObject({ status: 'active', attempts: 1, claimed_at: null });
  });

  it('a relay call that throws returns the record to active with attempts + 1', async () => {
    await seed(PK);
    const io = fakeIo({ relayUnsuspendIf: async () => { throw new Error('socket closed'); } });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.notify).not.toHaveBeenCalled();
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', attempts: 1, claimed_at: null });
    expect(row.last_error).toContain('socket closed');
  });

  // I2: a relay call that reports failure (a timeout, say) may still have landed, so the
  // suspended list is read back before deciding.
  it('a relay failure the read-back shows landed continues the lift: one message, Keycast, lifted', async () => {
    await seed(PK);
    const io = fakeIo({
      // The second answer is the relay's repair-on-retry call.
      relayUnsuspendIf: inTurn<Awaited<ReturnType<SuspensionIo['relayUnsuspendIf']>>>(
        { outcome: 'failed', error: 'timeout after 15000ms' }, { outcome: 'not_suspended' }),
      readSuspension: inTurn<Awaited<ReturnType<SuspensionIo['readSuspension']>>>(
        { suspended: true, reason: 'policy', suspendedAt: SA1 }, { suspended: false }),
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    // The pre-lift read, the read-back, and the re-read before the restore.
    expect(io.readSuspension).toHaveBeenCalledTimes(3);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.notify.mock.calls[0][1]).toBe('ACCOUNT_RESTORED');
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect((await record())!.status).toBe('lifted');
    expect(await decisions()).toEqual([
      { action: 'auto_unsuspend_user', reason: 'Timed suspension ended', moderator_pubkey: null },
    ]);
    expect(summary).toMatchObject({ lifted: 1, failed: 0 });
  });

  it('a relay failure whose read-back is still suspended reverts to active with attempts + 1', async () => {
    await seed(PK);
    const io = fakeIo({
      relayUnsuspendIf: async () => ({ outcome: 'failed' as const, error: 'timeout after 15000ms' }),
      readSuspension: inTurn<Awaited<ReturnType<SuspensionIo['readSuspension']>>>(
        { suspended: true, reason: 'policy', suspendedAt: SA1 }, { suspended: true, reason: 'policy', suspendedAt: SA1 }),
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.readSuspension).toHaveBeenCalledTimes(2);
    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
    expect(io.relayUnsuspend).not.toHaveBeenCalled();
    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect((await record())).toMatchObject({ status: 'active', attempts: 1, claimed_at: null });
    expect(await decisions()).toEqual([]);
  });

  // The unsuspend may have landed, so the row is not put back to active (the next Phase 1 would
  // then find it not suspended and mark it already_lifted silently). It stays 'lifting' and
  // Phase 0 settles it by a relay read once the claim is stale, and alerts.
  it.each([
    ['unreadable', async () => 'unknown' as const],
    ['a throw', async () => { throw new Error('relay socket'); }],
  ])('a relay failure whose read-back is %s stays lifting; Phase 0 later settles it and alerts', async (_label, back) => {
    await seed(PK);
    const io = fakeIo({
      // The second answer is Phase 0's repair-on-retry call.
      relayUnsuspendIf: inTurn<Awaited<ReturnType<SuspensionIo['relayUnsuspendIf']>>>(
        { outcome: 'failed', error: 'timeout after 15000ms' }, { outcome: 'not_suspended' }),
      readSuspension: inTurn<Awaited<ReturnType<SuspensionIo['readSuspension']>>>(
        { suspended: true, reason: 'policy', suspendedAt: SA1 }, back as never, { suspended: false }),
    });

    const first = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.readSuspension).toHaveBeenCalledTimes(2);
    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
    expect(io.relayUnsuspend).not.toHaveBeenCalled();
    expect(io.notify).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'lifting', attempts: 1, claimed_at: NOW.toISOString() });
    expect(row.last_error).toContain('read-back unreadable');
    expect(await decisions()).toEqual([]);
    expect(first.failed).toBe(1);

    // Inside the stale window nothing touches it.
    await runTimedSuspensionTick(env(), io, at(10));
    expect((await record())!.status).toBe('lifting');
    expect(io.readSuspension).toHaveBeenCalledTimes(2);
    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);

    // Once stale, Phase 0 reads the relay: the lift had landed, so Keycast is finished, the
    // decision row written, the one message sent, and an alert says what happened.
    await runTimedSuspensionTick(env(), io, at(16));
    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1], [PK, SA1]]);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect((await record())!.status).toBe('lifted');
    expect(await decisions()).toHaveLength(1);
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(io.alert.mock.calls[0][0]).toContain('stale lift claim recovered; the relay lift had landed');
  });

  it('checks a newly due row before a row that failed more recently', async () => {
    await seed(PK, { ends_at: '2026-11-20T12:00:00.000Z', attempts: 2, last_attempt_at: at(-1).toISOString() });
    await seed(PK2, { ends_at: at(-2).toISOString(), attempts: 0 });
    const io = fakeIo();

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf.mock.calls.map(c => c[0])).toEqual([PK2, PK]);
  });

  it('a Keycast failure after the lift leaves keycast_pending, and three ticks send exactly one message, the third succeeding', async () => {
    await seed(PK);
    let calls = 0;
    const io = fakeIo({
      keycastActivate: async () => (++calls < 3 ? { success: false, error: 'keycast 502' } : { success: true }),
    });

    await runTimedSuspensionTick(env(), io, NOW);
    expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 1 });
    expect(await decisions()).toHaveLength(1);

    await runTimedSuspensionTick(env(), io, at(5));
    expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 2 });

    const third = await runTimedSuspensionTick(env(), io, at(10));
    expect((await record())!.status).toBe('lifted');
    expect(third.keycastSettled).toBe(1);

    expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(1);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(io.keycastActivate).toHaveBeenCalledTimes(3);
    expect(await decisions()).toEqual([
      { action: 'auto_unsuspend_user', reason: 'Timed suspension ended', moderator_pubkey: null },
    ]);
  });

  it('the Keycast retry takes rows that last tried at the same time in pubkey order', async () => {
    // Seeded out of pubkey order, so only the pubkey tiebreak puts PK first.
    await seed(PK2, { status: 'keycast_pending', last_attempt_at: at(-5).toISOString() });
    await seed(PK, { status: 'keycast_pending', last_attempt_at: at(-5).toISOString() });
    const io = fakeIo();

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate.mock.calls.map(c => c[0])).toEqual([PK, PK2]);
  });

  it('the Keycast retry does not activate a newly banned account', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 1 });
    const io = fakeIo({ readBan: async () => true });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect(io.notify).not.toHaveBeenCalled();
    expect((await record())!.status).toBe('lifted');
  });

  it('the Keycast retry does nothing on an unreadable ban list', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 1 });
    const io = fakeIo({ readBan: async () => 'unknown' });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 2 });
  });

  it('the Keycast retry waits while an age-review case is open', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 1 });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 1 });
  });

  it.each([['active'], ['banned'], ['none']] as const)(
    'the Keycast retry settles without a call when Keycast reads %s', async (status) => {
      await seed(PK, { status: 'keycast_pending', attempts: 1 });
      const io = fakeIo({ readKeycastStatus: async () => status });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())!.status).toBe('lifted');
    });

  it('the Keycast retry does nothing on an unreadable Keycast status', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 1 });
    const io = fakeIo({ readKeycastStatus: async () => 'unknown' });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 2 });
  });
});

// I1: a ban or a moderator change landing between the tick's first reads and its action must
// never get a restored message or a Keycast activate (banpubkey never touches the record).
describe('re-check immediately before restoring', () => {
  type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
  const at1: Read = { suspended: true, reason: 'policy', suspendedAt: SA1 };
  // After a landed lift, any entry is a newer suspension.
  const at2: Read = { suspended: true, reason: 'policy', suspendedAt: SA2 };
  const LIFTED = { action: 'auto_unsuspend_user', reason: 'Timed suspension ended', moderator_pubkey: null };
  const SUSPENDED_AGAIN = {
    action: 'cancel_suspension_timer',
    reason: 'Suspended again before the restore; restored message not sent and Keycast left as it is',
    moderator_pubkey: null,
  };
  // Keycast's answer when the account is no longer suspended (keycast-client maps the 409).
  const KEYCAST_CONFLICT = {
    success: false, status: 409, conflict: true, error: '409: {"error":"status_mismatch: account status is not suspended"}',
  };
  const loggedLines = () => vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n');

  describe('Phase 1, before the restored message and Keycast', () => {
    it('a ban landing in the window: no message, no Keycast activate, left for retry; the next tick settles it', async () => {
      await seed(PK);
      const io = fakeIo({ readBan: inTurn<boolean | 'unknown'>(false, true) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(1);
      expect(io.readBan).toHaveBeenCalledTimes(2);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 1 });
      // A banned account needs no restored message, so nothing to send by hand.
      expect(io.alert).not.toHaveBeenCalled();

      // Phase 2 sees the ban and finishes with no Keycast call and no message.
      await runTimedSuspensionTick(env(), io, at(5));
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(io.notify).not.toHaveBeenCalled();
      expect((await record())!.status).toBe('lifted');
    });

    it('a re-suspend landing in the window: no message, no Keycast activate, the moderator\'s record stands', async () => {
      await seed(PK);
      const io = fakeIo({ readBan: inTurn<boolean | 'unknown'>(false, async () => { await reSuspend(); return false; }) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())).toMatchObject({ status: 'active', ends_at: '2026-12-01T00:00:00.000Z', attempts: 0 });
      expect(io.alert).not.toHaveBeenCalled();
    });

    // N1: the relay lift landed but the restored message is withheld. Phase 2 finishes Keycast
    // later without a message (decision 14), so the alert is the only way anyone learns the
    // person was never told.
    it.each([
      ['unreadable', 'unknown' as const],
      ['a throw', async () => { throw new Error('relay socket'); }],
    ])('a ban re-read that is %s: no message, no Keycast activate, an alert to send it by hand; the next tick lifts it silently', async (_label, second) => {
      await seed(PK);
      const io = fakeIo({ readBan: inTurn<boolean | 'unknown'>(false, second as never, false) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 1 });
      expect(io.alert).toHaveBeenCalledTimes(1);
      const lines = (io.alert.mock.calls[0][0] as string).split('\n');
      expect(lines[0]).toBe(':rotating_light: [test] 1 timed suspension(s) not lifting');
      expect(lines[1].startsWith(`• ${PK}: `)).toBe(true);
      expect(lines[1]).toContain('restored message was not sent');
      expect(lines[1]).toContain('Confirm the account has no ban, suspension, or open age-review case before sending it by hand.');

      // Phase 2 finishes Keycast and marks it lifted, never sending the message.
      await runTimedSuspensionTick(env(), io, at(5));
      expect(io.keycastActivate).toHaveBeenCalledTimes(1);
      expect(io.notify).not.toHaveBeenCalled();
      expect((await record())!.status).toBe('lifted');
    });
    // The age-review flow writes its case row, then suspends on the relay and in Keycast, and
    // never touches the timer record, so the version re-check cannot see a case that opens
    // after the tick's first age-review check. Restoring then would undo age review's Keycast
    // suspend and tell a possible minor they are restored.
    it.each([
      ['a case opening', true as const, 'an age-review case opened'],
      ['a case check with no answer', undefined, 'the age-review case check failed'],
      ['a case check that throws', async () => { throw new Error('d1 down'); }, 'the age-review case check failed'],
    ])('%s in the window, after the relay lift: no restore and an alert to verify the account before sending', async (_label, second, said) => {
      await seed(PK);
      const io = fakeIo({ hasOpenAgeReviewCase: inTurn<boolean>(false, second as never, true) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(1);
      expect(io.hasOpenAgeReviewCase).toHaveBeenCalledTimes(2);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      const row = (await record())!;
      expect(row).toMatchObject({ status: 'keycast_pending', attempts: 1 });
      expect(row.last_error).toMatch(/^age-review (case open|check failed) before the restore/);
      expect(io.alert).toHaveBeenCalledTimes(1);
      const lines = (io.alert.mock.calls[0][0] as string).split('\n');
      expect(lines[0]).toBe(':rotating_light: [test] 1 timed suspension(s) not lifting');
      expect(lines[1].startsWith(`• ${PK}: keycast step, the relay lift landed but ${said} before the restore`)).toBe(true);
      expect(lines[1]).toContain('restored message was not sent');
      expect(lines[1]).toContain('Keycast was left as it is');
      expect(lines[1]).toContain('Confirm the account has no ban, suspension, or open age-review case before sending it by hand.');

      // While the case stays open, Phase 2 holds: still no Keycast activate and no message.
      await runTimedSuspensionTick(env(), io, at(5));
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(io.notify).not.toHaveBeenCalled();
      expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 1 });
    });

    // Decision A: a moderator's suspend that passed its pre-check before the claim lands on the
    // relay after the conditional lift. Its record write is refused (the row is lifting), so the
    // version never moves; only a fresh relay read shows it.
    it('suspended again after the lift: no restored message, no Keycast activate, row lifted, a second decision row, an event line, and the next tick does nothing', async () => {
      await seed(PK);
      const io = fakeIo({ readSuspension: inTurn<Read>(at1, at2) });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(1);
      expect(io.readSuspension).toHaveBeenCalledTimes(2);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'lifted', attempts: 0, last_error: null, claimed_at: null });
      expect(await decisions()).toEqual([LIFTED, SUSPENDED_AGAIN]);
      expect(summary).toMatchObject({ lifted: 1, failed: 0 });
      expect(io.alert).toHaveBeenCalledTimes(1);
      const lines = (io.alert.mock.calls[0][0] as string).split('\n');
      expect(lines[1].startsWith(`• ${PK}: keycast step, the relay lift landed but the account was suspended again before the restore`)).toBe(true);
      expect(lines[1]).toContain('restored message was not sent');
      expect(loggedLines()).toContain(`${PK}: suspended again after the timer's relay lift`);

      // Past the stale-claim window: nothing picks the row up again.
      await runTimedSuspensionTick(env(), io, at(16));
      expect(io.relayUnsuspendIf).toHaveBeenCalledTimes(1);
      expect(io.readSuspension).toHaveBeenCalledTimes(2);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(io.alert).toHaveBeenCalledTimes(1);
      expect(await decisions()).toHaveLength(2);
    });

    // Age review writes its case row before suspending, so this normally shows up as an open
    // case first; a suspend whose case the check does not see is still caught by the relay read.
    // The moderator's suspend whose record write lands too (the row is keycast_pending by then):
    // the hold-back loses its compare-and-swap, and the moderator's record stands untouched.
    it('suspended again with a moderator\'s record write first: the hold-back writes nothing over it', async () => {
      await seed(PK);
      const io = fakeIo({ readSuspension: inTurn<Read>(at1, async () => { await reSuspend(); return at2; }) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'active', ends_at: '2026-12-01T00:00:00.000Z', attempts: 0 });
      expect(await decisions()).toEqual([LIFTED]);
      expect(io.alert).not.toHaveBeenCalled();
      expect(loggedLines()).toContain(`${PK} changed before the timer could settle its held-back restore; skipped`);
    });

    it('an age_review suspend after the lift counts as suspended again', async () => {
      await seed(PK);
      const io = fakeIo({ readSuspension: inTurn<Read>(at1, { suspended: true, reason: 'age_review', suspendedAt: SA2 }) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'lifted', last_error: null });
      expect(await decisions()).toEqual([LIFTED, SUSPENDED_AGAIN]);
    });

    // A late-landed lift is finished through the same path, so it gets the same check.
    it('a late-landed lift is also withheld when the account is suspended again', async () => {
      await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER });
      const io = fakeIo({ readSuspension: inTurn<Read>({ suspended: false }, at2) });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      // Only the relay's repair-on-retry call, conditional on the stored target.
      expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK, SA1]]);
      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'lifted', attempts: 0, last_error: null });
      expect(await decisions()).toEqual([LIFTED, SUSPENDED_AGAIN]);
      expect(summary).toMatchObject({ lifted: 1, alreadyLifted: 0, failed: 0 });
    });

    it.each([
      ['unreadable', 'unknown' as const],
      ['a throw', async () => { throw new Error('relay socket'); }],
      ['no answer', undefined],
    ])('relay list %s at the re-read: no message, keycast_pending, an attempt counted, the withheld event line', async (_label, second) => {
      await seed(PK);
      const io = fakeIo({ readSuspension: inTurn<Read>(at1, second as never, { suspended: false }) });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.notify).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      const row = (await record())!;
      expect(row).toMatchObject({ status: 'keycast_pending', attempts: 1 });
      expect(row.last_error).toMatch(/^relay suspended list unreadable before the restore/);
      expect(await decisions()).toEqual([LIFTED]);
      expect(summary).toMatchObject({ lifted: 1, failed: 1 });
      expect(io.alert).toHaveBeenCalledTimes(1);
      const lines = (io.alert.mock.calls[0][0] as string).split('\n');
      expect(lines[1].startsWith(`• ${PK}: keycast step, the relay lift landed but the suspended list could not be re-read`)).toBe(true);
      expect(lines[1]).toContain('restored message was not sent');
      expect(lines[1]).toContain('Confirm the account has no ban, suspension, or open age-review case before sending it by hand.');

      // A readable "not suspended" next tick: Phase 2 finishes Keycast, never sending the message.
      await runTimedSuspensionTick(env(), io, at(5));
      expect(io.keycastActivate).toHaveBeenCalledTimes(1);
      expect(io.notify).not.toHaveBeenCalled();
      expect((await record())!.status).toBe('lifted');
    });

    it('the re-check reads the ban, then the case, then the relay list, then the record', async () => {
      await seed(PK);
      const io = fakeIo();
      const recordRead = vi.fn();
      const watched = new Proxy(DB, {
        get(target, prop) {
          if (prop !== 'prepare') return Reflect.get(target, prop);
          return (sql: string) => {
            if (sql === 'SELECT * FROM timed_suspensions WHERE pubkey = ?') recordRead();
            return target.prepare(sql);
          };
        },
      });

      await runTimedSuspensionTick({ ...env(), DB: watched }, io, NOW);

      // The first call of each read is the pre-lift check; the second is the re-check.
      expect(io.readBan).toHaveBeenCalledTimes(2);
      expect(io.hasOpenAgeReviewCase).toHaveBeenCalledTimes(2);
      expect(io.readSuspension).toHaveBeenCalledTimes(2);
      expect(recordRead).toHaveBeenCalledTimes(1);
      const order = [
        io.relayUnsuspendIf.mock.invocationCallOrder[0],
        io.readBan.mock.invocationCallOrder[1],
        io.hasOpenAgeReviewCase.mock.invocationCallOrder[1],
        io.readSuspension.mock.invocationCallOrder[1],
        recordRead.mock.invocationCallOrder[0],
        io.keycastActivate.mock.invocationCallOrder[0],
      ];
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect((await record())!.status).toBe('lifted');
    });

    it('Phase 1 sends expectedStatus suspended; a Keycast conflict settles lifted', async () => {
      await seed(PK);
      // Keycast banned between the tick's read and its activate; the re-read after the 409 shows it.
      const io = fakeIo({ keycastActivate: async () => KEYCAST_CONFLICT, readKeycastStatus: inTurn<KeycastStatusRead>('suspended', 'banned') });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: null }]]);
      expect(await record()).toMatchObject({ status: 'lifted', attempts: 0, last_error: null });
      expect(await decisions()).toEqual([LIFTED]);
      expect(summary).toMatchObject({ lifted: 1, failed: 0 });
      // Logged exactly once, at log level: a handled, expected outcome that needs nobody to act.
      expect(loggedLines().split(`${PK}: Keycast was no longer suspended at the activate`)).toHaveLength(2);
      expect(vi.mocked(console.error).mock.calls.map(c => c.join(' ')).filter(l => l.includes('Keycast'))).toEqual([]);

      await runTimedSuspensionTick(env(), io, at(5));
      expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    });
  });

  describe('Phase 2, before Keycast activate', () => {
    it('a ban landing in the window: no Keycast activate, left for retry', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1 });
      const io = fakeIo({ readBan: inTurn<boolean | 'unknown'>(false, true) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.readBan).toHaveBeenCalledTimes(2);
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 2 });
    });

    it('a re-suspend landing in the window: no Keycast activate, the moderator\'s record stands', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1 });
      const io = fakeIo({ readBan: inTurn<boolean | 'unknown'>(false, async () => { await reSuspend(); return false; }) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())).toMatchObject({ status: 'active', ends_at: '2026-12-01T00:00:00.000Z', attempts: 0 });
    });

    it('an age-review case opening in the window: no Keycast activate, an attempt counted, no hand-send alert', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1 });
      const io = fakeIo({ hasOpenAgeReviewCase: inTurn<boolean>(false, true) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.hasOpenAgeReviewCase).toHaveBeenCalledTimes(2);
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 2 });
      // Phase 2 never sends the message and the relay lift is long done, so nothing to hand over.
      expect(io.alert).not.toHaveBeenCalled();
    });

    it('an unreadable ban re-read: no Keycast activate, an attempt counted, no hand-send alert', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1 });
      const io = fakeIo({ readBan: inTurn<boolean | 'unknown'>(false, 'unknown') });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect((await record())).toMatchObject({ status: 'keycast_pending', attempts: 2 });
      // Phase 2 never sends the message, so it has nothing to hand over (attempts below 3).
      expect(io.alert).not.toHaveBeenCalled();
    });

    it('suspended again stops the Keycast retry and preserves the record of the earlier notice', async () => {
      await seed(PK);
      const io = fakeIo({
        readSuspension: inTurn<Read>(at1, { suspended: false }, at2),
        keycastActivate: async () => ({ success: false, status: 502 }),
      });

      await runTimedSuspensionTick(env(), io, NOW);
      expect(await record()).toMatchObject({ status: 'keycast_pending' });
      expect(io.notify).toHaveBeenCalledExactlyOnceWith(PK, 'ACCOUNT_RESTORED', 'Timed suspension ended');

      const summary = await runTimedSuspensionTick(env(), io, at(5));

      expect(io.keycastActivate).toHaveBeenCalledTimes(1);
      expect(io.notify).toHaveBeenCalledTimes(1);
      expect(await record()).toMatchObject({ status: 'lifted', last_error: null });
      expect(await decisions()).toEqual([LIFTED, {
        action: 'cancel_suspension_timer',
        reason: 'Suspended again before the Keycast retry. The newer suspension still applies.',
        moderator_pubkey: null,
      }]);
      expect(summary).toMatchObject({ keycastSettled: 1, failed: 0 });
      expect(io.alert).not.toHaveBeenCalled();

      await runTimedSuspensionTick(env(), io, at(10));
      expect(io.readSuspension).toHaveBeenCalledTimes(3);
    });

    it('an unreadable relay re-read: no Keycast activate, an attempt counted, no hand-send alert', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1 });
      const io = fakeIo({ readSuspension: async () => 'unknown' });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.keycastActivate).not.toHaveBeenCalled();
      const row = (await record())!;
      expect(row).toMatchObject({ status: 'keycast_pending', attempts: 2 });
      expect(row.last_error).toMatch(/^relay suspended list unreadable before the restore/);
      expect(io.alert).not.toHaveBeenCalled();
    });

    it('Phase 2 sends expectedStatus suspended; a conflict settles lifted', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1, last_error: 'keycast 502' });
      const io = fakeIo({ keycastActivate: async () => KEYCAST_CONFLICT, readKeycastStatus: inTurn<KeycastStatusRead>('suspended', 'banned') });

      const summary = await runTimedSuspensionTick(env(), io, NOW);

      expect(io.keycastActivate.mock.calls).toEqual([[PK, undefined, { expectedStatus: 'suspended', expectedVersion: null }]]);
      expect(await record()).toMatchObject({ status: 'lifted', last_error: null });
      expect(await decisions()).toEqual([]);
      expect(summary).toMatchObject({ keycastSettled: 1, failed: 0 });
      expect(loggedLines()).toContain(`${PK}: Keycast was no longer suspended at the activate`);
    });
  });
});

// The timer's activate is conditional (status, and status_version when Keycast has it). A 409 is
// never retried: a retry would re-read the new version and overwrite whatever caused it. One
// re-read decides how the lift settles.
describe('a Keycast refusal (409)', () => {
  const LIFTED = { action: 'auto_unsuspend_user', reason: 'Timed suspension ended', moderator_pubkey: null };
  const decision = (reason: string) => ({ action: 'cancel_suspension_timer', reason, moderator_pubkey: null });
  const NOT_THE_TIMER = decision('Keycast was suspended again by a change the timer did not make. '
    + 'The relay no longer lists the account suspended, and Keycast was left suspended.');
  const RELAY_UNCONFIRMED = decision('Keycast was suspended again by a change the timer did not make, and was left suspended. '
    + 'Whether the relay has a newer suspension too could not be confirmed.');
  const SUSPENDED_AGAIN = decision('Suspended again before Keycast was restored. The newer suspension still applies.');
  const NOT_RESENT = 'The restored message may not have arrived, and the timer will not send it again. '
    + 'Confirm the account has no ban, suspension, or open age-review case before sending it by hand.';
  type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
  const KEYCAST_CONFLICT = {
    success: false, status: 409, conflict: true,
    error: '409: {"error":"status_mismatch: expected_status or expected_status_version does not match the account"}',
  };
  const alertText = (io: FakeIo) => io.alert.mock.calls.map(c => String(c[0])).join('\n');

  // Phase 1 seeds a due row; Phase 2 a keycast_pending one. Each tick's first Keycast read goes
  // through readKeycastStatusVersioned (which follows readKeycastStatus in the fake), and the
  // re-read after the 409 is the second readKeycastStatus answer.
  const phases = [
    ['Phase 1', () => seed(PK), [LIFTED]],
    ['Phase 2', () => seed(PK, { status: 'keycast_pending', attempts: 1, lift_suspended_at: SA1 }), []],
  ] as const;

  describe.each(phases)('%s', (_phase, seedRow, before) => {
    it.each([['active'], ['banned'], ['none']] as const)('409 then a re-read of %s settles lifted quietly', async (reread) => {
      await seedRow();
      const io = fakeIo({ keycastActivate: async () => KEYCAST_CONFLICT, readKeycastStatus: inTurn<KeycastStatusRead>('suspended', reread) });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.keycastActivate).toHaveBeenCalledTimes(1);
      expect(await record()).toMatchObject({ status: 'lifted', last_error: null, end_told: 0 });
      expect(await decisions()).toEqual([...before]);
      expect(io.alert).not.toHaveBeenCalled();
    });

    it('409 then still suspended because Relay Manager re-suspended: the re-suspend stands, nothing more', async () => {
      await seedRow();
      const io = fakeIo({
        keycastActivate: async () => { await reSuspend(); return KEYCAST_CONFLICT; },
        readKeycastStatus: inTurn<KeycastStatusRead>('suspended', 'suspended'),
      });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(await record()).toMatchObject({ status: 'active', ends_at: '2026-12-01T00:00:00.000Z' });
      expect(await decisions()).toEqual([...before]);
      expect(io.alert).not.toHaveBeenCalled();
    });

    // The relay read that follows the refusal: before it, the tick's own reads see the lift landed.
    const relayAfterRefusal = (answer: () => Promise<Read | 'unknown'>) => {
      let refused = false;
      return {
        keycastActivate: async () => { refused = true; return KEYCAST_CONFLICT; },
        readKeycastStatus: inTurn<KeycastStatusRead>('suspended', 'suspended'),
        readSuspension: async (pk: string) => (refused ? answer() : relayFollowsRecord(pk)),
      };
    };

    it('409 then still suspended, not on the relay: a change the timer did not make, settled with a decision row and an alert', async () => {
      await seedRow();
      const io = fakeIo(relayAfterRefusal(async () => ({ suspended: false })));

      await runTimedSuspensionTick(env(), io, NOW);

      expect(await record()).toMatchObject({ status: 'lifted', last_alerted_at: NOW.toISOString() });
      expect(await decisions()).toEqual([...before, NOT_THE_TIMER]);
      expect(io.alert).toHaveBeenCalledTimes(1);
      expect(alertText(io)).toContain(`${PK}: keycast step, the relay lift landed but Keycast shows the account suspended again `
        + 'by a change the timer did not make. Confirm there is no ban or open age-review case, then decide which is right: '
        + 'suspend it again on the relay, or set Keycast active.');
    });

    // Age review (or a moderator whose record write failed) suspended the account in both places:
    // the two agree, so there is nothing to decide, and asking could hand back a login.
    it.each([['age_review'], ['policy']])('409 then still suspended and the relay lists it too (%s): settled as suspended again, no alert', async (reason) => {
      await seedRow();
      const io = fakeIo(relayAfterRefusal(async () => ({ suspended: true, reason, suspendedAt: SA2 })));

      await runTimedSuspensionTick(env(), io, NOW);

      expect(await record()).toMatchObject({ status: 'lifted', last_error: null });
      expect(await decisions()).toEqual([...before, SUSPENDED_AGAIN]);
      expect(io.alert).not.toHaveBeenCalled();
    });

    // A list still catching up shows the suspension this timer lifted, or an earlier one. That is
    // not a newer suspension, so it does not say the two agree.
    const listed = (suspendedAt: string | null) => async (): Promise<Read> => ({ suspended: true, reason: 'policy', suspendedAt });
    it.each([
      ['unreadable', async () => 'unknown' as const],
      ['a throw', async () => { throw new Error('relay socket'); }],
      ['no answer', async () => undefined as unknown as Read],
      ['the suspension just lifted', listed(SA1)],
      ['the suspension just lifted, spelled another way', listed(SA1_SPELLED)],
      ['an earlier suspension', listed(SA0)],
      ['a suspension with no time', listed(null)],
      ['a suspension whose time is not a time', listed('2026-11-31T12:00:00.000Z')],
    ])('409 then still suspended and a relay read that is %s: an alert that does not suggest setting Keycast active', async (_label, answer) => {
      await seedRow();
      const io = fakeIo(relayAfterRefusal(answer));

      await runTimedSuspensionTick(env(), io, NOW);

      expect(await record()).toMatchObject({ status: 'lifted', last_alerted_at: NOW.toISOString() });
      expect(await decisions()).toEqual([...before, RELAY_UNCONFIRMED]);
      expect(io.alert).toHaveBeenCalledTimes(1);
      expect(alertText(io)).toContain(`${PK}: keycast step, Keycast shows the account suspended again by a change the timer `
        + 'did not make, and the relay suspended list could not be read or does not show a newer suspension for certain. '
        + 'Leave Keycast as it is until the relay suspension, '
        + 'any ban and any age-review case have been checked.');
      expect(alertText(io)).not.toContain('set Keycast active');
    });

    it.each([
      ['unknown', async () => 'unknown' as const],
      ['a throw', async () => { throw new Error('keycast socket'); }],
    ])('409 then a re-read that is %s: settled with an alert', async (_label, reread) => {
      await seedRow();
      const io = fakeIo({
        keycastActivate: async () => KEYCAST_CONFLICT,
        readKeycastStatus: inTurn<KeycastStatusRead>('suspended', reread as () => Promise<KeycastStatusRead>),
      });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(await record()).toMatchObject({ status: 'lifted', last_alerted_at: NOW.toISOString() });
      expect(await decisions()).toEqual([...before]);
      expect(alertText(io)).toContain(`${PK}: keycast step, Keycast refused the restore because the account changed, `
        + 'and its status could not be re-read. Check Keycast and the relay suspension.');
    });

    // Not known to be restored, so a message that did not certainly go out is not sent again. The
    // row says so ('withheld'), and the alert asks for a hand send.
    it.each([
      ['suspended', 'suspended' as KeycastStatusRead],
      ['unreadable', 'unknown' as KeycastStatusRead],
      ['banned', 'banned' as KeycastStatusRead],
    ])('409 then a re-read of %s: an unconfirmed restored message is withheld', async (_label, reread) => {
      await seedRow();
      await DB.prepare(`UPDATE timed_suspensions SET restore_notice = 'unconfirmed', restore_notice_attempts = 1, restore_notice_at = ?
        WHERE status = 'keycast_pending'`).bind(at(-5).toISOString()).run();
      const io = fakeIo({
        keycastActivate: async () => KEYCAST_CONFLICT, notifyOutcome: async () => 'unknown',
        readKeycastStatus: inTurn<KeycastStatusRead>('suspended', reread),
      });

      await runTimedSuspensionTick(env(), io, NOW);
      const sends = io.notifyOutcome.mock.calls.length;
      expect(sends).toBe(before.length);
      expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'withheld', restore_notice_attempts: 1 });
      if (reread === 'banned') expect(io.alert).not.toHaveBeenCalled();
      else expect(alertText(io)).toContain(NOT_RESENT);

      for (const minutes of [5, 20, 60 * 30]) await runTimedSuspensionTick(env(), io, at(minutes));
      expect(io.notifyOutcome).toHaveBeenCalledTimes(sends);
    });

    it('409 then still suspended: a message already sent stays recorded as sent', async () => {
      await seedRow();
      await DB.prepare(`UPDATE timed_suspensions SET restore_notice = 'sent', restore_notice_attempts = 1, restore_notice_at = ?
        WHERE status = 'keycast_pending'`).bind(at(-5).toISOString()).run();
      const io = fakeIo({ keycastActivate: async () => KEYCAST_CONFLICT });

      await runTimedSuspensionTick(env(), io, NOW);

      expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sent' });
      expect(alertText(io)).not.toContain('restored message');
    });

    // The settled row is the only trace of what a person has to decide, so it keeps the alert until
    // one is delivered.
    it('409 whose alert is not delivered: the next tick alerts with the same line, once', async () => {
      await seedRow();
      const io = fakeIo({ ...relayAfterRefusal(async () => ({ suspended: false })), alert: async () => false });

      await runTimedSuspensionTick(env(), io, NOW);
      expect(io.alert).toHaveBeenCalledTimes(1);
      const undelivered = alertText(io);
      expect(undelivered).toContain(`${PK}: keycast step, the relay lift landed but Keycast shows`);
      expect(undelivered).toContain(before.length ? 'set Keycast active.' : NOT_RESENT);
      expect(await record()).toMatchObject({ status: 'lifted', last_alerted_at: null });

      io.alert.mockClear();
      io.alert.mockImplementation(async () => true);
      await runTimedSuspensionTick(env(), io, at(5));
      expect(alertText(io)).toBe(undelivered);
      expect(await record()).toMatchObject({ status: 'lifted', last_alerted_at: at(5).toISOString() });

      for (const minutes of [10, 60 * 13, 60 * 30]) await runTimedSuspensionTick(env(), io, at(minutes));
      expect(io.alert).toHaveBeenCalledTimes(1);
    });

    it('409 whose line is past the 50-line cap: not marked, and the next tick names it', async () => {
      // Fresh 'lifting' claims, all before PK in the alert's order.
      const pks = Array.from({ length: 50 }, (_, i) => i.toString(16).padStart(2, '0').repeat(32));
      for (const pk of pks) await seed(pk, { status: 'lifting', claimed_at: at(-1).toISOString(), attempts: 3 });
      await seedRow();
      const io = fakeIo(relayAfterRefusal(async () => ({ suspended: false })));

      await runTimedSuspensionTick(env(), io, NOW);
      expect(alertText(io)).toContain('+1 more');
      expect(alertText(io)).not.toContain(PK);
      expect(await record()).toMatchObject({ status: 'lifted', last_alerted_at: null });

      io.alert.mockClear();
      await runTimedSuspensionTick(env(), io, at(5));
      expect(io.alert).toHaveBeenCalledTimes(1);
      expect(alertText(io)).toContain(`${PK}: keycast step, the relay lift landed but Keycast shows`);
    });

    it('409 whose alert is not delivered, then a re-suspend: the old alert is dropped', async () => {
      await seedRow();
      const io = fakeIo({ ...relayAfterRefusal(async () => ({ suspended: false })), alert: async () => false });
      await runTimedSuspensionTick(env(), io, NOW);
      expect((await record())!.last_error).not.toBeNull();

      await reSuspend();
      io.alert.mockClear();
      await runTimedSuspensionTick(env(), io, at(5));
      expect(await record()).toMatchObject({ status: 'active', last_error: null });
      expect(io.alert).not.toHaveBeenCalled();
    });

    it('never retries the activate after a 409', async () => {
      await seedRow();
      const io = fakeIo({ keycastActivate: async () => KEYCAST_CONFLICT, readKeycastStatus: inTurn<KeycastStatusRead>('suspended', 'suspended') });

      await runTimedSuspensionTick(env(), io, NOW);
      await runTimedSuspensionTick(env(), io, at(5));
      await runTimedSuspensionTick(env(), io, at(10));

      expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    });
  });

  // Phase 0 raises its own line for the recovered claim; the settle's line replaces it.
  it('a claim recovered and then refused in the same tick is named once, by what a person has to decide', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: SA1 });
    const io = fakeIo({ keycastActivate: async () => KEYCAST_CONFLICT, readSuspension: async () => ({ suspended: false }) });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(alertText(io).split('\n').filter(l => l.includes(PK))).toEqual([
      expect.stringContaining('the relay lift landed but Keycast shows the account suspended again'),
    ]);
  });

  // The row was already named as stuck, which says nothing about the refusal.
  it('a refusal on a row alerted before raises its own alert', async () => {
    await seed(PK, {
      status: 'keycast_pending', attempts: 4, last_error: 'Keycast activate failed: 502', last_alerted_at: at(-60).toISOString(),
      lift_suspended_at: SA1,
    });
    const io = fakeIo({ keycastActivate: async () => KEYCAST_CONFLICT });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(alertText(io)).toContain(`${PK}: keycast step, the relay lift landed but Keycast shows`);
  });

  // A stored error on a lifted row is an alert still to send, so a lift that needs nobody leaves none.
  it.each([
    ['Phase 1, restored', { attempts: 2, lift_suspended_at: SA1 }, {}],
    ['Phase 2, restored', { status: 'keycast_pending', attempts: 2 }, {}],
    ['Phase 2, banned since', { status: 'keycast_pending', attempts: 2 }, { readBan: async () => true }],
    ['Phase 2, suspended again', { status: 'keycast_pending', attempts: 2 },
      { readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: SA2 }) }],
  ] as Array<[string, Seed, Partial<SuspensionIo>]>)('a lift settled after earlier failures raises no alert (%s)', async (_label, row, over) => {
    await seed(PK, { ...row, last_error: 'an earlier failure' });
    const io = fakeIo(over);
    for (const minutes of [0, 5]) await runTimedSuspensionTick(env(), io, at(minutes));
    expect(await record()).toMatchObject({ status: 'lifted', last_error: null });
    expect(io.alert).not.toHaveBeenCalled();
  });

  // The newer suspension still holds the person, so a told end date the timer has not cleared stays.
  it('Phase 2, 409 and the relay lists it suspended too: the told end date stays', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 1, end_told: 1, lift_suspended_at: SA1 });
    let refused = false;
    const io = fakeIo({
      keycastActivate: async () => { refused = true; return KEYCAST_CONFLICT; },
      readSuspension: async () => (refused ? { suspended: true, reason: 'policy', suspendedAt: SA2 } : { suspended: false }),
    });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(await record()).toMatchObject({ status: 'lifted', end_told: 1 });
  });
});

// The restored message after a timer lift (Matt's decision, 2026-12-10): one that did not
// certainly go out (unconfirmed or failed) is resent once, on a later tick, after re-checking the
// account is still clear to restore; if the resend also does not go out, a person is alerted and
// the timer stops. A person may get the message twice: accepted.
describe('the restored message', () => {
  type Outcome = Awaited<ReturnType<SuspensionIo['notifyOutcome']>>;
  type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
  const at1: Read = { suspended: true, reason: 'policy', suspendedAt: SA1 };
  const noticeAlerts = (io: FakeIo) =>
    io.alert.mock.calls.map(c => String(c[0])).filter(t => t.includes('restored message(s) not confirmed'));
  const notice = async (pubkey = PK) => {
    const row = (await record(pubkey))!;
    return {
      restore_notice: row.restore_notice, restore_notice_attempts: row.restore_notice_attempts,
      restore_notice_at: row.restore_notice_at, restore_notice_alerted_at: row.restore_notice_alerted_at,
    };
  };

  it('a sent first message is recorded and never resent', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: async () => 'sent' });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 1, restore_notice_at: NOW.toISOString() });
    expect(await record()).toMatchObject({ status: 'lifted' });
    await runTimedSuspensionTick(env(), io, at(5));
    await runTimedSuspensionTick(env(), io, at(60));

    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(io.notifyOutcome.mock.calls[0]).toEqual([PK, 'ACCOUNT_RESTORED', 'Timed suspension ended']);
    expect(noticeAlerts(io)).toEqual([]);
  });

  it('a timeout is resent once on the next tick', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: inTurn<Outcome>('unknown', 'sent') });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await notice()).toMatchObject({ restore_notice: 'unconfirmed', restore_notice_attempts: 1 });
    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);

    await runTimedSuspensionTick(env(), io, at(5));
    expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2, restore_notice_at: at(5).toISOString() });
    expect(io.notifyOutcome).toHaveBeenCalledTimes(2);
    expect(io.notifyOutcome.mock.calls[1]).toEqual([PK, 'ACCOUNT_RESTORED', 'Timed suspension ended']);

    await runTimedSuspensionTick(env(), io, at(10));
    expect(io.notifyOutcome).toHaveBeenCalledTimes(2);
    expect(noticeAlerts(io)).toEqual([]);
  });

  it('a definite failure is resent once', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: inTurn<Outcome>('not_sent', 'sent') });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await notice()).toMatchObject({ restore_notice: 'failed', restore_notice_attempts: 1 });
    await runTimedSuspensionTick(env(), io, at(5));
    expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
    expect(io.notifyOutcome).toHaveBeenCalledTimes(2);
  });

  it('a Keycast step that fails still records the message, and Phase 2 never sends it', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: async () => 'sent', keycastActivate: async () => ({ success: false, error: '502' }) });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'keycast_pending', restore_notice: 'sent', restore_notice_attempts: 1 });
    io.keycastActivate.mockImplementation(async () => ({ success: true }));
    await runTimedSuspensionTick(env(), io, at(5));
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sent' });
    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
  });

  it('a refused Keycast activate (409) still records the message', async () => {
    await seed(PK);
    const io = fakeIo({
      notifyOutcome: async () => 'unknown',
      keycastActivate: async () => ({ success: false, status: 409, conflict: true, error: '409: status_mismatch: x' }),
      readKeycastStatus: inTurn<KeycastStatusRead>('suspended', 'active'),
    });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'unconfirmed', restore_notice_attempts: 1 });
  });

  it('a failed resend alerts once and stops', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: inTurn<Outcome>('unknown', 'unknown') });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(noticeAlerts(io)).toEqual([]);
    await runTimedSuspensionTick(env(), io, at(5));

    expect(await notice()).toMatchObject({
      restore_notice: 'unconfirmed', restore_notice_attempts: 2, restore_notice_alerted_at: at(5).toISOString(),
    });
    expect(noticeAlerts(io)).toEqual([
      ':envelope: [test] 1 restored message(s) not confirmed\n'
      + `• ${PK}: the restored message may not have arrived, even after the automatic resend. `
      + 'Check the Messages view first: it may be there. Confirm the account has no ban, suspension, or open age-review case '
      + 'before sending it by hand.',
    ]);

    await runTimedSuspensionTick(env(), io, at(10));
    await runTimedSuspensionTick(env(), io, at(60 * 30));
    expect(io.notifyOutcome).toHaveBeenCalledTimes(2);
    expect(noticeAlerts(io)).toHaveLength(1);
  });

  // The resend's certain failure says nothing about the first send, which may have arrived.
  it.each([['not_sent'], ['unknown']] as const)('a definite failure on the resend, after a first send that was %s, says to check the Messages view', async (first) => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: inTurn<Outcome>(first, 'not_sent') });

    await runTimedSuspensionTick(env(), io, NOW);
    await runTimedSuspensionTick(env(), io, at(5));

    expect(await notice()).toMatchObject({ restore_notice: 'failed', restore_notice_attempts: 2 });
    expect(noticeAlerts(io)[0]).toContain(
      `• ${PK}: the automatic resend of the restored message could not be sent. Check the Messages view first: an earlier one `
      + 'may be there. Confirm the account has no ban, suspension, or open age-review case before sending it by hand.');
  });

  it('an undelivered alert is not marked, and the next tick alerts again', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: inTurn<Outcome>('unknown', 'unknown'), alert: inTurn(false, true) });

    await runTimedSuspensionTick(env(), io, NOW);
    await runTimedSuspensionTick(env(), io, at(5));
    expect(noticeAlerts(io)).toHaveLength(1);
    expect((await notice()).restore_notice_alerted_at).toBeNull();

    await runTimedSuspensionTick(env(), io, at(10));
    expect(noticeAlerts(io)).toHaveLength(2);
    expect((await notice()).restore_notice_alerted_at).toBe(at(10).toISOString());
    expect(io.notifyOutcome).toHaveBeenCalledTimes(2);
  });

  it('re-suspended before the resend: no send', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: async () => 'unknown' });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await notice()).toMatchObject({ restore_notice: 'unconfirmed' });
    await reSuspend();
    await runTimedSuspensionTick(env(), io, at(5));

    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(await notice()).toEqual({
      restore_notice: null, restore_notice_attempts: 0, restore_notice_at: null, restore_notice_alerted_at: null,
    });
    expect(noticeAlerts(io)).toEqual([]);
  });

  it.each([
    ['banned', { readBan: async () => true as const }],
    ['under an open age-review case', { hasOpenAgeReviewCase: async () => true }],
    ['suspended again on the relay', { readSuspension: async () => ({ suspended: true as const, reason: 'policy', suspendedAt: SA2 }) }],
  ])('%s before the resend: withheld, no send, no alert', async (_label, change) => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: async () => 'unknown' });

    await runTimedSuspensionTick(env(), io, NOW);
    for (const [k, fn] of Object.entries(change)) (io as unknown as Record<string, ReturnType<typeof vi.fn>>)[k].mockImplementation(fn);
    await runTimedSuspensionTick(env(), io, at(5));
    await runTimedSuspensionTick(env(), io, at(60 * 30));

    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(await notice()).toMatchObject({ restore_notice: 'withheld', restore_notice_attempts: 1 });
    expect(noticeAlerts(io)).toEqual([]);
  });

  // Age review supersedes the suspension, so the message is dropped, not held until the case
  // closes: the age-review process runs to its own end. Dropped on purpose, so nobody is alerted.
  it('an age-review case open at the resend drops the message for good: no send and no alert, even after the case closes', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: async () => 'unknown' });

    await runTimedSuspensionTick(env(), io, NOW);
    io.hasOpenAgeReviewCase.mockImplementation(async () => true);
    await runTimedSuspensionTick(env(), io, at(5));
    expect(await notice()).toMatchObject({ restore_notice: 'withheld', restore_notice_attempts: 1 });
    io.hasOpenAgeReviewCase.mockImplementation(async () => false);
    // Inside the 24-hour window, when a waiting message would be resent, and past it, when a
    // person would be asked to send it.
    for (const minutes of [10, 60, 60 * 25]) await runTimedSuspensionTick(env(), io, at(minutes));

    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(await notice()).toMatchObject({ restore_notice: 'withheld', restore_notice_attempts: 1, restore_notice_alerted_at: null });
    expect(io.alert).not.toHaveBeenCalled();
  });

  // The relay reads clear, but a change made only in Keycast holds the account: telling the person
  // it is restored would be untrue. Dropped for good, like the re-check's other answers.
  it.each([['suspended'], ['banned']] as const)('%s in Keycast alone before the resend: withheld, no send, no alert', async (status) => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: async () => 'unknown' });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'unconfirmed' });
    io.readKeycastStatus.mockImplementation(async () => status);
    await runTimedSuspensionTick(env(), io, at(5));
    expect(await notice()).toMatchObject({ restore_notice: 'withheld', restore_notice_attempts: 1 });
    io.readKeycastStatus.mockImplementation(async () => 'active');
    for (const minutes of [10, 60 * 30]) await runTimedSuspensionTick(env(), io, at(minutes));

    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(io.alert).not.toHaveBeenCalled();
  });

  it.each([
    ['unreadable', async () => 'unknown' as const],
    ['a throw', async () => { throw new Error('keycast socket'); }],
    ['an answer it does not know', async () => 'paused' as unknown as KeycastStatusRead],
  ])('Keycast %s before the resend: no send and no write; resent once it reads active', async (_label, answer) => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: inTurn<Outcome>('unknown', 'sent') });

    await runTimedSuspensionTick(env(), io, NOW);
    const before = (await record())!;
    io.readKeycastStatus.mockImplementation(answer);
    await runTimedSuspensionTick(env(), io, at(5));
    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(await record()).toEqual(before);

    io.readKeycastStatus.mockImplementation(async () => 'active');
    await runTimedSuspensionTick(env(), io, at(10));
    expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
  });

  it('Keycast unreadable for the whole window: never resent, one alert', async () => {
    await seed(PK, { status: 'lifted', restore_notice: 'unconfirmed', restore_notice_attempts: 1, restore_notice_at: at(-5).toISOString() });
    const io = fakeIo({ readKeycastStatus: async () => 'unknown' });

    for (const minutes of [0, 60, 60 * 25, 60 * 26]) await runTimedSuspensionTick(env(), io, at(minutes));

    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(noticeAlerts(io)).toHaveLength(1);
  });

  // Phase 2 settling a keycast_pending row for a relay ban or a newer relay suspension must
  // withhold an unsent restored message in the same write, so Phase 3 cannot alert for it when
  // automatic lifting is off or the 24-hour window has passed.
  it.each([
    ['relay ban with lifting off', { autoLift: false, endTold: 0, ioOpts: { readBan: async () => true } }],
    ['re-suspend with Keycast active and lifting off', {
      autoLift: false, endTold: 1,
      ioOpts: { readKeycastStatus: async () => 'active' as const, readSuspension: async () => ({ suspended: true as const, reason: null, suspendedAt: NOW.toISOString() }) },
    }],
    ['re-suspend with Keycast suspended past the window', {
      autoLift: true, endTold: 0,
      ioOpts: { readKeycastStatus: async () => 'suspended' as const, readSuspension: async () => ({ suspended: true as const, reason: null, suspendedAt: NOW.toISOString() }) },
    }],
  ])('Phase 2 settle on %s withholds an unsent restored message with no Phase 3 alert', async (_label, c) => {
    await seed(PK, {
      status: 'keycast_pending', end_told: c.endTold,
      restore_notice: 'unconfirmed', restore_notice_attempts: 1, restore_notice_at: at(-60 * 25).toISOString(),
    });
    const io = fakeIo(c.ioOpts);

    await runTimedSuspensionTick(c.autoLift ? env() : envOff(), io, NOW);

    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'withheld', restore_notice_attempts: 1 });
    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(noticeAlerts(io)).toHaveLength(0);
  });

  // The same three settles leave a delivered message recorded as sent.
  it.each([
    ['relay ban', { autoLift: false, endTold: 0, ioOpts: { readBan: async () => true } }],
    ['re-suspend with Keycast active', {
      autoLift: false, endTold: 1,
      ioOpts: { readKeycastStatus: async () => 'active' as const, readSuspension: async () => ({ suspended: true as const, reason: null, suspendedAt: NOW.toISOString() }) },
    }],
    ['re-suspend with Keycast suspended', {
      autoLift: true, endTold: 0,
      ioOpts: { readKeycastStatus: async () => 'suspended' as const, readSuspension: async () => ({ suspended: true as const, reason: null, suspendedAt: NOW.toISOString() }) },
    }],
  ])('Phase 2 settle on %s preserves an already-sent restored message', async (_label, c) => {
    await seed(PK, {
      status: 'keycast_pending', end_told: c.endTold,
      restore_notice: 'sent', restore_notice_attempts: 1, restore_notice_at: at(-5).toISOString(),
    });
    const io = fakeIo(c.ioOpts);

    await runTimedSuspensionTick(c.autoLift ? env() : envOff(), io, NOW);

    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sent', restore_notice_attempts: 1 });
    expect(noticeAlerts(io)).toHaveLength(0);
  });

  // A self-custodied account has no Keycast login to hold back.
  it('no Keycast account: resent', async () => {
    await seed(PK, { status: 'lifted', restore_notice: 'unconfirmed', restore_notice_attempts: 1, restore_notice_at: at(-5).toISOString() });
    const io = fakeIo({ readKeycastStatus: async () => 'none' });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
  });

  // Keycast still reads suspended because the timer's own activate has not gone through, so the
  // message waits for it rather than being dropped.
  it('while the Keycast step is still failing the resend waits, and goes out once Keycast is restored', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: inTurn<Outcome>('unknown', 'sent'), keycastActivate: async () => ({ success: false, error: '502' }) });

    await runTimedSuspensionTick(env(), io, NOW);
    await runTimedSuspensionTick(env(), io, at(5));
    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(await record()).toMatchObject({ status: 'keycast_pending', restore_notice: 'unconfirmed', restore_notice_attempts: 1 });

    io.keycastActivate.mockImplementation(async () => ({ success: true }));
    await runTimedSuspensionTick(env(), io, at(10));
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sent', restore_notice_attempts: 2 });
    expect(io.notifyOutcome).toHaveBeenCalledTimes(2);
  });

  it('an unreadable re-check before the resend: no send, no write, retried next tick', async () => {
    await seed(PK);
    const io = fakeIo({ notifyOutcome: inTurn<Outcome>('unknown', 'sent') });

    await runTimedSuspensionTick(env(), io, NOW);
    io.readBan.mockImplementation(async () => 'unknown');
    const before = (await record())!;
    await runTimedSuspensionTick(env(), io, at(5));
    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(await record()).toEqual(before);

    io.readBan.mockImplementation(async () => false);
    await runTimedSuspensionTick(env(), io, at(10));
    expect(io.notifyOutcome).toHaveBeenCalledTimes(2);
    expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
  });

  describe('a sending claim a crashed tick left behind', () => {
    it('stale, after the first send: resent once', async () => {
      await seed(PK, { status: 'lifted', restore_notice: 'sending', restore_notice_attempts: 1, restore_notice_at: at(-20).toISOString() });
      const io = fakeIo({ notifyOutcome: async () => 'sent' });

      await runTimedSuspensionTick(env(), io, NOW);
      await runTimedSuspensionTick(env(), io, at(30));

      expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
      expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
    });

    it('stale, after the resend: no send, one alert', async () => {
      await seed(PK, { status: 'lifted', restore_notice: 'sending', restore_notice_attempts: 2, restore_notice_at: at(-20).toISOString() });
      const io = fakeIo();

      await runTimedSuspensionTick(env(), io, NOW);
      await runTimedSuspensionTick(env(), io, at(5));

      expect(io.notifyOutcome).not.toHaveBeenCalled();
      expect(noticeAlerts(io)).toHaveLength(1);
      expect(noticeAlerts(io)[0]).toContain(`• ${PK}: the restored message may not have arrived, even after the automatic resend.`);
    });

    it('not yet stale: no send, no alert', async () => {
      await seed(PK, { status: 'lifted', restore_notice: 'sending', restore_notice_attempts: 1, restore_notice_at: at(-5).toISOString() });
      const io = fakeIo();

      await runTimedSuspensionTick(env(), io, NOW);

      expect(io.notifyOutcome).not.toHaveBeenCalled();
      expect(noticeAlerts(io)).toEqual([]);
      expect(await notice()).toMatchObject({ restore_notice: 'sending', restore_notice_attempts: 1 });
    });
  });

  it.each([
    ['failed', 'the restored message could not be sent, and no automatic resend went out within 24 hours. '],
    ['unconfirmed', 'the restored message may not have arrived, and no automatic resend went out within 24 hours. '
      + 'Check the Messages view first: it may be there. '],
  ] as const)('the 24-hour cutoff on a message left %s: no resend, one alert', async (state, said) => {
    await seed(PK, { status: 'lifted', restore_notice: state, restore_notice_attempts: 1, restore_notice_at: at(-25 * 60).toISOString() });
    const io = fakeIo();

    await runTimedSuspensionTick(env(), io, NOW);
    await runTimedSuspensionTick(env(), io, at(5));

    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(noticeAlerts(io)).toHaveLength(1);
    expect(noticeAlerts(io)[0]).toContain(`• ${PK}: ${said}`
      + 'Confirm the account has no ban, suspension, or open age-review case before sending it by hand.');
  });

  // Off, the timer leaves Keycast suspended, so the person may have no login to read it with.
  it('automatic lifting off: no resend; the 24-hour alert hands the message to a person', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 1, restore_notice: 'unconfirmed', restore_notice_attempts: 1, restore_notice_at: at(-5).toISOString() });
    const io = fakeIo();

    await runTimedSuspensionTick(envOff(), io, NOW);
    await runTimedSuspensionTick(envOff(), io, at(60));
    expect(noticeAlerts(io)).toEqual([]);
    expect(await notice()).toMatchObject({ restore_notice: 'unconfirmed', restore_notice_attempts: 1 });
    await runTimedSuspensionTick(envOff(), io, at(25 * 60));

    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(noticeAlerts(io)).toHaveLength(1);
  });

  describe('many messages waiting', () => {
    const pks = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(2, '0').repeat(32));
    // Oldest first, a second apart, so the order the timer takes them in is the order listed.
    const waiting = async (keys: string[], over: Seed = {}) => {
      for (const [i, pk] of keys.entries()) {
        await seed(pk, {
          status: 'lifted', restore_notice: 'unconfirmed', restore_notice_attempts: 1,
          restore_notice_at: new Date(at(-10).getTime() + i * 1000).toISOString(), ...over,
        });
      }
    };
    const sentTo = (io: FakeIo) => io.notifyOutcome.mock.calls.map(c => c[0]);

    it('resends a batch per tick and the rest on the next', async () => {
      const keys = pks(TICK_BATCH + 2);
      await waiting(keys);
      const io = fakeIo();

      await runTimedSuspensionTick(env(), io, NOW);
      expect(sentTo(io)).toEqual(keys.slice(0, TICK_BATCH));
      await runTimedSuspensionTick(env(), io, at(5));

      expect(sentTo(io)).toEqual(keys);
    });

    it('a resend that times out ends the resends for that tick, leaving the rest untouched for the next', async () => {
      const keys = pks(4);
      await waiting(keys);
      const io = fakeIo({ notifyOutcome: inTurn<Outcome>('unknown', 'timed_out', 'sent') });
      const untouched = [await record(keys[2]), await record(keys[3])];

      await runTimedSuspensionTick(env(), io, NOW);
      // An answer that leaves the outcome unknown is no sign of a hang: only the timeout stops.
      expect(sentTo(io)).toEqual(keys.slice(0, 2));
      expect(await notice(keys[1])).toMatchObject({ restore_notice: 'unconfirmed', restore_notice_attempts: 2 });
      expect([await record(keys[2]), await record(keys[3])]).toEqual(untouched);

      await runTimedSuspensionTick(env(), io, at(5));
      expect(sentTo(io)).toEqual(keys);
      for (const pk of keys.slice(2)) expect(await notice(pk)).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
    });

    it('caps the alert at 50 lines plus "+N more", and marks only the rows it named', async () => {
      const keys = pks(52);
      await waiting(keys, { restore_notice_attempts: 2 });
      const io = fakeIo();

      await runTimedSuspensionTick(env(), io, NOW);
      const lines = noticeAlerts(io)[0].split('\n');
      expect(lines[0]).toBe(':envelope: [test] 52 restored message(s) not confirmed');
      expect(lines.filter(l => l.startsWith('• '))).toHaveLength(50);
      expect(lines[lines.length - 1]).toBe('+2 more');
      for (const pk of keys.slice(0, 50)) expect((await notice(pk)).restore_notice_alerted_at).toBe(NOW.toISOString());
      for (const pk of keys.slice(50)) expect((await notice(pk)).restore_notice_alerted_at).toBeNull();

      await runTimedSuspensionTick(env(), io, at(5));
      expect(noticeAlerts(io)).toHaveLength(2);
      expect(noticeAlerts(io)[1].split('\n').slice(1).map(l => l.slice(2, 66))).toEqual(keys.slice(50));
    });
  });

  it('only lifted and keycast_pending rows are resent', async () => {
    for (const [pk, status] of [[PK, 'cancelled_unsuspend'], [PK2, 'already_lifted']] as const) {
      await seed(pk, { status, restore_notice: 'failed', restore_notice_attempts: 1, restore_notice_at: at(-20).toISOString() });
    }
    const io = fakeIo();

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(noticeAlerts(io)).toEqual([]);
  });

  // The claim rides in the write that records the landed relay lift, so from that write on the
  // message is always on record, whatever stops the tick before the send.
  it('the message is claimed in the same write that records the landed lift', async () => {
    await seed(PK);
    let atRecheck: SuspensionRecord | null = null;
    const io = fakeIo({ readBan: inTurn<boolean | 'unknown'>(false, async () => { atRecheck = await record(); return false; }) });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(atRecheck).toMatchObject({
      status: 'keycast_pending', restore_notice: 'sending', restore_notice_attempts: 1, restore_notice_at: NOW.toISOString(),
    });
    expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 1 });
  });

  it('a database error at the re-check before the send: the message goes out once its claim is stale', async () => {
    await seed(PK);
    const io = fakeIo();
    const { db, failed } = failingOnce(sql => sql === 'SELECT * FROM timed_suspensions WHERE pubkey = ?');

    await runTimedSuspensionTick({ ...env(), DB: db }, io, NOW);
    expect(failed()).toBe(true);
    expect(io.notifyOutcome).not.toHaveBeenCalled();
    await runTimedSuspensionTick(env(), io, at(5));
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sending' });
    await runTimedSuspensionTick(env(), io, at(20));
    await runTimedSuspensionTick(env(), io, at(60));

    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
  });

  it('an overlapping tick that settles the row before the send: the message goes out once its claim is stale', async () => {
    await seed(PK);
    const overlapping = fakeIo();
    const io = fakeIo({
      readBan: inTurn<boolean | 'unknown'>(false, async () => { await runTimedSuspensionTick(env(), overlapping, at(5)); return false; }),
    });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sending' });
    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(overlapping.notifyOutcome).not.toHaveBeenCalled();
    await runTimedSuspensionTick(env(), io, at(20));
    await runTimedSuspensionTick(env(), io, at(60));

    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
  });

  // The re-check held the first send back, and a person was asked to send it by hand when there is
  // anything to send. The timer never sends it later, even once the account reads clear.
  it.each([
    ['a ban', { readBan: inTurn<boolean | 'unknown'>(false, true, false) }],
    ['an unreadable ban list', { readBan: inTurn<boolean | 'unknown'>(false, 'unknown', false) }],
    ['an open age-review case', { hasOpenAgeReviewCase: inTurn<boolean>(false, true, false) }],
    ['an unreadable age-review check', { hasOpenAgeReviewCase: inTurn<boolean>(false, async () => { throw new Error('d1 down'); }, false) }],
    ['a newer suspension', {
      readSuspension: inTurn<Read>(at1, { suspended: true, reason: 'policy', suspendedAt: SA2 }, { suspended: false }),
    }],
    ['an unreadable suspended list', { readSuspension: inTurn<Read | 'unknown'>(at1, 'unknown', { suspended: false }) }],
  ])('held back by %s before the first send: withheld, and never sent later', async (_label, change) => {
    await seed(PK);
    const io = fakeIo(change);

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await notice()).toMatchObject({ restore_notice: 'withheld', restore_notice_attempts: 1 });
    for (const minutes of [5, 20, 60, 60 * 30]) await runTimedSuspensionTick(env(), io, at(minutes));

    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'withheld' });
    expect(noticeAlerts(io)).toEqual([]);
  });

  // A ban in Keycast alone (a half-done ban or unban): the relay ban list the resend re-checks does
  // not show it.
  it('Keycast banned when Phase 2 settles the lift: an unconfirmed message is withheld, not resent', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 1, restore_notice: 'unconfirmed', restore_notice_attempts: 1, restore_notice_at: at(-5).toISOString() });
    const io = fakeIo({ readKeycastStatus: async () => 'banned' });

    await runTimedSuspensionTick(env(), io, NOW);
    await runTimedSuspensionTick(env(), io, at(5));

    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'withheld' });
  });

  describe('a send still in flight while another tick works on the same account', () => {
    const RESEND_CLAIM = /^UPDATE timed_suspensions SET restore_notice = \?, restore_notice_attempts = \?/;

    it('a sent answer is recorded after the other tick settled the row, so there is no second message', async () => {
      await seed(PK);
      const first = heldSend<Outcome>();
      const io = fakeIo({ notifyOutcome: first.send });
      const later = fakeIo();

      const tick = runTimedSuspensionTick(env(), io, NOW);
      await first.started;
      await runTimedSuspensionTick(env(), later, at(5));
      expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sending' });
      first.answer('sent');
      await tick;
      await runTimedSuspensionTick(env(), later, at(20));

      expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sent', restore_notice_attempts: 1 });
      expect(later.notifyOutcome).not.toHaveBeenCalled();
    });

    it('an answer for an earlier suspension is not recorded on a newer one\'s message', async () => {
      await seed(PK);
      const first = heldSend<Outcome>();
      const tick = runTimedSuspensionTick(env(), fakeIo({ notifyOutcome: first.send }), NOW);
      await first.started;
      // Suspended again, and that suspension's own lift has now claimed its own first message.
      await reSuspend();
      await DB.prepare(`UPDATE timed_suspensions SET status = 'keycast_pending', restore_notice = 'sending',
        restore_notice_attempts = 1, restore_notice_at = ? WHERE pubkey = ?`).bind(NOW.toISOString(), PK).run();
      const before = await record();
      first.answer('sent');
      await tick;

      expect(await record()).toEqual(before);
    });

    it('a late answer to the first send is not recorded on the resend', async () => {
      await seed(PK);
      const [first, second] = [heldSend<Outcome>(), heldSend<Outcome>()];
      const tick = runTimedSuspensionTick(env(), fakeIo({ notifyOutcome: first.send }), NOW);
      await first.started;
      const resend = runTimedSuspensionTick(env(), fakeIo({ notifyOutcome: second.send }), at(20));
      await second.started;
      first.answer('not_sent');
      await tick;
      expect(await notice()).toMatchObject({ restore_notice: 'sending', restore_notice_attempts: 2 });
      second.answer('sent');
      await resend;

      expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
    });

    it('an unconfirmed answer does not reopen a message another tick has withheld', async () => {
      await seed(PK);
      const first = heldSend<Outcome>();
      const tick = runTimedSuspensionTick(env(), fakeIo({ notifyOutcome: first.send }), NOW);
      await first.started;
      const refused = { success: false, status: 409, conflict: true, error: '409: status_mismatch: x' };
      await runTimedSuspensionTick(env(), fakeIo({ keycastActivate: async () => refused }), at(5));
      expect(await notice()).toMatchObject({ restore_notice: 'withheld' });
      first.answer('unknown');
      await tick;

      expect(await notice()).toMatchObject({ restore_notice: 'withheld', restore_notice_attempts: 1 });
    });

    it('the first send\'s answer landing between the resend\'s re-check and its claim: no second message', async () => {
      await seed(PK);
      const first = heldSend<Outcome>();
      const tick = runTimedSuspensionTick(env(), fakeIo({ notifyOutcome: first.send }), NOW);
      await first.started;
      await runTimedSuspensionTick(env(), fakeIo(), at(5));
      const later = fakeIo();
      const db = runningBefore(sql => RESEND_CLAIM.test(sql), async () => { first.answer('sent'); await tick; });

      await runTimedSuspensionTick({ ...env(), DB: db }, later, at(20));

      expect(later.notifyOutcome).not.toHaveBeenCalled();
      expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 1 });
    });

    it('two ticks reach the same resend: only the one that claims it sends', async () => {
      await seed(PK, { status: 'lifted', restore_notice: 'unconfirmed', restore_notice_attempts: 1, restore_notice_at: at(-5).toISOString() });
      const [io, overlapping] = [fakeIo(), fakeIo()];
      const db = runningBefore(sql => RESEND_CLAIM.test(sql), () => runTimedSuspensionTick(env(), overlapping, NOW));

      await runTimedSuspensionTick({ ...env(), DB: db }, io, NOW);

      expect(overlapping.notifyOutcome).toHaveBeenCalledTimes(1);
      expect(io.notifyOutcome).not.toHaveBeenCalled();
      expect(await notice()).toMatchObject({ restore_notice: 'sent', restore_notice_attempts: 2 });
    });

    it('suspended again between the resend\'s re-check and its claim: no send', async () => {
      await seed(PK, { status: 'lifted', restore_notice: 'unconfirmed', restore_notice_attempts: 1, restore_notice_at: at(-5).toISOString() });
      const io = fakeIo();

      await runTimedSuspensionTick({ ...env(), DB: runningBefore(sql => RESEND_CLAIM.test(sql), reSuspend) }, io, NOW);

      expect(io.notifyOutcome).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'active', restore_notice: null, restore_notice_attempts: 0 });
    });
  });

  it('a sent answer is recorded even when the write that settles the lift fails', async () => {
    await seed(PK);
    const io = fakeIo();
    const { db, failed } = failingOnce(sql => /^UPDATE timed_suspensions SET status = \?, end_told = \?, restore_notice = \?/.test(sql));

    await runTimedSuspensionTick({ ...env(), DB: db }, io, NOW);
    expect(failed()).toBe(true);
    for (const minutes of [5, 20, 60]) await runTimedSuspensionTick(env(), io, at(minutes));

    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sent', restore_notice_attempts: 1 });
  });

  // With the landed lift itself unrecorded there is no claim and no send. The row is still
  // 'lifting', so its message certainly never went out: Phase 0 records that, and the message gets
  // its one automatic send once Keycast is restored.
  const lost = () => seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: SA1 });
  const landed = async (): Promise<Read> => ({ suspended: false });
  it('when the landed lift cannot be recorded, the recovery sends the message, once', async () => {
    await seed(PK);
    const io = fakeIo();
    const { db, failed } = failingOnce(sql => /^UPDATE timed_suspensions SET status = \?, attempts = \?.*restore_notice = \?/.test(sql));

    await runTimedSuspensionTick({ ...env(), DB: db }, io, NOW);
    expect(failed()).toBe(true);
    expect(await record()).toMatchObject({ status: 'lifting', restore_notice: null });
    expect(io.notifyOutcome).not.toHaveBeenCalled();
    io.readSuspension.mockImplementation(landed);
    for (const minutes of [20, 25, 60 * 30]) await runTimedSuspensionTick(env(), io, at(minutes));

    expect(io.notifyOutcome.mock.calls).toEqual([[PK, 'ACCOUNT_RESTORED', 'Timed suspension ended']]);
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'sent', restore_notice_attempts: 2 });
    // Sent in the same tick, before the alert goes out: the line must not say it was not sent, nor
    // invite a second one by hand.
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(String(io.alert.mock.calls[0][0]).split('\n')[1]).toBe(
      `• ${PK}: keycast step, stale lift claim recovered; the relay lift had landed. `
      + 'The timer sends the restored message once, when the account reads clear. '
      + 'Do not send it by hand unless a later alert asks for that.');
  });

  it('a recovered lift whose one send fails alerts a person', async () => {
    await lost();
    const io = fakeIo({ readSuspension: landed, notifyOutcome: async () => 'not_sent' });

    for (const minutes of [0, 5, 60 * 30]) await runTimedSuspensionTick(env(), io, at(minutes));

    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
    expect(noticeAlerts(io)).toHaveLength(1);
  });

  it('a recovered lift whose Keycast step fails sends nothing until Keycast is restored', async () => {
    await lost();
    const io = fakeIo({ readSuspension: landed, keycastActivate: async () => ({ success: false, error: '502' }) });

    await runTimedSuspensionTick(env(), io, NOW);
    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'keycast_pending', restore_notice: 'failed', restore_notice_attempts: 1 });
    io.keycastActivate.mockImplementation(async () => ({ success: true }));
    await runTimedSuspensionTick(env(), io, at(5));
    expect(io.notifyOutcome).toHaveBeenCalledTimes(1);
  });

  // Still suspended when Phase 0 looks: the lift never landed, so there is no message to record.
  it('a stale claim found still suspended records and sends no message', async () => {
    await lost();
    // The open case holds Phase 1, so this shows only the recovery.
    const io = fakeIo({ readSuspension: async () => at1, hasOpenAgeReviewCase: async () => true });

    for (const minutes of [0, 5, 60 * 30]) await runTimedSuspensionTick(env(), io, at(minutes));

    expect(await notice()).toEqual({
      restore_notice: null, restore_notice_attempts: 0, restore_notice_at: null, restore_notice_alerted_at: null,
    });
    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(noticeAlerts(io)).toEqual([]);
  });

  it.each([
    ['suspended again on the relay', { readSuspension: inTurn<Read>({ suspended: false }, { suspended: true, reason: 'policy', suspendedAt: SA2 }) }],
    ['banned', { readSuspension: landed, readBan: async () => true }],
    ['suspended again in Keycast', {
      readSuspension: landed, keycastActivate: async () => ({ success: false, status: 409, conflict: true, error: '409: status_mismatch: x' }),
    }],
  ] as Array<[string, Partial<SuspensionIo>]>)('a recovered lift on an account %s since sends no message', async (_label, change) => {
    await lost();
    const io = fakeIo(change);

    for (const minutes of [0, 5, 60 * 30]) await runTimedSuspensionTick(env(), io, at(minutes));

    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'lifted', restore_notice: 'withheld' });
    expect(noticeAlerts(io)).toEqual([]);
  });

  // A moderator's re-suspend landing after the re-check and before the send: their record stands.
  it('re-suspended between the re-check and the send: nothing is sent and Keycast is left alone', async () => {
    await seed(PK);
    const reSuspendAtClear = runningBefore(sql => /SET end_told = 0 WHERE pubkey = \? AND set_at = \?/.test(sql), reSuspend);
    const io = fakeIo();

    await runTimedSuspensionTick({ ...env(), DB: reSuspendAtClear }, io, NOW);

    expect(io.notifyOutcome).not.toHaveBeenCalled();
    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'active', restore_notice: null });
  });
});

describe('recovery and alerts', () => {
  it('recovers a stale lifting claim that is still suspended back to active', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString() });
    // Hold the row in Phase 1 so this test sees only the recovery.
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect((await record())).toMatchObject({ status: 'active', claimed_at: null });
    expect(summary.recovered).toBe(1);
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(io.alert.mock.calls[0][0]).toContain(PK);
  });

  it('a stale claim still suspended at the same suspended_at returns to active with the target kept', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: SA1 });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'active', claimed_at: null, lift_suspended_at: SA1 });
    expect(summary.recovered).toBe(1);
    expect(summary.alreadyLifted).toBe(0);
  });

  it('a stale claim suspended at a newer suspended_at closes already_lifted with an event line and no lift', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: SA2 }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'already_lifted', claimed_at: null, lift_suspended_at: SA1 });
    expect(summary.recovered).toBe(1);
    expect(summary.alreadyLifted).toBe(1);
    expect(await decisions()).toEqual([{
      action: 'cancel_suspension_timer', reason: 'Suspension was replaced by a newer one; the timer did not lift the newer one',
      moderator_pubkey: null,
    }]);
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(io.alert.mock.calls[0][0]).toContain(PK);
    expect(io.alert.mock.calls[0][0]).toContain(
      `• ${PK}: relay step, stale lift claim closed; the suspension it targeted was replaced by a newer one, which was left in place`);
    // The timer cannot know its own lift did not land first (F4), so the line does not say so.
    expect(io.alert.mock.calls[0][0]).not.toContain('nothing was lifted');
  });

  // An earlier suspended_at than the target (a list read still catching up), or one that is not
  // a time, is no replacement: the claim returns to active with its target kept, as a counted
  // failure, so repeated reads like it reach the usual alert.
  it.each([
    ['an earlier suspended_at', SA0, `suspended_at ${SA0}, earlier than the lift target ${SA1}`],
    ['a suspended_at that is not a time', 'yesterday', 'not a valid time (yesterday)'],
  ])('a stale claim whose fresh read lists %s returns to active as a counted failure, target kept', async (_label, listed, why) => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: SA1 });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true,
      readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: listed }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', claimed_at: null, attempts: 1, lift_suspended_at: SA1 });
    expect(row.last_error).toContain(why);
    expect(summary).toMatchObject({ failed: 1, alreadyLifted: 0, recovered: 0 });
    expect(await decisions()).toEqual([]);
  });

  it('a stale claim whose fresh read spells the target\'s time differently returns to active, target kept', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: SA1 });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true,
      readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: SA1_SPELLED }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'active', claimed_at: null, attempts: 0, lift_suspended_at: SA1 });
    expect(summary).toMatchObject({ recovered: 1, alreadyLifted: 0, failed: 0 });
    expect(await decisions()).toEqual([]);
  });

  it('a stale claim with no target and a malformed read returns to active with no target stored', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString() });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true,
      readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: '2026-11-30T24:00:00.000Z' }) });

    await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'active', claimed_at: null, lift_suspended_at: null });
  });

  it.each([SA1, null])('an invalid stale claim target counts as a failure when the relay lists %s', async (listed) => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: 'garbage' });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true,
      readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: listed }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', attempts: 1, claimed_at: null, lift_suspended_at: 'garbage' });
    expect(row.last_error).toContain('stored lift target garbage is not a valid time');
    expect(summary).toMatchObject({ failed: 1, recovered: 0, alreadyLifted: 0 });
  });

  // A stored target that is not a valid time, on an account no longer suspended: the repair call
  // could only be refused, so it is not sent. Retrying could never succeed, and neither Change end
  // date nor Unsuspend is accepted for an account the relay no longer suspends, so the timer closes
  // as not suspended, with the alert asking a person to check Keycast and the restored message.
  const NOT_SUSPENDED_ALERT = 'the relay no longer lists the suspension the timer had tried to lift';
  // No restore-repair note: the relay refuses a conditional lift with a target that is not a valid
  // time, so no lift of the timer's can have landed, and there is nothing of its to repair.
  it.each([true, false])('an invalid stale claim target closes with the manual check alert (auto-lift %s)', async (autoLift) => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: 'garbage' });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true, readSuspension: async () => ({ suspended: false }) });

    const summary = await runTimedSuspensionTick(autoLift ? env() : envOff(), io, NOW);

    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'already_lifted', claimed_at: null, attempts: 0 });
    expect(await decisions()).toEqual([
      { action: 'cancel_suspension_timer', reason: 'Account was no longer suspended', moderator_pubkey: null },
    ]);
    expect(summary).toMatchObject({ failed: 0, alreadyLifted: 1 });
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(io.alert.mock.calls[0][0]).toContain(NOT_SUSPENDED_ALERT);
    expect(io.alert.mock.calls[0][0]).not.toContain('restore repair');
  });

  it.each([SENT_EARLIER, null])('an invalid active target closes with the manual check alert (sent at %s)', async (sentAt) => {
    await seed(PK, { attempts: 1, lift_suspended_at: 'garbage', lift_sent_at: sentAt });
    const io = fakeIo({ readSuspension: async () => ({ suspended: false }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect((await record())!.status).toBe('already_lifted');
    expect(summary).toMatchObject({ failed: 0, alreadyLifted: 1 });
    expect(io.alert.mock.calls[0][0]).toContain(NOT_SUSPENDED_ALERT);
    expect(io.alert.mock.calls[0][0]).not.toContain('restore repair');
  });

  // An age-review suspension: Change end date refuses it, so its invalid-target failure never says
  // to set the end date again. It is handled from the Age Review flow, not by the timer.
  // The stale claim holds Phase 1 (an open case) so the row shows only Phase 0's failure.
  it.each([
    ['a due row', { attempts: 1, lift_suspended_at: 'garbage' }, false],
    ['a stale claim', { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: 'garbage' }, true],
  ] as const)('an invalid target on an age_review suspension (%s) fails without the end-date advice', async (_label, s, hold) => {
    await seed(PK, s);
    const io = fakeIo({ hasOpenAgeReviewCase: async () => hold,
      readSuspension: async () => ({ suspended: true, reason: 'age_review', suspendedAt: SA1 }) });

    await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    const row = (await record())!;
    expect(row).toMatchObject({ status: 'active', claimed_at: null, lift_suspended_at: 'garbage' });
    expect(row.last_error).toContain('stored lift target garbage is not a valid time');
    expect(row.last_error).toContain('handled from the Age Review flow, not by the timer');
    expect(row.last_error).not.toContain('set the end date again');
  });

  it('a stale claim with no target returns to active targeting the value it read', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString() });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true,
      readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: SA1 }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(await record()).toMatchObject({ status: 'active', claimed_at: null, lift_suspended_at: SA1 });
    expect(summary.recovered).toBe(1);
  });

  it('a stale claim with no target does not take a suspension newer than the record as its target', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString() });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true,
      readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: SA2 }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(await record()).toMatchObject({ status: 'active', claimed_at: null, lift_suspended_at: null });
    expect(summary.recovered).toBe(1);
  });

  it('a stale claim whose fresh read has no suspended_at keeps the stored target and is not closed as replaced', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: SA1 });
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true,
      readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: null }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expectNoLift(io);
    expect(await record()).toMatchObject({ status: 'active', claimed_at: null, lift_suspended_at: SA1 });
    expect(summary.recovered).toBe(1);
    expect(summary.alreadyLifted).toBe(0);
    expect(await decisions()).toEqual([]);
  });

  it('recovers a stale lifting claim whose lift landed to the Keycast step, sends the message and says so', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString() });
    const io = fakeIo({ readSuspension: async () => ({ suspended: false }) });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect(io.relayUnsuspendIf).not.toHaveBeenCalled();
    expect(io.notify).toHaveBeenCalledTimes(1);
    // Phase 2 finishes the Keycast step in the same tick.
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect((await record())!.status).toBe('lifted');
    expect(summary.recovered).toBe(1);
    expect(io.alert).toHaveBeenCalledTimes(1);
    const text = io.alert.mock.calls[0][0] as string;
    expect(text).toContain(PK);
    expect(text).toContain('The timer sends the restored message once');
    expect(await decisions()).toEqual([{
      action: 'auto_unsuspend_user',
      reason: 'Timed suspension ended (recovered; restored message may not have gone out)',
      moderator_pubkey: null,
    }]);
    expect(await humanReviewed()).toBe(0);
  });

  it('leaves a fresh lifting claim alone', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-14).toISOString() });
    const io = fakeIo();

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.readSuspension).not.toHaveBeenCalled();
    expect((await record())).toMatchObject({ status: 'lifting', version: 1 });
  });

  it('a stale claim on an unreadable suspended list counts an attempt and stays lifting', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString() });
    const io = fakeIo({ readSuspension: async () => 'unknown' });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect((await record())).toMatchObject({ status: 'lifting', attempts: 1 });
    expect(summary.recovered).toBe(0);
    expect(io.alert).not.toHaveBeenCalled();
  });

  it('alerts once at 3 attempts, not again within 12 hours, again after', async () => {
    await seed(PK, { attempts: 1 });
    const io = fakeIo({ readBan: async () => 'unknown' });

    await runTimedSuspensionTick(env(), io, NOW); // attempts 2
    expect(io.alert).not.toHaveBeenCalled();

    await runTimedSuspensionTick(env(), io, at(5)); // attempts 3
    expect(io.alert).toHaveBeenCalledTimes(1);
    const text = io.alert.mock.calls[0][0] as string;
    expect(text.split('\n')[0]).toBe(':rotating_light: [test] 1 timed suspension(s) not lifting');
    expect(text.split('\n')[1]).toMatch(new RegExp(`^• ${PK}: relay step, 3 attempts, last error: .+`));
    expect((await record())!.last_alerted_at).toBe(at(5).toISOString());

    await runTimedSuspensionTick(env(), io, at(65)); // attempts 4, inside 12 hours
    expect(io.alert).toHaveBeenCalledTimes(1);

    await runTimedSuspensionTick(env(), io, at(5 + 12 * 60 + 1)); // attempts 5, past 12 hours
    expect(io.alert).toHaveBeenCalledTimes(2);
  });

  it('names the Keycast step for a stuck keycast_pending row and cuts the error at 200 characters', async () => {
    await seed(PK, { status: 'keycast_pending', attempts: 2 });
    const io = fakeIo({ keycastActivate: async () => ({ success: false, error: 'x'.repeat(500) }) });

    await runTimedSuspensionTick(env(), io, NOW);

    const line = (io.alert.mock.calls[0][0] as string).split('\n')[1];
    expect(line.startsWith(`• ${PK}: keycast step, 3 attempts, last error: `)).toBe(true);
    const error = line.slice(`• ${PK}: keycast step, 3 attempts, last error: `.length);
    expect(error.length).toBeLessThanOrEqual(200);
  });

  it('caps the alert at 50 lines plus "+N more", and marks only the rows it named', async () => {
    // Fresh 'lifting' claims: no phase acts on them, so only the alert phase sees them.
    const pks = Array.from({ length: 52 }, (_, i) => i.toString(16).padStart(2, '0').repeat(32));
    for (const pk of pks) await seed(pk, { status: 'lifting', claimed_at: at(-1).toISOString(), attempts: 3 });
    const io = fakeIo();

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.alert).toHaveBeenCalledTimes(1);
    const lines = (io.alert.mock.calls[0][0] as string).split('\n');
    expect(lines[0]).toBe(':rotating_light: [test] 52 timed suspension(s) not lifting');
    expect(lines.filter(l => l.startsWith('• '))).toHaveLength(50);
    expect(lines[lines.length - 1]).toBe('+2 more');
    const marked = await DB.prepare('SELECT COUNT(*) AS n FROM timed_suspensions WHERE last_alerted_at IS NOT NULL')
      .first<{ n: number }>();
    expect(marked!.n).toBe(50);
  });

  it('logs every line, uncapped, when the alert is not delivered', async () => {
    const pks = Array.from({ length: 52 }, (_, i) => i.toString(16).padStart(2, '0').repeat(32));
    for (const pk of pks) await seed(pk, { status: 'lifting', claimed_at: at(-1).toISOString(), attempts: 3 });
    const io = fakeIo({ alert: async () => false });

    await runTimedSuspensionTick(env(), io, NOW);

    const logged = vi.mocked(console.error).mock.calls.map(c => c.join(' ')).join('\n');
    for (const pk of pks) expect(logged).toContain(`• ${pk}: `);
    expect(logged).not.toContain('+2 more');
  });

  it('does not mark alerted when the alert fails, and leaves a trace in the log', async () => {
    await seed(PK, { attempts: 2 });
    const io = fakeIo({ readBan: async () => 'unknown', alert: async () => false });

    await runTimedSuspensionTick(env(), io, NOW);

    expect(io.alert).toHaveBeenCalledTimes(1);
    expect((await record())!.last_alerted_at).toBeNull();
    const logged = vi.mocked(console.error).mock.calls.map(c => c.join(' ')).join('\n');
    expect(logged).toContain('timed suspension(s) not lifting');
    expect(logged).toContain(PK);

    // Unmarked, so the next tick tries again.
    await runTimedSuspensionTick(env(), io, at(5));
    expect(io.alert).toHaveBeenCalledTimes(2);
  });
});

describe('isolation', () => {
  it('one row throwing does not stop the next row', async () => {
    await seed(PK, { ends_at: '2026-11-20T13:00:00.000Z' });
    await seed(PK2, { ends_at: ONE_MIN_AGO });
    // readSuspension, not readBan: the ban and Keycast reads turn a throw into 'unknown', so
    // only an unguarded call reaches the per-row catch this test is about.
    const io = fakeIo({
      readSuspension: async (pubkey: string) => {
        if (pubkey === PK) throw new Error('boom');
        return relayFollowsRecord(pubkey);
      },
    });

    const summary = await runTimedSuspensionTick(env(), io, NOW);

    expect((await record(PK))).toMatchObject({ status: 'active', attempts: 1 });
    expect((await record(PK))!.last_error).toContain('boom');
    expect((await record(PK2))!.status).toBe('lifted');
    expect(io.relayUnsuspendIf.mock.calls).toEqual([[PK2, SA1]]);
    expect(summary).toMatchObject({ lifted: 1, failed: 1 });
  });
});

// The io the cron builds (tickSuspensionIo), over the fake relay and Keycast, with short limits.
describe('a hung outside call', () => {
  const PK3 = '1a'.repeat(32);
  const ALL = [PK, PK2, PK3];
  const LIMITS = { noticeMs: 50, keycastWriteMs: 50 };
  const hang = () => new Promise<never>(() => {});

  // keycastWrite: 'hangs' never reaches Keycast; 'lands' is applied there but never answers; a
  // promise is a request already sent that Keycast acts on only once the promise resolves.
  async function setup(keycastWrite: () => 'answers' | 'hangs' | 'lands' | Promise<void>, notify: () => Promise<boolean>) {
    for (const pk of ALL) await seed(pk);
    const fake = managementFake({
      ...emptyManagementState(),
      suspended: new Map(ALL.map(pk => [pk, suspension('policy', SA1)])),
      keycast: new Map(ALL.map(pk => [pk, 'suspended'])),
    });
    const answer = fake.spy.getMockImplementation()!;
    const attemptedPuts: string[] = [];
    fake.spy.mockImplementation(async (input, init) => {
      if (init?.method !== 'PUT') return answer(input, init);
      attemptedPuts.push(String(init.body));
      const mode = keycastWrite();
      if (mode === 'hangs') return hang();
      if (mode instanceof Promise) {
        await mode;
        // Already sent, so the caller's abort no longer stops it.
        return answer(input, { ...init, signal: null });
      }
      const res = await answer(input, init);
      return mode === 'lands' ? hang() : res;
    });
    const notified: string[] = [];
    const live = {
      RELAY_URL: 'wss://relay.example', NOSTR_NSEC: 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5',
      KEYCAST_URL: 'https://login.example', KEYCAST_SERVICE_TOKEN: 'keycast-token', DB,
    } as unknown as Parameters<typeof liveSuspensionIo>[0];
    const io = tickSuspensionIo(live, async (_signal, pk) => {
      notified.push(pk);
      return (await notify()) ? 'sent' : 'not_sent';
    }, LIMITS);
    return { fake, io, notified, attemptedPuts };
  }

  // A timed-out message may have gone out, so it is resent once (a person may get it twice:
  // accepted), and after that a person is asked to check. One hung resend per tick, so the tick
  // is not held up for every account in turn.
  it('a message service that never answers: every account is lifted, each sent at most twice, one resend per tick, then a person is asked', async () => {
    const { fake, io, notified, attemptedPuts } = await setup(() => 'answers', hang);
    const alerts: string[] = [];
    io.alert = async (text) => { alerts.push(text); return true; };

    expect(await runTimedSuspensionTick(env(), io, NOW)).toMatchObject({ lifted: 3, failed: 0 });
    expect(notified).toHaveLength(3);
    for (const [i, minutes] of [5, 10, 15].entries()) {
      await runTimedSuspensionTick(env(), io, at(minutes));
      expect(notified).toHaveLength(4 + i);
    }
    await runTimedSuspensionTick(env(), io, at(60));

    expect(fake.state.suspended.size).toBe(0);
    for (const pk of ALL) {
      expect(await record(pk)).toMatchObject({ status: 'lifted', restore_notice: 'unconfirmed', restore_notice_attempts: 2 });
      expect(fake.state.keycast.get(pk)).toBe('active');
    }
    expect([...notified].sort()).toEqual([...ALL, ...ALL].sort());
    expect(attemptedPuts).toHaveLength(3);
    const noticeAlerts = alerts.filter(t => t.includes('restored message(s) not confirmed'));
    expect(noticeAlerts).toHaveLength(3);
    for (const pk of ALL) expect(noticeAlerts.filter(t => t.includes(pk))).toHaveLength(1);
  });

  it('a Keycast write that never answers: every relay lift lands, and the next tick retries Keycast conditionally, with no second message', async () => {
    let mode: 'answers' | 'hangs' = 'hangs';
    const { fake, io, notified, attemptedPuts } = await setup(() => mode, async () => true);

    expect(await runTimedSuspensionTick(env(), io, NOW)).toMatchObject({ lifted: 3, failed: 3 });
    expect(fake.state.suspended.size).toBe(0);
    for (const pk of ALL) expect(await record(pk)).toMatchObject({ status: 'keycast_pending', attempts: 1 });

    // Still hanging: the retry phase reaches every account too, and says why it failed.
    expect(await runTimedSuspensionTick(env(), io, at(5))).toMatchObject({ failed: 3 });
    expect((await record(PK3))!.last_error).toContain('timed out');

    mode = 'answers';
    expect(await runTimedSuspensionTick(env(), io, at(10))).toMatchObject({ keycastSettled: 3, failed: 0 });
    for (const pk of ALL) expect(await record(pk)).toMatchObject({ status: 'lifted' });
    expect([...notified].sort()).toEqual([...ALL].sort());
    expect(attemptedPuts).toHaveLength(9);
    expect(new Set(attemptedPuts)).toEqual(new Set([JSON.stringify({ status: 'active', expected_status: 'suspended' })]));
  });

  it('a Keycast write that landed but never answered: the next tick sees it and settles without writing again', async () => {
    const { fake, io, notified, attemptedPuts } = await setup(() => 'lands', async () => true);

    await runTimedSuspensionTick(env(), io, NOW);
    for (const pk of ALL) expect(await record(pk)).toMatchObject({ status: 'keycast_pending' });
    expect(await runTimedSuspensionTick(env(), io, at(5))).toMatchObject({ keycastSettled: 3, failed: 0 });

    for (const pk of ALL) expect(fake.state.keycast.get(pk)).toBe('active');
    expect(attemptedPuts).toHaveLength(3);
    expect(notified).toHaveLength(3);
  });

  it('a moderator bans the account in Keycast after a write timed out: the ban stands', async () => {
    let mode: 'answers' | 'hangs' = 'hangs';
    const { fake, io } = await setup(() => mode, async () => true);

    await runTimedSuspensionTick(env(), io, NOW);
    fake.state.keycast.set(PK, 'banned');
    mode = 'answers';
    await runTimedSuspensionTick(env(), io, at(5));

    expect(fake.state.keycast.get(PK)).toBe('banned');
    expect(await record(PK)).toMatchObject({ status: 'lifted' });
  });

  // The timed-out write itself arrives late, not a retry: only its expected_status protects the ban.
  it('a timed-out write that reaches Keycast after a ban leaves the ban in place', async () => {
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const { fake, io } = await setup(() => held, async () => true);

    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record(PK)).toMatchObject({ status: 'keycast_pending', attempts: 1 });
    expect(fake.keycastPuts).toHaveLength(0);

    fake.state.keycast.set(PK, 'banned');
    release();
    await vi.waitFor(() => expect(fake.keycastPuts).toHaveLength(3));

    expect(fake.state.keycast.get(PK)).toBe('banned');
    // The other late writes did take effect, so the ban was not spared by a write that never ran.
    expect(fake.state.keycast.get(PK2)).toBe('active');
    expect(fake.state.keycast.get(PK3)).toBe('active');
  });
});

describe('automatic lifting switched off', () => {
  const dueAlert = (pubkey: string, endsAt: string) =>
    `:warning: [test] ${pubkey}: timed suspension ended at ${formatSuspensionEnd(endsAt)}; `
    + 'automatic lifting is off, so unsuspend it by hand.';

  it('leaves a due row active, unclaimed and unlifted, and alerts once with the approved text', async () => {
    await seed(PK);
    const io = fakeIo();

    const summary = await runTimedSuspensionTick(envOff(), io, NOW);

    expectNoLift(io);
    expect(io.keycastSuspend).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'active', claimed_at: null, attempts: 0, last_error: null });
    expect((await record())!.last_alerted_at).toBe(NOW.toISOString());
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(io.alert).toHaveBeenCalledWith(dueAlert(PK, ONE_MIN_AGO));
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ lifted: 0, dueForManualLift: 1, failed: 0 });
  });

  it.each([
    ['missing', undefined], ['empty', ''], ['upper case', 'TRUE'], ['yes', 'yes'], ['1', '1'],
  ])('treats a %s value as off', async (_label, value) => {
    await seed(PK);
    const io = fakeIo();

    await runTimedSuspensionTick(envOff(value), io, NOW);

    expectNoLift(io);
    expect((await record())!.status).toBe('active');
    expect(io.alert).toHaveBeenCalledWith(dueAlert(PK, ONE_MIN_AGO));
  });

  it('alerts a row at most once in 12 hours, and again after', async () => {
    await seed(PK);
    const io = fakeIo();

    await runTimedSuspensionTick(envOff(), io, NOW);
    await runTimedSuspensionTick(envOff(), io, at(5));
    await runTimedSuspensionTick(envOff(), io, at(12 * 60 - 1));
    expect(io.alert).toHaveBeenCalledTimes(1);

    await runTimedSuspensionTick(envOff(), io, at(12 * 60 + 1));
    expect(io.alert).toHaveBeenCalledTimes(2);
    expect((await record())!.last_alerted_at).toBe(at(12 * 60 + 1).toISOString());
    expectNoLift(io);
  });

  it('does not mark a row alerted when the alert is not delivered, so the next tick tries again', async () => {
    await seed(PK);
    const io = fakeIo({ alert: async () => false });

    await runTimedSuspensionTick(envOff(), io, NOW);
    expect((await record())!.last_alerted_at).toBeNull();
    await runTimedSuspensionTick(envOff(), io, at(5));

    expect(io.alert).toHaveBeenCalledTimes(2);
    expectNoLift(io);
  });

  it('a ban still cancels the timer, with no alert to unsuspend', async () => {
    await seed(PK);
    const io = fakeIo({ readBan: async () => true });

    const summary = await runTimedSuspensionTick(envOff(), io, NOW);

    expectNoLift(io);
    expect((await record())!.status).toBe('cancelled_ban');
    expect(io.alert).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ cancelledByBan: 1, dueForManualLift: 0 });
  });

  it('an open age-review case still holds the timer, with no alert to unsuspend', async () => {
    await seed(PK);
    const io = fakeIo({ hasOpenAgeReviewCase: async () => true });

    await runTimedSuspensionTick(envOff(), io, NOW);

    expectNoLift(io);
    expect(io.alert).not.toHaveBeenCalled();
    expect((await record())!.status).toBe('active');
  });

  it('an account already unsuspended closes as already_lifted, with no alert to unsuspend', async () => {
    await seed(PK);
    const io = fakeIo({ readSuspension: async () => ({ suspended: false }) });

    await runTimedSuspensionTick(envOff(), io, NOW);

    expectNoLift(io);
    expect(io.alert).not.toHaveBeenCalled();
    expect((await record())!.status).toBe('already_lifted');
  });

  // Switched off, the timer sends no message and makes no Keycast write, so a late-landed lift
  // closes as any account found no longer suspended does, and a person is told once to finish it.
  it('a late-landed lift still closes as already_lifted, with no message or Keycast, and alerts', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: false }) });

    await runTimedSuspensionTick(envOff(), io, NOW);

    expectNoLift(io);
    expect((await record())!.status).toBe('already_lifted');
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(io.alert.mock.calls[0][0]).toContain('the relay no longer lists the suspension the timer had tried to lift');
  });

  it('closes the old timer without asking a moderator to lift a newer suspension', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: SA2 }) });

    const summary = await runTimedSuspensionTick(envOff(), io, NOW);

    expectNoLift(io);
    expect(io.alert).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'already_lifted', lift_suspended_at: SA1 });
    expect(summary).toMatchObject({ alreadyLifted: 1, dueForManualLift: 0 });
  });

  // An earlier suspended_at is a list read still catching up: not closed, and no moderator is
  // asked to lift by hand on it. A counted failure, so the usual alert follows if it persists.
  it('a fresh read at an earlier suspended_at is a counted failure, neither closed nor sent for a manual lift', async () => {
    await seed(PK, { attempts: 1, lift_suspended_at: SA1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: SA0 }) });

    const summary = await runTimedSuspensionTick(envOff(), io, NOW);

    expectNoLift(io);
    expect(io.alert).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'active', attempts: 2, lift_suspended_at: SA1 });
    expect(await decisions()).toEqual([]);
    expect(summary).toMatchObject({ failed: 1, alreadyLifted: 0, dueForManualLift: 0 });
  });

  it.each([
    { lift_suspended_at: SA1, listed: null },
    { lift_suspended_at: null, listed: 'yesterday' },
  ])('withholds the manual lift prompt for a missing or malformed timestamp (%j)', async ({ lift_suspended_at, listed }) => {
    await seed(PK, { lift_suspended_at });
    const io = fakeIo({ readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: listed }) });

    const summary = await runTimedSuspensionTick(envOff(), io, NOW);

    expect(io.alert).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'active', attempts: 1, lift_suspended_at, last_prompted_at: null });
    expect(summary).toMatchObject({ failed: 1, alreadyLifted: 0, dueForManualLift: 0 });
    // With lifting off the prompt is withheld, so the stored error (what the failure alert shows)
    // carries the action that applies: unsuspend by hand.
    expect((await record())!.last_error).toContain('If this persists, check it with listsuspendedpubkeys or unsuspend by hand');
  });

  // The failure alert and the manual-lift prompt keep separate throttles: three earlier reads
  // alert as failures, and the equal read on the next tick still prompts a moderator at once.
  it('a failure alert does not delay the manual-lift prompt', async () => {
    type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
    await seed(PK, { lift_suspended_at: SA1 });
    const earlier: Read = { suspended: true, reason: 'policy', suspendedAt: SA0 };
    const io = fakeIo({ readSuspension: inTurn<Read>(earlier, earlier, earlier, { suspended: true, reason: 'policy', suspendedAt: SA1 }) });

    await runTimedSuspensionTick(envOff(), io, NOW);
    await runTimedSuspensionTick(envOff(), io, at(5));
    await runTimedSuspensionTick(envOff(), io, at(10));
    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(io.alert.mock.calls[0][0]).toContain(`• ${PK}: relay step, 3 attempts`);

    const summary = await runTimedSuspensionTick(envOff(), io, at(15));

    expectNoLift(io);
    expect(io.alert).toHaveBeenCalledTimes(2);
    expect(io.alert.mock.calls[1][0]).toBe(dueAlert(PK, ONE_MIN_AGO));
    expect(await record()).toMatchObject({ status: 'active', last_prompted_at: at(15).toISOString() });
    expect(summary).toMatchObject({ dueForManualLift: 1 });
  });

  // The prompt stamps the alert throttle too, so a row past the failure threshold is named once in
  // a tick (the prompt), not again by the failure alert.
  it('a prompted row past the failure threshold is not also named by the failure alert', async () => {
    await seed(PK, { attempts: 3, lift_suspended_at: SA1 });
    const io = fakeIo();

    await runTimedSuspensionTick(envOff(), io, NOW);

    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(io.alert).toHaveBeenCalledWith(dueAlert(PK, ONE_MIN_AGO));
  });

  it('the manual-lift prompt is throttled by its own stamp', async () => {
    await seed(PK, { last_prompted_at: at(-60).toISOString() });
    const io = fakeIo();

    await runTimedSuspensionTick(envOff(), io, NOW);

    expect(io.alert).not.toHaveBeenCalled();
    expect(io.readSuspension).not.toHaveBeenCalled();
  });

  it('a row not yet due is left alone', async () => {
    await seed(PK, { ends_at: ONE_MIN_AHEAD });
    const io = fakeIo();

    await runTimedSuspensionTick(envOff(), io, NOW);

    expect(io.alert).not.toHaveBeenCalled();
    expect(io.readBan).not.toHaveBeenCalled();
  });

  it('reaches due rows beyond a full batch already alerted', async () => {
    const alerted = Array.from({ length: TICK_BATCH }, (_, i) => i.toString(16).padStart(64, '0'));
    await Promise.all(alerted.map(pubkey => seed(pubkey, { ends_at: at(-2).toISOString(), last_alerted_at: at(-1).toISOString(), last_prompted_at: at(-1).toISOString() })));
    await seed(PK2);
    const io = fakeIo();

    await runTimedSuspensionTick(envOff(), io, NOW);

    expect(io.alert).toHaveBeenCalledTimes(1);
    expect(io.alert).toHaveBeenCalledWith(dueAlert(PK2, ONE_MIN_AGO));
  });

  it('never activates Keycast for a lift whose relay step already landed (keycast_pending)', async () => {
    await seed(PK, { status: 'keycast_pending' });
    const io = fakeIo();

    await runTimedSuspensionTick(envOff(), io, NOW);

    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect(io.notify).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'keycast_pending', attempts: 1 });
    expect((await record())!.last_error).toContain('automatic lifting is off');
  });

  it('still settles a keycast_pending row that needs no Keycast write', async () => {
    await seed(PK, { status: 'keycast_pending' });
    const io = fakeIo({ readKeycastStatus: async () => 'active' });

    await runTimedSuspensionTick(envOff(), io, NOW);

    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect((await record())!.status).toBe('lifted');
  });

  it('a stale claim whose lift never landed goes back to active and is not lifted', async () => {
    await seed(PK, { status: 'lifting', claimed_at: at(-60).toISOString() });
    const io = fakeIo();

    await runTimedSuspensionTick(envOff(), io, NOW);

    expectNoLift(io);
    expect((await record())!.status).toBe('active');
  });
});

// The told-end flag follows the restore: cleared when the suspension really ends, kept on every
// stand-down (a ban, a re-suspend) where the person may still be under the dated message.
describe('the told-end flag on the tick\'s paths', () => {
  it('a timed lift clears end_told with the restore', async () => {
    await seed(PK, { end_told: 1 });
    const io = fakeIo();
    await runTimedSuspensionTick(env(), io, NOW);
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect(await record()).toMatchObject({ status: 'lifted', end_told: 0 });
  });

  it('a record closed as no longer suspended clears end_told', async () => {
    await seed(PK, { end_told: 1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: false }) });
    await runTimedSuspensionTick(env(), io, NOW);
    expect(await record()).toMatchObject({ status: 'already_lifted', end_told: 0 });
  });

  it('a lift held back by a ban at the re-check keeps end_told', async () => {
    await seed(PK, { end_told: 1 });
    const io = fakeIo({ readBan: inTurn<boolean | 'unknown'>(false, true) });
    await runTimedSuspensionTick(env(), io, NOW);
    expect(io.notify).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'keycast_pending', end_told: 1 });
  });

  // Every real end clears the flag in the write that ends the record: Phase 2's settle too.
  it('a ban hold-back that Phase 2 later settles lifted clears end_told', async () => {
    await seed(PK, { end_told: 1 });
    await runTimedSuspensionTick(env(), fakeIo({ readBan: inTurn<boolean | 'unknown'>(false, true) }), NOW);
    expect(await record()).toMatchObject({ status: 'keycast_pending', end_told: 1 });
    const io = fakeIo({ readBan: async () => true });
    await runTimedSuspensionTick(env(), io, at(1));
    expect(io.notify).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'lifted', end_told: 0 });
  });

  it('a Phase 0 recovery that Phase 2 settles lifted clears end_told', async () => {
    await seed(PK, { status: 'lifting', claimed_at: '2026-11-20T13:00:00.000Z', end_told: 1 });
    const io = fakeIo({ readSuspension: async () => ({ suspended: false }) });
    const summary = await runTimedSuspensionTick(env(), io, NOW);
    expect(summary).toMatchObject({ recovered: 1, keycastSettled: 1 });
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect(await record()).toMatchObject({ status: 'lifted', end_told: 0 });
  });

  it('a Phase 2 settle on Keycast already active clears end_told', async () => {
    await seed(PK, { status: 'keycast_pending', end_told: 1 });
    const io = fakeIo({ readKeycastStatus: async () => 'active' });
    await runTimedSuspensionTick(env(), io, NOW);
    expect(io.keycastActivate).not.toHaveBeenCalled();
    expect(await record()).toMatchObject({ status: 'lifted', end_told: 0 });
  });

  // The restored message has gone out but the row is still keycast_pending (re-suspendable), so
  // the clear cannot wait for the 'lifted' write.
  it('a Phase 1 restore whose Keycast leg fails clears end_told while keycast_pending', async () => {
    await seed(PK, { end_told: 1 });
    const io = fakeIo({ keycastActivate: async () => ({ success: false, error: 'down' }) });
    await runTimedSuspensionTick(env(), io, NOW);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(await record()).toMatchObject({ status: 'keycast_pending', end_told: 0 });
  });

  // The D1 binding with the tick's separate clear before the restore failing.
  const failingClear = () => new Proxy(DB, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (/SET end_told = 0 WHERE pubkey = \? AND set_at = \?/.test(sql)) throw new Error('D1 blip');
          return target.prepare(sql);
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });

  // The clear before the restore is best effort; the 'lifted' write still forgets the date.
  it('a timed lift whose separate clear fails still ends at end_told 0', async () => {
    await seed(PK, { end_told: 1 });
    const io = fakeIo();
    await runTimedSuspensionTick({ ...env(), DB: failingClear() }, io, NOW);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(await record()).toMatchObject({ status: 'lifted', end_told: 0 });
  });

  // The restored message went out, so the write that records the Keycast failure forgets the date
  // too: otherwise an undated re-suspend over the keycast_pending row would send only the withdrawal.
  it('a restore whose separate clear fails and whose Keycast leg fails still ends at end_told 0', async () => {
    await seed(PK, { end_told: 1 });
    const io = fakeIo({ keycastActivate: async () => ({ success: false, error: 'down' }) });
    await runTimedSuspensionTick({ ...env(), DB: failingClear() }, io, NOW);
    expect(io.notify).toHaveBeenCalledTimes(1);
    expect(await record()).toMatchObject({ status: 'keycast_pending', attempts: 1, end_told: 0 });
  });

  it('a Phase 2 retry that cannot settle keeps end_told', async () => {
    await seed(PK, { status: 'keycast_pending', end_told: 1 });
    await runTimedSuspensionTick(env(), fakeIo({ keycastActivate: async () => ({ success: false, error: 'down' }) }), NOW);
    expect(await record()).toMatchObject({ status: 'keycast_pending', end_told: 1 });
  });

  // A replaced suspension ends the timer but not the person's suspension: the newer one still
  // holds them, so they keep the date they were told. The "not suspended" closes clear it.
  describe('which close it is', () => {
    type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
    const at1: Read = { suspended: true, reason: 'policy', suspendedAt: SA1 };
    const at2: Read = { suspended: true, reason: 'policy', suspendedAt: SA2 };

    it('the relay\'s "changed" answer closes as replaced and keeps end_told', async () => {
      await seed(PK, { end_told: 1 });
      const io = fakeIo({ relayUnsuspendIf: async () => ({ outcome: 'changed' as const }) });
      await runTimedSuspensionTick(env(), io, NOW);
      expect(await record()).toMatchObject({ status: 'already_lifted', end_told: 1 });
    });

    it('a stale claim whose target was replaced closes and keeps end_told', async () => {
      await seed(PK, { status: 'lifting', claimed_at: at(-16).toISOString(), lift_suspended_at: SA1, end_told: 1 });
      const io = fakeIo({ readSuspension: async () => at2 });
      const summary = await runTimedSuspensionTick(env(), io, NOW);
      expect(summary.recovered).toBe(1);
      expect(await record()).toMatchObject({ status: 'already_lifted', end_told: 1 });
    });

    it('the relay\'s "not suspended" answer closes and clears end_told', async () => {
      await seed(PK, { end_told: 1 });
      const io = fakeIo({ readSuspension: async () => at1, relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }) });
      await runTimedSuspensionTick(env(), io, NOW);
      expect(await record()).toMatchObject({ status: 'already_lifted', end_told: 0 });
    });
  });

  // Suspended again after the timer's relay lift: the restore is held back, the timer's row
  // settles, and the newer suspension still holds the person, so the flag stays.
  describe('the held-back restore', () => {
    type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
    const at1: Read = { suspended: true, reason: 'policy', suspendedAt: SA1 };
    const at2: Read = { suspended: true, reason: 'policy', suspendedAt: SA2 };

    it('keeps end_told in the lift step', async () => {
      await seed(PK, { end_told: 1 });
      const io = fakeIo({ readSuspension: inTurn<Read>(at1, at2) });
      await runTimedSuspensionTick(env(), io, NOW);
      expect(io.notify).not.toHaveBeenCalled();
      expect(await record()).toMatchObject({ status: 'lifted', end_told: 1 });
    });

    it('keeps end_told in the Keycast retry step', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1, end_told: 1 });
      const io = fakeIo({ readSuspension: async () => at2 });
      const summary = await runTimedSuspensionTick(env(), io, NOW);
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(summary).toMatchObject({ keycastSettled: 1 });
      expect(await record()).toMatchObject({ status: 'lifted', end_told: 1 });
    });

    it('keeps end_told in the Keycast retry step for a self-custodied account (Keycast none)', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1, end_told: 1 });
      const io = fakeIo({ readKeycastStatus: async () => 'none', readSuspension: async () => at2 });
      const summary = await runTimedSuspensionTick(env(), io, NOW);
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(summary).toMatchObject({ keycastSettled: 1 });
      expect(await record()).toMatchObject({ status: 'lifted', end_told: 1 });
    });

    // Banned in Keycast: the ban owns the account, so the row settles as any ban does, without
    // the relay read, and the told end date is forgotten in that write.
    it('settles the Keycast retry step without a relay read when Keycast is banned, clearing end_told', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1, end_told: 1 });
      const io = fakeIo({ readKeycastStatus: async () => 'banned', readSuspension: async () => at2 });
      const summary = await runTimedSuspensionTick(env(), io, NOW);
      expect(io.readSuspension).not.toHaveBeenCalled();
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(await decisions()).toEqual([]);
      expect(summary).toMatchObject({ keycastSettled: 1 });
      expect(await record()).toMatchObject({ status: 'lifted', last_error: null, end_told: 0 });
    });

    it('fails closed in the Keycast retry step when Keycast is none, end_told is set, and the relay read fails', async () => {
      await seed(PK, { status: 'keycast_pending', attempts: 1, end_told: 1 });
      const io = fakeIo({ readKeycastStatus: async () => 'none', readSuspension: async () => 'unknown' });
      const summary = await runTimedSuspensionTick(env(), io, NOW);
      expect(io.keycastActivate).not.toHaveBeenCalled();
      expect(summary).toMatchObject({ keycastSettled: 0, failed: 1 });
      expect(await record()).toMatchObject({ status: 'keycast_pending', end_told: 1 });
    });
  });

  // Each of these reaches the 'lifted' write with the separate clear before the restore failing,
  // so it is that write which must forget the date.
  describe('finishing a lift clears end_told even when the separate clear fails', () => {
    type Read = Awaited<ReturnType<SuspensionIo['readSuspension']>>;
    const at1: Read = { suspended: true, reason: 'policy', suspendedAt: SA1 };

    it('a late-landed lift found by a fresh read', async () => {
      await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER, end_told: 1 });
      const io = fakeIo({
        readSuspension: async () => ({ suspended: false }),
        relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }),
      });
      const summary = await runTimedSuspensionTick({ ...env(), DB: failingClear() }, io, NOW);
      expect(summary).toMatchObject({ lifted: 1 });
      expect(io.notify).toHaveBeenCalledTimes(1);
      expect(await record()).toMatchObject({ status: 'lifted', end_told: 0 });
    });

    it('a late-landed lift the relay answers "not suspended" to', async () => {
      await seed(PK, { attempts: 1, lift_suspended_at: SA1, lift_sent_at: SENT_EARLIER, end_told: 1 });
      const io = fakeIo({
        readSuspension: inTurn<Read>(at1, { suspended: false }),
        relayUnsuspendIf: async () => ({ outcome: 'not_suspended' as const }),
      });
      const summary = await runTimedSuspensionTick({ ...env(), DB: failingClear() }, io, NOW);
      expect(summary).toMatchObject({ lifted: 1 });
      expect(io.notify).toHaveBeenCalledTimes(1);
      expect(await record()).toMatchObject({ status: 'lifted', end_told: 0 });
    });

    // The restored message started alongside the activate, so the date is forgotten here too.
    it('a Keycast conflict at the restore', async () => {
      await seed(PK, { end_told: 1 });
      const io = fakeIo({
        keycastActivate: async () => ({
          success: false, status: 409, conflict: true, error: '409: {"error":"status_mismatch: account status is not suspended"}',
        }),
      });
      await runTimedSuspensionTick({ ...env(), DB: failingClear() }, io, NOW);
      expect(io.notify).toHaveBeenCalledTimes(1);
      expect(await record()).toMatchObject({ status: 'lifted', end_told: 0 });
    });
  });
});
