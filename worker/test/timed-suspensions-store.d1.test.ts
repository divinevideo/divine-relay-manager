// Real-D1 (Miniflare SQLite) validation for the timed suspension record store.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import {
  getSuspensionRecord, listInForceSuspensions, replaceSuspensionRecord, endSuspensionRecord,
  changeSuspensionEnd, casSuspensionRecord, recordSuspensionDecision, toSuspensionView,
  markEndTold, clearEndTold, clearEndedEndTold,
} from '../src/timed-suspensions';

const PK = 'a'.repeat(64);
const PK2 = 'b'.repeat(64);
const MOD = 'c'.repeat(64);
const MOD2 = 'd'.repeat(64);
const END = '2030-01-01T00:00:00.000Z';
const END2 = '2031-01-01T00:00:00.000Z';

const miniflareOptions = {
  modules: true,
  script: 'export default { fetch() { return new Response("ok"); } };',
  compatibilityDate: '2024-12-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
};

let mf: Miniflare;
let DB: D1Database;

beforeAll(async () => {
  mf = new Miniflare(miniflareOptions);
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
});
afterAll(async () => { await mf?.dispose(); });

beforeEach(async () => {
  await ensureSchema(DB);
  await DB.prepare('DELETE FROM timed_suspensions').run();
  await DB.prepare('DELETE FROM moderation_decisions').run();
  await DB.prepare('DELETE FROM moderation_targets').run();
});

const force = (pubkey: string, status: string, endsAt: string | null = END) =>
  DB.prepare(`INSERT INTO timed_suspensions (pubkey, ends_at, status, set_at, version) VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', 3)
    ON CONFLICT(pubkey) DO UPDATE SET status = excluded.status, ends_at = excluded.ends_at`)
    .bind(pubkey, endsAt, status).run();

describe('schema', () => {
  it('ensureSchema is idempotent', async () => {
    await ensureSchema(DB);
    await ensureSchema(DB);
    expect(await DB.prepare(`SELECT name FROM sqlite_master WHERE name = 'timed_suspensions'`).first()).not.toBeNull();
  });
});

describe('datetime compare', () => {
  // Review Focus 1: ISO 'T' sorts after the space in datetime('now'), so a lexical
  // compare delays a same-day expiry to midnight.
  // Fixed literals, so the test cannot straddle midnight UTC.
  it('treats an end one minute earlier the same day as due only under datetime()', async () => {
    await force(PK, 'active', '2030-06-15T11:59:00.000Z');
    const dt = await DB.prepare(`SELECT COUNT(*) c FROM timed_suspensions WHERE datetime(ends_at) <= datetime('2030-06-15 12:00:00')`).first<{ c: number }>();
    const lex = await DB.prepare(`SELECT COUNT(*) c FROM timed_suspensions WHERE ends_at <= datetime('2030-06-15 12:00:00')`).first<{ c: number }>();
    expect(dt!.c).toBe(1);
    expect(lex!.c).toBe(0);
  });
});

describe('replaceSuspensionRecord', () => {
  it('creates an active row', async () => {
    expect((await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END, moderator: MOD })).recorded).toBe(true);
    const r = await getSuspensionRecord(DB, PK);
    expect(r).toMatchObject({ pubkey: PK, ends_at: END, status: 'active', set_by: MOD, version: 0, attempts: 0 });
    expect(r!.set_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('overwrites an existing row, clears change/attempt/alert/claim fields, and bumps version', async () => {
    await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END, moderator: MOD });
    await DB.prepare(`UPDATE timed_suspensions SET status='keycast_pending', changed_by=?, changed_at='x', attempts=4,
      last_error='boom', last_attempt_at='y', last_alerted_at='z', claimed_at='w' WHERE pubkey=?`).bind(MOD2, PK).run();
    const before = (await getSuspensionRecord(DB, PK))!;
    expect((await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: null, moderator: MOD2 })).recorded).toBe(true);
    const r = (await getSuspensionRecord(DB, PK))!;
    expect(r).toMatchObject({
      ends_at: null, status: 'active', set_by: MOD2, changed_by: null, changed_at: null,
      attempts: 0, last_error: null, last_attempt_at: null, last_alerted_at: null, claimed_at: null,
    });
    expect(r.version).toBe(before.version + 1);
  });
});

describe('replaceSuspensionRecord against a lift in flight (F12)', () => {
  it('refuses and changes nothing when the row is lifting', async () => {
    await force(PK, 'lifting');
    expect((await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END2, moderator: MOD2 })).recorded).toBe(false);
    expect(await getSuspensionRecord(DB, PK)).toMatchObject({ status: 'lifting', ends_at: END, version: 3, set_by: null });
  });

  it.each(['active', 'keycast_pending', 'lifted', 'already_lifted', 'cancelled_unsuspend', 'cancelled_ban'])(
    'writes over a %s row', async (status) => {
      await force(PK, status);
      expect((await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END2, moderator: MOD2 })).recorded).toBe(true);
      expect(await getSuspensionRecord(DB, PK)).toMatchObject({ status: 'active', ends_at: END2, version: 4 });
    });
});

describe('end_told flag store functions', () => {
  const setEndTold = (pubkey: string, v: number) =>
    DB.prepare('UPDATE timed_suspensions SET end_told = ? WHERE pubkey = ?').bind(v, pubkey).run();

  it('replace carries end_told over and returns the previous value', async () => {
    await force(PK, 'active');
    await setEndTold(PK, 1);
    const res = await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END2, moderator: MOD });
    const row = (await getSuspensionRecord(DB, PK))!;
    expect(res).toEqual({ recorded: true, endToldBefore: true, setAt: row.set_at });
    expect(row.end_told).toBe(1);
    const fresh = await replaceSuspensionRecord(DB, { pubkey: PK2, endsAt: END, moderator: MOD });
    expect(fresh).toMatchObject({ recorded: true, endToldBefore: false });
  });

  it('replace refused while lifting returns recorded false and leaves end_told', async () => {
    await force(PK, 'lifting');
    await setEndTold(PK, 1);
    expect(await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END2, moderator: MOD2 })).toEqual({ recorded: false });
    expect((await getSuspensionRecord(DB, PK))!.end_told).toBe(1);
  });

  it('changeSuspensionEnd returns endToldBefore and setAt; a new period keeps the flag', async () => {
    await force(PK, 'active');
    await setEndTold(PK, 1);
    const same = await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD });
    expect(same).toMatchObject({ kind: 'changed', created: false, endToldBefore: true, setAt: '2026-01-01T00:00:00.000Z' });
    await force(PK2, 'lifted');
    await setEndTold(PK2, 1);
    const fresh = await changeSuspensionEnd(DB, { pubkey: PK2, endsAt: END2, moderator: MOD });
    const row = (await getSuspensionRecord(DB, PK2))!;
    expect(fresh).toMatchObject({ kind: 'changed', created: true, endToldBefore: true, setAt: row.set_at });
    expect(row.set_at).not.toBe('2026-01-01T00:00:00.000Z');
    expect(row.end_told).toBe(1);
    const absent = await changeSuspensionEnd(DB, { pubkey: 'e'.repeat(64), endsAt: END2, moderator: MOD });
    const absentRow = (await getSuspensionRecord(DB, 'e'.repeat(64)))!;
    expect(absent).toEqual({ kind: 'changed', previousEndsAt: null, created: true, endToldBefore: false, setAt: absentRow.set_at });
  });

  it('markEndTold writes only the record instance it was sent for', async () => {
    await force(PK, 'active');
    const key = { pubkey: PK, setAt: '2026-01-01T00:00:00.000Z', endsAt: END };
    const flag = async () => (await getSuspensionRecord(DB, PK))!.end_told;
    expect(await markEndTold(DB, { ...key, setAt: '2027-01-01T00:00:00.000Z' }, 1)).toBe(false);
    expect(await flag()).toBe(0);
    expect(await markEndTold(DB, { ...key, endsAt: END2 }, 1)).toBe(false);
    expect(await flag()).toBe(0);
    expect(await markEndTold(DB, { ...key, endsAt: null }, 1)).toBe(false);
    expect(await markEndTold(DB, key, 1)).toBe(true);
    expect(await flag()).toBe(1);
    await DB.prepare('UPDATE timed_suspensions SET ends_at = NULL WHERE pubkey = ?').bind(PK).run();
    expect(await markEndTold(DB, { ...key, endsAt: null }, 0)).toBe(true);
    expect(await flag()).toBe(0);
  });

  // A late dated acknowledgement must not mark a suspension that has already ended: its key
  // (set_at, ends_at) survives every write that ends a record.
  it.each(['lifted', 'already_lifted', 'cancelled_unsuspend', 'keycast_pending'])(
    'markEndTold(1) marks nothing on a %s row', async (status) => {
      await force(PK, status);
      const key = { pubkey: PK, setAt: '2026-01-01T00:00:00.000Z', endsAt: END };
      expect(await markEndTold(DB, key, 1)).toBe(false);
      expect((await getSuspensionRecord(DB, PK))!.end_told).toBe(0);
    });

  it.each(['active', 'lifting', 'cancelled_ban'])('markEndTold(1) marks a live %s row', async (status) => {
    await force(PK, status);
    expect(await markEndTold(DB, { pubkey: PK, setAt: '2026-01-01T00:00:00.000Z', endsAt: END }, 1)).toBe(true);
    expect((await getSuspensionRecord(DB, PK))!.end_told).toBe(1);
  });

  it('markEndTold(0) still clears an ended row', async () => {
    await force(PK, 'cancelled_unsuspend');
    await setEndTold(PK, 1);
    expect(await markEndTold(DB, { pubkey: PK, setAt: '2026-01-01T00:00:00.000Z', endsAt: END }, 0)).toBe(true);
    expect((await getSuspensionRecord(DB, PK))!.end_told).toBe(0);
  });

  it('clearEndTold with a setAt leaves a replaced record\'s flag alone', async () => {
    await force(PK, 'active');
    await setEndTold(PK, 1);
    const row = (await getSuspensionRecord(DB, PK))!;
    expect(await clearEndTold(DB, PK, '2099-01-01T00:00:00.000Z')).toBe(false);
    expect((await getSuspensionRecord(DB, PK))!.end_told).toBe(1);
    expect(await clearEndTold(DB, PK, row.set_at)).toBe(true);
    expect((await getSuspensionRecord(DB, PK))!.end_told).toBe(0);
  });

  it('clearEndTold resolves without throwing when the database throws', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { prepare: () => { throw new Error('D1 down'); } } as unknown as D1Database;
    // True: a failed write does not show that the record was replaced.
    await expect(clearEndTold(broken, PK, '2026-01-01T00:00:00.000Z')).resolves.toBe(true);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  // Clears only ended records: a re-suspend makes the record active again, so a flag set for
  // the newer suspension is never wiped.
  it('clearEndedEndTold clears ended records only, without bumping version', async () => {
    const statuses = ['lifted', 'already_lifted', 'cancelled_unsuspend', 'active', 'lifting', 'keycast_pending', 'cancelled_ban'];
    for (const [i, status] of statuses.entries()) {
      const pk = String(i).repeat(64);
      await force(pk, status);
      await setEndTold(pk, 1);
      await clearEndedEndTold(DB, pk);
      const row = (await getSuspensionRecord(DB, pk))!;
      expect({ status, end_told: row.end_told, version: row.version })
        .toEqual({ status, end_told: i < 3 ? 0 : 1, version: 3 });
    }
  });

  it('clearEndedEndTold resolves without throwing when the database throws', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { prepare: () => { throw new Error('D1 down'); } } as unknown as D1Database;
    await expect(clearEndedEndTold(broken, PK)).resolves.toBeUndefined();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('flag writes never bump version', async () => {
    await force(PK, 'active');
    await markEndTold(DB, { pubkey: PK, setAt: '2026-01-01T00:00:00.000Z', endsAt: END }, 1);
    expect((await getSuspensionRecord(DB, PK))!).toMatchObject({ version: 3, end_told: 1 });
    await clearEndTold(DB, PK, '2026-01-01T00:00:00.000Z');
    expect((await getSuspensionRecord(DB, PK))!).toMatchObject({ version: 3, end_told: 0 });
  });

  it('a status CAS can clear end_told in the same statement', async () => {
    await force(PK, 'active');
    await setEndTold(PK, 1);
    expect(await casSuspensionRecord(DB, PK, 3, { end_told: 0 })).toBe(true);
    expect((await getSuspensionRecord(DB, PK))!).toMatchObject({ end_told: 0, version: 4 });
  });
});

describe('endSuspensionRecord', () => {
  it.each(['active', 'lifting', 'keycast_pending', 'cancelled_ban'])('ends a %s row', async (status) => {
    await force(PK, status);
    await DB.prepare(`UPDATE timed_suspensions SET changed_by = ? WHERE pubkey = ?`).bind(MOD, PK).run();
    expect(await endSuspensionRecord(DB, PK, 'cancelled_unsuspend')).toBe(true);
    const r = (await getSuspensionRecord(DB, PK))!;
    expect(r.status).toBe('cancelled_unsuspend');
    expect(r.changed_by).toBeNull();
    expect(r.version).toBe(4);
  });

  it.each(['lifted', 'already_lifted', 'cancelled_unsuspend'])('leaves a %s row alone', async (status) => {
    await force(PK, status);
    expect(await endSuspensionRecord(DB, PK, 'already_lifted')).toBe(false);
    const r = (await getSuspensionRecord(DB, PK))!;
    expect(r.status).toBe(status);
    expect(r.version).toBe(3);
  });

  it('returns false for an absent row', async () => {
    expect(await endSuspensionRecord(DB, PK, 'cancelled_unsuspend')).toBe(false);
  });

  // Every real end forgets the told end date in the same write that ends the record.
  it.each(['cancelled_unsuspend', 'already_lifted'] as const)('%s clears end_told in the same write', async (status) => {
    await force(PK, 'active');
    await DB.prepare('UPDATE timed_suspensions SET end_told = 1 WHERE pubkey = ?').bind(PK).run();
    expect(await endSuspensionRecord(DB, PK, status)).toBe(true);
    expect((await getSuspensionRecord(DB, PK))!).toMatchObject({ status, end_told: 0, version: 4 });
  });

  it('a close that does not apply keeps end_told', async () => {
    await force(PK, 'lifting');
    await DB.prepare('UPDATE timed_suspensions SET end_told = 1 WHERE pubkey = ?').bind(PK).run();
    expect(await endSuspensionRecord(DB, PK, 'already_lifted')).toBe(false);
    await force(PK2, 'active');
    await DB.prepare('UPDATE timed_suspensions SET end_told = 1 WHERE pubkey = ?').bind(PK2).run();
    expect(await endSuspensionRecord(DB, PK2, 'cancelled_unsuspend', 99)).toBe(false);
    expect((await getSuspensionRecord(DB, PK))!.end_told).toBe(1);
    expect((await getSuspensionRecord(DB, PK2))!.end_told).toBe(1);
  });

  it.each(['active', 'cancelled_ban'])('already_lifted ends a %s row', async (status) => {
    await force(PK, status);
    expect(await endSuspensionRecord(DB, PK, 'already_lifted')).toBe(true);
    expect((await getSuspensionRecord(DB, PK))!.status).toBe('already_lifted');
  });

  // The unban that finds the account unsuspended may be seeing the tick's own lift.
  it.each(['lifting', 'keycast_pending'])('already_lifted leaves a %s row to the tick', async (status) => {
    await force(PK, status);
    expect(await endSuspensionRecord(DB, PK, 'already_lifted')).toBe(false);
    const r = (await getSuspensionRecord(DB, PK))!;
    expect(r.status).toBe(status);
    expect(r.version).toBe(3);
  });
});

describe('changeSuspensionEnd', () => {
  it.each(['lifting', 'keycast_pending'])('refuses with ending on a %s row, changing nothing', async (status) => {
    await force(PK, status);
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD })).toEqual({ kind: 'ending' });
    const r = (await getSuspensionRecord(DB, PK))!;
    expect(r).toMatchObject({ ends_at: END, status, version: 3 });
  });

  it.each(['active', 'cancelled_ban'])('changes a %s row, resumes it as active, and resets attempts', async (status) => {
    await force(PK, status);
    await DB.prepare(`UPDATE timed_suspensions SET attempts=5, last_error='boom', last_attempt_at='2026-11-20T13:00:00.000Z', last_alerted_at='alerted', set_by=? WHERE pubkey=?`).bind(MOD, PK).run();
    const res = await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD2 });
    expect(res).toEqual({ kind: 'changed', previousEndsAt: END, created: false, endToldBefore: false, setAt: '2026-01-01T00:00:00.000Z' });
    const r = (await getSuspensionRecord(DB, PK))!;
    // last_attempt_at cleared too: the scheduler orders by it, so a changed end starts its wait afresh.
    expect(r).toMatchObject({ ends_at: END2, status: 'active', changed_by: MOD2, attempts: 0, last_error: null, last_attempt_at: null, last_alerted_at: null, set_by: MOD, version: 4 });
    expect(r.changed_at).not.toBeNull();
  });

  it('can clear the end date (null) on an active row', async () => {
    await force(PK, 'active');
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: null, moderator: MOD }))
      .toEqual({ kind: 'changed', previousEndsAt: END, created: false, endToldBefore: false, setAt: '2026-01-01T00:00:00.000Z' });
    expect((await getSuspensionRecord(DB, PK))!.ends_at).toBeNull();
  });

  it('creates a fresh active row when none exists', async () => {
    const res = await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD });
    const created = (await getSuspensionRecord(DB, PK))!;
    expect(res).toEqual({ kind: 'changed', previousEndsAt: null, created: true, endToldBefore: false, setAt: created.set_at });
    expect(created).toMatchObject({ status: 'active', ends_at: END2, set_by: MOD });
  });

  it.each(['lifted', 'already_lifted', 'cancelled_unsuspend'])('starts a fresh active row over a %s row', async (status) => {
    await force(PK, status);
    await DB.prepare(`UPDATE timed_suspensions SET attempts=2, last_error='e', claimed_at='c', changed_by='old' WHERE pubkey=?`).bind(PK).run();
    const res = await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD });
    const restarted = (await getSuspensionRecord(DB, PK))!;
    expect(res).toEqual({ kind: 'changed', previousEndsAt: null, created: true, endToldBefore: false, setAt: restarted.set_at });
    expect(restarted).toMatchObject({
      status: 'active', ends_at: END2, set_by: MOD, changed_by: null, attempts: 0, last_error: null, claimed_at: null, version: 4,
    });
  });

  // A concurrent writer between the read and the write must make this write lose.
  // The version guard is what notices; the db wrapper moves the row after the read.
  function racing(afterRead: () => Promise<unknown>): D1Database {
    let injected = false;
    return {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          const bound = DB.prepare(sql).bind(...args);
          return {
            first: async <T,>() => {
              const out = await bound.first<T>();
              if (/^\s*SELECT/i.test(sql) && !injected) { injected = true; await afterRead(); }
              return out;
            },
            run: () => bound.run(),
            all: () => bound.all(),
          };
        },
      }),
    } as unknown as D1Database;
  }

  it('returns conflict when the row moves between the read and the write (existing row)', async () => {
    await force(PK, 'active');
    const db = racing(() => DB.prepare(`UPDATE timed_suspensions SET version = version + 1 WHERE pubkey = ?`).bind(PK).run());
    expect(await changeSuspensionEnd(db, { pubkey: PK, endsAt: END2, moderator: MOD })).toEqual({ kind: 'conflict' });
    expect((await getSuspensionRecord(DB, PK))!.ends_at).toBe(END);
  });

  it('returns conflict when a terminal row is replaced between the read and the write', async () => {
    await force(PK, 'lifted');
    const db = racing(() => replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END, moderator: MOD2 }));
    expect(await changeSuspensionEnd(db, { pubkey: PK, endsAt: END2, moderator: MOD })).toEqual({ kind: 'conflict' });
    expect((await getSuspensionRecord(DB, PK))).toMatchObject({ ends_at: END, set_by: MOD2 });
  });

  it('returns conflict when a row appears between the read and the write (absent row)', async () => {
    const db = racing(() => replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END, moderator: MOD2 }));
    expect(await changeSuspensionEnd(db, { pubkey: PK, endsAt: END2, moderator: MOD })).toEqual({ kind: 'conflict' });
    expect((await getSuspensionRecord(DB, PK))).toMatchObject({ ends_at: END, set_by: MOD2 });
  });
});

// The lift target is the relay suspension a lift claimed (decision B). A new suspension period
// is a different relay suspension, so its target must not carry over; a changed end of the
// same period is the same relay suspension, so it keeps it.
describe('lift target (lift_suspended_at)', () => {
  const SA = '2026-11-30T12:00:00.000Z';
  const target = async () => (await getSuspensionRecord(DB, PK))!.lift_suspended_at;
  const setTarget = (status: string) =>
    DB.prepare('UPDATE timed_suspensions SET status = ?, lift_suspended_at = ? WHERE pubkey = ?').bind(status, SA, PK).run();

  it('a moderator re-suspend clears the lift target', async () => {
    await force(PK, 'active');
    await setTarget('active');
    expect((await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END2, moderator: MOD2 })).recorded).toBe(true);
    expect(await target()).toBeNull();
  });

  it('a new period from Change end date clears it; a same-period end change keeps it', async () => {
    await force(PK, 'active');
    await setTarget('active');
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD })).toMatchObject({ kind: 'changed', created: false });
    expect(await target()).toBe(SA);

    await setTarget('already_lifted');
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD })).toMatchObject({ kind: 'changed', created: true });
    expect(await target()).toBeNull();
  });

  // The end-date route passes the suspended_at it read on the relay. A later one is a newer
  // suspension the record never saw (its record write failed): the new end is for that one.
  it('a same-period end change clears the target when the relay lists a newer suspension', async () => {
    await force(PK, 'active');
    await setTarget('active');
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD, relaySuspendedAt: '2026-11-30T13:00:00.000Z' }))
      .toMatchObject({ kind: 'changed', created: false });
    expect(await target()).toBeNull();
  });

  // Only a later suspended_at is a newer suspension. An earlier one is a list read still catching
  // up and one that is not a time names nothing, so neither drops the target; the same time in
  // another spelling is the same suspension.
  it.each([
    ['the same suspended_at', SA],
    ['the same time in another spelling', '2026-11-30T12:00:00Z'],
    ['no suspended_at', null],
    ['an earlier suspended_at', '2026-11-30T11:00:00.000Z'],
    ['a suspended_at that is not a time', 'yesterday'],
  ])('a same-period end change keeps the target when the relay lists %s', async (_label, read) => {
    await force(PK, 'active');
    await setTarget('active');
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD, relaySuspendedAt: read }))
      .toMatchObject({ kind: 'changed', created: false });
    expect(await target()).toBe(SA);
  });
});

// A stored target that is not a valid time can never be lifted conditionally (the tick fails it
// closed and says to set the end date again), so a same-period end change clears it.
describe('an invalid stored lift target', () => {
  it.each([['not a time', 'garbage'], ['a day past the end of the month', '2026-11-31T12:00:00.000Z']])(
    'a same-period end change clears a stored target that is %s', async (_label, bad) => {
      await force(PK, 'active');
      await DB.prepare('UPDATE timed_suspensions SET lift_suspended_at = ? WHERE pubkey = ?').bind(bad, PK).run();
      expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD }))
        .toMatchObject({ kind: 'changed', created: false });
      expect((await getSuspensionRecord(DB, PK))!.lift_suspended_at).toBeNull();
    });
});

// lift_sent_at records that the timer sent a conditional lift for the stored target, and
// last_prompted_at when it last asked a moderator to lift by hand. Every moderator write that
// starts a new period or changes the end (and so resets the attempts and the alert stamp)
// forgets both: a lift sent before it is no longer evidence, and the new end is prompted afresh.
describe('lift_sent_at and last_prompted_at', () => {
  const SA = '2026-11-30T12:00:00.000Z';
  const stamp = '2026-11-20T00:00:00.000Z';
  const setSent = (status: string) => DB.prepare(
    'UPDATE timed_suspensions SET status = ?, lift_suspended_at = ?, lift_sent_at = ?, last_prompted_at = ? WHERE pubkey = ?',
  ).bind(status, SA, stamp, stamp, PK).run();
  const stamps = async () => {
    const row = (await getSuspensionRecord(DB, PK))!;
    return { lift_sent_at: row.lift_sent_at, last_prompted_at: row.last_prompted_at };
  };
  const cleared = { lift_sent_at: null, last_prompted_at: null };

  it('a moderator re-suspend clears both', async () => {
    await force(PK, 'active');
    await setSent('active');
    expect((await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END2, moderator: MOD2 })).recorded).toBe(true);
    expect(await stamps()).toEqual(cleared);
  });

  it('a same-period end change clears both, keeping the target', async () => {
    await force(PK, 'active');
    await setSent('active');
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD })).toMatchObject({ created: false });
    expect(await stamps()).toEqual(cleared);
    expect((await getSuspensionRecord(DB, PK))!.lift_suspended_at).toBe(SA);
  });

  it('a new period from Change end date clears both', async () => {
    await force(PK, 'active');
    await setSent('already_lifted');
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD })).toMatchObject({ created: true });
    expect(await stamps()).toEqual(cleared);
  });
});

describe('the columns a lift fills in for its restore', () => {
  const stamp = '2026-11-20T00:00:00.000Z';
  const setNotice = (status: string) => DB.prepare(`UPDATE timed_suspensions SET status = ?, restore_notice = 'failed',
    restore_notice_attempts = 1, restore_notice_at = ?, restore_notice_alerted_at = ?, lift_keycast_version = 7 WHERE pubkey = ?`)
    .bind(status, stamp, stamp, PK).run();
  const notice = async () => {
    const row = (await getSuspensionRecord(DB, PK))!;
    return {
      restore_notice: row.restore_notice, restore_notice_attempts: row.restore_notice_attempts,
      restore_notice_at: row.restore_notice_at, restore_notice_alerted_at: row.restore_notice_alerted_at,
      lift_keycast_version: row.lift_keycast_version,
    };
  };
  const cleared = { restore_notice: null, restore_notice_attempts: 0, restore_notice_at: null, restore_notice_alerted_at: null, lift_keycast_version: null };

  it('a moderator re-suspend of a lifted row resets them, so no resend follows', async () => {
    await force(PK, 'active');
    await setNotice('lifted');
    expect((await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END2, moderator: MOD2 })).recorded).toBe(true);
    expect(await notice()).toEqual(cleared);
  });

  it('a moderator re-suspend of a keycast_pending row resets them', async () => {
    await force(PK, 'active');
    await setNotice('keycast_pending');
    expect((await replaceSuspensionRecord(DB, { pubkey: PK, endsAt: END2, moderator: MOD2 })).recorded).toBe(true);
    expect(await notice()).toEqual(cleared);
  });

  it('a new period from Change end date on a lifted row resets them', async () => {
    await force(PK, 'active');
    await setNotice('lifted');
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD })).toMatchObject({ created: true });
    expect(await notice()).toEqual(cleared);
  });

  // The same suspension with a new end: the version belongs with the lift attempt that is forgotten.
  it('Change end date on an active row forgets the Keycast version of an earlier lift attempt', async () => {
    await force(PK, 'active');
    await DB.prepare('UPDATE timed_suspensions SET lift_keycast_version = 7 WHERE pubkey = ?').bind(PK).run();
    expect(await changeSuspensionEnd(DB, { pubkey: PK, endsAt: END2, moderator: MOD })).toMatchObject({ created: false });
    expect((await getSuspensionRecord(DB, PK))!.lift_keycast_version).toBeNull();
  });

  it('casSuspensionRecord writes them', async () => {
    await force(PK, 'active');
    expect(await casSuspensionRecord(DB, PK, 3, {
      restore_notice: 'sending', restore_notice_attempts: 1, restore_notice_at: stamp, restore_notice_alerted_at: stamp,
      lift_keycast_version: 9,
    })).toBe(true);
    expect(await notice()).toEqual({
      restore_notice: 'sending', restore_notice_attempts: 1, restore_notice_at: stamp, restore_notice_alerted_at: stamp,
      lift_keycast_version: 9,
    });
  });
});

describe('casSuspensionRecord', () => {
  it('applies the fields and bumps version when the version matches', async () => {
    await force(PK, 'active');
    expect(await casSuspensionRecord(DB, PK, 3, { status: 'lifting', attempts: 1, last_error: 'e', claimed_at: 'now' })).toBe(true);
    expect(await getSuspensionRecord(DB, PK)).toMatchObject({ status: 'lifting', attempts: 1, last_error: 'e', claimed_at: 'now', version: 4 });
  });

  it('returns false and changes nothing on a stale version', async () => {
    await force(PK, 'active');
    expect(await casSuspensionRecord(DB, PK, 2, { status: 'lifting' })).toBe(false);
    expect(await getSuspensionRecord(DB, PK)).toMatchObject({ status: 'active', version: 3 });
  });

  it('leaves a field alone when its value is undefined, and still bumps the version', async () => {
    await force(PK, 'active');
    await casSuspensionRecord(DB, PK, 3, { last_error: 'keep' });
    expect(await casSuspensionRecord(DB, PK, 4, { last_error: undefined, attempts: 2 })).toBe(true);
    expect(await getSuspensionRecord(DB, PK)).toMatchObject({ last_error: 'keep', attempts: 2, version: 5 });
  });

  it('can set a field to null', async () => {
    await force(PK, 'active');
    await casSuspensionRecord(DB, PK, 3, { last_error: 'x' });
    await casSuspensionRecord(DB, PK, 4, { last_error: null });
    expect((await getSuspensionRecord(DB, PK))!.last_error).toBeNull();
  });
});

describe('listInForceSuspensions', () => {
  it('returns active, lifting and cancelled_ban rows only (F16: lifting still suspended)', async () => {
    await force(PK, 'active');
    await force('1'.repeat(64), 'lifting');
    await force('2'.repeat(64), 'cancelled_ban');
    for (const [i, s] of ['keycast_pending', 'lifted', 'already_lifted', 'cancelled_unsuspend'].entries()) {
      await force(String(i + 3).repeat(64), s);
    }
    const rows = await listInForceSuspensions(DB);
    expect(rows.map(r => r.status).sort()).toEqual(['active', 'cancelled_ban', 'lifting']);
  });
});

describe('recordSuspensionDecision', () => {
  const decisions = () => DB.prepare('SELECT * FROM moderation_decisions').all();
  const reviewed = () => DB.prepare('SELECT * FROM moderation_targets WHERE target_id = ?').bind(PK).first();

  it('records a pubkey decision and marks it human reviewed when human', async () => {
    expect(await recordSuspensionDecision(DB, { pubkey: PK, action: 'suspend_user', reason: 'r', moderator: MOD, human: true })).toBe(true);
    const rows = (await decisions()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ target_type: 'pubkey', target_id: PK, action: 'suspend_user', reason: 'r', moderator_pubkey: MOD });
    expect(await reviewed()).toMatchObject({ ever_human_reviewed: 1 });
  });

  it('does not mark human reviewed when the timer wrote it', async () => {
    expect(await recordSuspensionDecision(DB, { pubkey: PK, action: 'auto_unsuspend_user', reason: 'ended', moderator: null, human: false })).toBe(true);
    expect((await decisions()).results).toHaveLength(1);
    expect(await reviewed()).toBeNull();
  });

  it('catches, logs and returns false on failure', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { prepare: () => { throw new Error('d1 down'); } } as unknown as D1Database;
    expect(await recordSuspensionDecision(broken, { pubkey: PK, action: 'a', reason: 'r', moderator: null, human: true })).toBe(false);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe('toSuspensionView', () => {
  it('maps a record to the shared view, showing lifting as active', async () => {
    await force(PK, 'lifting');
    const r = (await getSuspensionRecord(DB, PK))!;
    expect(toSuspensionView(r)).toEqual({ pubkey: PK, endsAt: END, status: 'active', setBy: null, setAt: '2026-01-01T00:00:00.000Z', changedAt: null, version: 3 });
    await force(PK2, 'cancelled_ban');
    expect(toSuspensionView((await getSuspensionRecord(DB, PK2))!).status).toBe('cancelled_ban');
  });
});
