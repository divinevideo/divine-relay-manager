// ABOUTME: Real-D1 route tests for suspending with an end time over /api/relay-rpc, and for
// ABOUTME: a manual unsuspend cancelling the timer. Relay, Keycast and notify are faked.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import worker from '../src/index';
import { ensureSchema } from '../src/db';
import { isHumanHandling } from '../../shared/handling';
import { DURATION_ERROR, formatSuspensionEnd, suspensionEndsAt } from '../../shared/suspension';
import { emptyManagementState, managementFake, suspension, type ManagementState } from '../src/test-helpers/management-fake';
import { markEndTold, runTimedSuspensionTick } from '../src/timed-suspensions';
import { liveSuspensionIo, tickSuspensionIo } from '../src/timed-suspensions-io';

const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
const PK = 'c3'.repeat(32);
const MOD = 'd4'.repeat(32);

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
afterEach(async () => {
  vi.restoreAllMocks();
  await DB.prepare('DELETE FROM age_review_cases').run();
  await DB.prepare('DELETE FROM timed_suspensions').run();
  await DB.prepare('DELETE FROM moderation_decisions').run();
});

function env() {
  return {
    ADMIN_API_KEY: 'k',
    ALLOWED_ORIGINS: 'https://app.example',
    RELAY_URL: 'wss://relay.example',
    NOSTR_NSEC: TEST_NSEC,
    MODERATION_ADMIN_URL: 'https://moderation.example',
    SERVICE_API_TOKEN: 'service-token',
    KEYCAST_URL: 'https://login.example',
    KEYCAST_SERVICE_TOKEN: 'keycast-token',
    MODERATOR_LOGIN_URL: 'https://login.example',
    SLACK_WEBHOOK_URL: 'https://hooks.example/services/T/B/x',
    ENVIRONMENT: 'test',
    // On, so every test outside the switch-off block sees today's behaviour.
    TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true',
    DB,
  } as never;
}
const envWithAutoLift = (value: string | undefined) =>
  ({ ...(env() as object), TIMED_SUSPENSION_AUTO_LIFT_ENABLED: value }) as never;

function setup(overrides: Partial<ManagementState> = {}) {
  const state: ManagementState = {
    ...emptyManagementState(),
    keycast: new Map([[PK, 'active']]),
    moderator: MOD,
    ...overrides,
  };
  return managementFake(state);
}

async function rpc(body: Record<string, unknown>, e: unknown = env()) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
  const res = await worker.fetch(new Request('https://api.example/api/relay-rpc', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': 'k',
      'X-Divine-Login-Token': 'tok',
      Origin: 'https://app.example',
    },
    body: JSON.stringify(body),
  }), e as never, ctx);
  const json = await res.json() as Record<string, unknown>;
  // Everything registered off the response path has finished before asserting.
  await Promise.allSettled(pending);
  return { status: res.status, json };
}

type Row = { status: string; ends_at: string | null; set_by: string | null; version: number; end_told: number; set_at: string };
const record = () => DB.prepare('SELECT * FROM timed_suspensions WHERE pubkey = ?').bind(PK).first<Row>();
const decisions = async () => (await DB.prepare(
  'SELECT action, reason, moderator_pubkey FROM moderation_decisions WHERE target_id = ? ORDER BY id',
).bind(PK).all<{ action: string; reason: string; moderator_pubkey: string | null }>()).results;

async function seedRecord(status: string, endsAt: string | null, endTold = 0, liftSuspendedAt: string | null = null) {
  await DB.prepare(
    `INSERT INTO timed_suspensions (pubkey, ends_at, status, set_by, set_at, end_told, lift_suspended_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?)`,
  ).bind(PK, endsAt, status, new Date().toISOString(), endTold, liftSuspendedAt).run();
}

describe('suspendpubkey with an end time', () => {
  it('suspend with 3 days stores the end, writes the decision, and states the end in the message', async () => {
    const fake = setup();
    const before = new Date();
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: { value: 3, unit: 'days' } } });
    const after = new Date();

    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
    const suspension = res.json.suspension as { endsAt: string; recorded: boolean; decisionRecorded: boolean };
    expect(suspension.recorded).toBe(true);
    expect(suspension.decisionRecorded).toBe(true);
    const lo = suspensionEndsAt({ value: 3, unit: 'days' }, before);
    const hi = suspensionEndsAt({ value: 3, unit: 'days' }, after);
    expect(suspension.endsAt >= lo && suspension.endsAt <= hi).toBe(true);

    expect(await record()).toMatchObject({ status: 'active', ends_at: suspension.endsAt, set_by: MOD });

    const rows = await decisions();
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe('suspend_user');
    expect(rows[0].reason).toContain(suspension.endsAt);
    expect(rows[0].moderator_pubkey).toBe(MOD);

    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENDED', recipientPubkey: PK, endsAt: suspension.endsAt });
    expect(fake.relayWrites()).toEqual([{ method: 'suspendpubkey', params: [PK, 'policy'] }]);
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
  });

  it('suspend with duration null stores an open-ended record and sends no endsAt', async () => {
    const fake = setup();
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: null } });

    expect(res.status).toBe(200);
    expect(res.json.suspension).toEqual({ endsAt: null, recorded: true, decisionRecorded: true });
    expect(await record()).toMatchObject({ status: 'active', ends_at: null });
    const rows = await decisions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'suspend_user', reason: 'Suspended by moderator, no end date' });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENDED');
    expect('endsAt' in fake.notifies[0]).toBe(false);
  });

  // Review Focus 5: the worker answers 400 before touching the relay.
  it.each([
    [{ value: 0, unit: 'days' }],
    [{ value: -1, unit: 'hours' }],
    [{ value: 1.5, unit: 'days' }],
    [{ value: '3', unit: 'days' }],
    [{ value: 366, unit: 'days' }],
    [{ value: 8761, unit: 'hours' }],
    [{ value: 3 }],
    [{ value: 3, unit: 'weeks' }],
    ['3 days'],
  ])('an invalid duration %j is refused before the relay is called', async (duration) => {
    const fake = setup();
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration } });

    expect(res.status).toBe(400);
    expect(res.json).toEqual({ success: false, error: DURATION_ERROR, code: 'invalid_duration' });
    expect(fake.rpcCalls).toHaveLength(0);
    expect(fake.keycastPuts).toHaveLength(0);
    expect(fake.notifies).toHaveLength(0);
    expect(await record()).toBeNull();
    expect(await decisions()).toHaveLength(0);
  });

  it('a legacy suspend (no field) replaces the record but writes no decision and adds no response field', async () => {
    const fake = setup();
    await seedRecord('active', '2030-01-01T00:00:00.000Z');
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'] });

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ success: true, result: true });
    expect(await record()).toMatchObject({ status: 'active', ends_at: null, set_by: MOD });
    expect(await decisions()).toHaveLength(0);
    expect(fake.notifies).toHaveLength(1);
    expect('endsAt' in fake.notifies[0]).toBe(false);
  });

  it('a record write failure keeps the suspend, reports recorded:false, and sends no endsAt', async () => {
    const fake = setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await DB.prepare('DROP TABLE timed_suspensions').run();
    try {
      const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: { value: 2, unit: 'hours' } } });

      expect(res.status).toBe(200);
      expect(res.json.success).toBe(true);
      expect(res.json.suspension).toMatchObject({ endsAt: null, recorded: false });
      expect(fake.relayWrites()).toEqual([{ method: 'suspendpubkey', params: [PK, 'policy'] }]);
      expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
      expect(fake.notifies).toHaveLength(1);
      expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENDED');
      expect('endsAt' in fake.notifies[0]).toBe(false);
      // The history must not claim an end that nothing will act on.
      const rows = await decisions();
      expect(rows).toHaveLength(1);
      expect(rows[0].reason).toContain('end date not saved');
      // The pre-check read and the write both failed, so nothing ruled out a lift in flight.
      expect(fake.alerts).toHaveLength(1);
      expect(fake.alerts[0]).toContain(PK);
    } finally {
      await ensureSchema(DB);
    }
  });

  it('a relay failure on suspend writes no record', async () => {
    const fake = setup({ fail: { suspendpubkey: true } });
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: { value: 3, unit: 'days' } } });

    expect(res.status).toBe(400);
    expect(res.json.success).toBe(false);
    expect(await record()).toBeNull();
    expect(await decisions()).toHaveLength(0);
    expect(fake.keycastPuts).toHaveLength(0);
    expect(fake.notifies).toHaveLength(0);
  });

  // F12: a re-suspend must not overwrite the timer's claim mid-lift.
  it('a re-suspend while the timer is lifting is refused with 409 before the relay is called', async () => {
    const fake = setup();
    await seedRecord('lifting', '2026-01-01T00:00:00.000Z');
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: { value: 3, unit: 'days' } } });

    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ success: false, code: 'suspension_ending' });
    expect(fake.rpcCalls).toHaveLength(0);
    expect(fake.keycastPuts).toHaveLength(0);
    expect(fake.notifies).toHaveLength(0);
    expect(await record()).toMatchObject({ status: 'lifting', ends_at: '2026-01-01T00:00:00.000Z' });
    expect(await decisions()).toHaveLength(0);
  });

  it('a legacy re-suspend while the timer is lifting is refused the same way', async () => {
    const fake = setup();
    await seedRecord('lifting', '2026-01-01T00:00:00.000Z');
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'] });

    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ success: false, code: 'suspension_ending' });
    expect(fake.rpcCalls).toHaveLength(0);
  });

  it('a re-suspend after the relay lift (keycast_pending) replaces the record', async () => {
    setup();
    await seedRecord('keycast_pending', '2026-01-01T00:00:00.000Z');
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: null } });

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ recorded: true });
    expect(await record()).toMatchObject({ status: 'active', ends_at: null });
  });

  // F12's narrow race: the timer claims the row while the relay suspend is in flight. Its lift
  // is conditional, so it normally will not lift this suspend, but a suspend
  // within a minute of the record's last change can be, so neither text promises it. The claim is left alone, the moderator gets the same 409 as
  // the pre-check, nothing is sent to the person or Keycast, the history says what happened,
  // and the team is alerted to check the account.
  it.each([
    ['with an end', { suspension: { duration: { value: 3, unit: 'days' } } }],
    ['legacy (no field)', {}],
  ])('a timer claim landing during the relay call (%s) is refused with 409, sends nothing, and is recorded and alerted', async (_label, extra) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await seedRecord('active', '2026-01-01T00:00:00.000Z');
    const fake = setup({
      before: {
        suspendpubkey: async () => {
          await DB.prepare(`UPDATE timed_suspensions SET status = 'lifting', claimed_at = ? WHERE pubkey = ?`)
            .bind(new Date().toISOString(), PK).run();
        },
      },
    });
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], ...extra });

    expect(res.status).toBe(409);
    expect(res.json).toEqual({
      success: false,
      error: 'This suspension is ending now. Check again in a few minutes.',
      code: 'suspension_ending',
    });
    expect(fake.relayWrites()).toEqual([{ method: 'suspendpubkey', params: [PK, 'policy'] }]);
    expect(await record()).toMatchObject({ status: 'lifting', ends_at: '2026-01-01T00:00:00.000Z' });
    expect(fake.notifies).toHaveLength(0);
    expect(fake.keycastPuts).toHaveLength(0);
    const rows = await decisions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'suspend_user', moderator_pubkey: MOD });
    expect(rows[0].reason).toMatch(new RegExp('^Suspended by moderator while a timed lift was in progress\\. '
      + 'The timer lifts only the suspension it read, so it normally will not lift this one, unless it read the relay '
      + 'after this suspend landed; it holds back its restored message and Keycast activate if it sees this suspension\\.'));
    expect(rows[0].reason).not.toContain('The timer will not lift');
    expect(rows[0].reason).not.toContain('may undo');
    expect(fake.alerts).toHaveLength(1);
    expect(fake.alerts[0]).toContain(PK);
    expect(fake.alerts[0]).toContain('normally will not lift the new one, unless it read the relay after this suspend landed');
    expect(fake.alerts[0]).not.toContain('The timer will not lift');
    expect(fake.alerts[0]).toContain('check the account');
    expect(fake.alerts[0]).toContain('Keycast is active');
    expect(fake.alerts[0]).toContain('restored message');
    expect(fake.alerts[0]).not.toContain('may undo');
    expect(errors.mock.calls.some(c => String(c[0]).includes('lifting') && String(c[0]).includes(PK))).toBe(true);
  });
});

// A re-suspend over an overdue timer, whose new record the tick cannot see yet (or ever). The old
// end date must not lift the new suspension.
describe('a re-suspend the timer\'s record does not know about', () => {
  const OLD = '2026-01-01T00:00:00.000Z';
  const overdue = async () => {
    await seedRecord('active', '2026-01-02T00:00:00.000Z');
    await DB.prepare('UPDATE timed_suspensions SET set_at = ? WHERE pubkey = ?').bind(OLD, PK).run();
  };
  const tick = () => runTimedSuspensionTick(
    { DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true' },
    liveSuspensionIo(env(), async () => { throw new Error('the tick must not notify'); }),
  );
  const suspended = () => setup({ suspended: new Map([[PK, suspension('policy', OLD)]]), keycast: new Map([[PK, 'suspended']]) });

  it('lands on the relay but answers an error: the old end date lifts nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = suspended();
    await overdue();
    fake.state.before = { suspendpubkey: async () => {
      fake.state.suspended.set(PK, suspension('policy', new Date().toISOString()));
    } };
    fake.state.fail = { suspendpubkey: true };
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: THREE_DAYS } });
    expect(res.status).toBe(400);

    const summary = await tick();

    expect(summary).toMatchObject({ lifted: 0, failed: 1 });
    expect(fake.state.suspended.has(PK)).toBe(true);
    expect(fake.keycastPuts).toEqual([]);
  });

  it('lands, then a whole tick runs before its record is saved: it stays suspended until the new end', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = suspended();
    await overdue();
    fake.state.before = { suspendpubkey: async () => {
      fake.state.suspended.set(PK, suspension('policy', new Date().toISOString()));
      await tick();
    } };
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: THREE_DAYS } });

    expect(res.status).toBe(200);
    // The fake suspends again when it answers, so the proof is that no lift was ever sent.
    expect(fake.relayWrites().map(c => c.method)).toEqual(['suspendpubkey']);
    expect(await record()).toMatchObject({ status: 'active', ends_at: (res.json.suspension as { endsAt: string }).endsAt });
    expect(fake.keycastPuts.map(k => k.status)).toEqual(['suspended']);
  });
});

describe('the suspension message follows what the person was last told', () => {
  const dated = { method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: { value: 3, unit: 'days' } } };
  const undated = { method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: null } };

  it('a dated suspend with lifting on sends the dated notice and marks end_told once accepted', async () => {
    const fake = setup();
    const res = await rpc(dated);
    const endsAt = (res.json.suspension as { endsAt: string }).endsAt;
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENDED', endsAt });
    expect(await record()).toMatchObject({ end_told: 1, ends_at: endsAt });
  });

  it('a dated notice answered dm_sent false leaves end_told 0', async () => {
    const fake = setup({ notifyAnswer: { dm_sent: false } });
    await rpc(dated);
    expect(fake.notifies).toHaveLength(1);
    expect((await record())?.end_told).toBe(0);
  });

  it('an undated re-suspend after a told date sends exactly one withdrawal and clears end_told', async () => {
    const fake = setup();
    await seedRecord('active', '2030-01-01T00:00:00.000Z', 1);
    await rpc(undated);
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENSION_CHANGED');
    expect(fake.notifies[0].endDateWithdrawn).toBe(true);
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect(await record()).toMatchObject({ end_told: 0, ends_at: null });
  });

  it('an undated re-suspend over an already_lifted record that was told sends the withdrawal', async () => {
    const fake = setup();
    await seedRecord('already_lifted', '2030-01-01T00:00:00.000Z', 1);
    await rpc(undated);
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENSION_CHANGED');
    expect((await record())?.end_told).toBe(0);
  });

  it('an undated re-suspend when never told sends the plain notice', async () => {
    const fake = setup();
    await seedRecord('active', '2030-01-01T00:00:00.000Z', 0);
    await rpc(undated);
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENDED');
    expect('endDateWithdrawn' in fake.notifies[0]).toBe(false);
    expect((await record())?.end_told).toBe(0);
  });

  it('an undated suspend with no previous row sends the plain notice', async () => {
    const fake = setup();
    await rpc(undated);
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENDED');
    expect('endDateWithdrawn' in fake.notifies[0]).toBe(false);
  });

  it('a withdrawal goes out while lifting is off when the flag is 1', async () => {
    const fake = setup();
    await seedRecord('active', '2030-01-01T00:00:00.000Z', 1);
    await rpc(undated, envWithAutoLift('false'));
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENSION_CHANGED');
    expect((await record())?.end_told).toBe(0);
  });

  it('a dated suspend while lifting is off sends the plain notice and leaves end_told 0', async () => {
    const fake = setup();
    await rpc(dated, envWithAutoLift('false'));
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENDED');
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect((await record())?.end_told).toBe(0);
  });

  it('a dated suspend while lifting is off over a told date sends the withdrawal and clears end_told', async () => {
    const fake = setup();
    await seedRecord('active', '2030-01-01T00:00:00.000Z', 1);
    await rpc(dated, envWithAutoLift('false'));
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENSION_CHANGED');
    expect(fake.notifies[0].endDateWithdrawn).toBe(true);
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect((await record())?.end_told).toBe(0);
  });

  it('a withdrawal that is not accepted leaves end_told 1', async () => {
    const fake = setup({ fail: { notify: true } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await seedRecord('active', '2030-01-01T00:00:00.000Z', 1);
    await rpc(undated);
    expect(fake.notifies).toHaveLength(1);
    expect((await record())?.end_told).toBe(1);
  });

  it('a late dated acknowledgement for a replaced record marks nothing', async () => {
    setup();
    const first = await rpc(dated);
    const firstEnds = (first.json.suspension as { endsAt: string }).endsAt;
    const firstRow = await record();
    await new Promise(r => setTimeout(r, 5));
    await rpc(undated);
    const before = await record();
    expect(await markEndTold(DB, { pubkey: PK, setAt: firstRow!.set_at, endsAt: firstEnds }, 1)).toBe(false);
    expect(await record()).toEqual(before);
  });

  it('a failed record write sends today\'s notice and no withdrawal', async () => {
    const fake = setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await DB.prepare('DROP TABLE timed_suspensions').run();
    try {
      await rpc(undated);
      expect(fake.notifies).toHaveLength(1);
      expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENDED');
    } finally {
      await ensureSchema(DB);
    }
  });
});

describe('unsuspendpubkey and the timer', () => {
  it('manual unsuspend cancels an active record and sends one ACCOUNT_RESTORED', async () => {
    const fake = setup({ keycast: new Map([[PK, 'suspended']]), suspended: new Map([[PK, suspension('policy')]]) });
    await seedRecord('active', '2030-01-01T00:00:00.000Z');
    const res = await rpc({ method: 'unsuspendpubkey', params: [PK] });

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ success: true, result: true });
    expect(await record()).toMatchObject({ status: 'cancelled_unsuspend', ends_at: '2030-01-01T00:00:00.000Z' });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_RESTORED', recipientPubkey: PK });
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', actor: MOD }]);
    // Unconditional: neither precondition rides on a moderator's restore.
    expect(fake.keycastBodies.map(b => JSON.parse(b))).toEqual([{ status: 'active', actor: MOD }]);
    expect(fake.state.keycast.get(PK)).toBe('active');
  });

  it('manual unsuspend with no record still restores once', async () => {
    const fake = setup({ keycast: new Map([[PK, 'suspended']]) });
    const res = await rpc({ method: 'unsuspendpubkey', params: [PK] });

    expect(res.status).toBe(200);
    expect(await record()).toBeNull();
    expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_RESTORED']);
    expect(fake.keycastPuts).toHaveLength(1);
  });

  // The Suspended tab offers Unsuspend on a banned row. Keycast activate is the same call
  // unban uses, so restoring there would lift the Keycast ban while the relay ban stands,
  // and "restored" would be untrue.
  it('manual unsuspend of a banned account sends no ACCOUNT_RESTORED and leaves Keycast banned', async () => {
    const fake = setup({ banned: new Set([PK]), keycast: new Map([[PK, 'banned']]), suspended: new Map([[PK, suspension('policy')]]) });
    await seedRecord('cancelled_ban', '2030-01-01T00:00:00.000Z');
    const res = await rpc({ method: 'unsuspendpubkey', params: [PK] });

    expect(res.status).toBe(200);
    // The moderator's own unconditional method, forwarded as sent; never unsuspendpubkeyif.
    expect(fake.relayWrites()).toEqual([{ method: 'unsuspendpubkey', params: [PK] }]);
    expect(await record()).toMatchObject({ status: 'cancelled_unsuspend' });
    expect(fake.notifies).toEqual([]);
    expect(fake.keycastPuts).toEqual([]);
    expect(fake.state.keycast.get(PK)).toBe('banned');
    expect(fake.alerts).toEqual([]);
  });

  it('manual unsuspend with an unreadable ban list restores nothing and alerts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = setup({ keycast: new Map([[PK, 'suspended']]), suspended: new Map([[PK, suspension('policy')]]),
      fail: { listbannedpubkeys: true } });
    const res = await rpc({ method: 'unsuspendpubkey', params: [PK] });

    expect(res.status).toBe(200);
    expect(fake.notifies).toEqual([]);
    expect(fake.keycastPuts).toEqual([]);
    expect(fake.alerts).toHaveLength(1);
    expect(fake.alerts[0]).toContain(PK);
    expect(fake.alerts[0]).toContain('[test]');
  });

  it('a relay failure on unsuspend leaves the record active and sends nothing', async () => {
    const fake = setup({ fail: { unsuspendpubkey: true } });
    await seedRecord('active', '2030-01-01T00:00:00.000Z');
    const res = await rpc({ method: 'unsuspendpubkey', params: [PK] });

    expect(res.status).toBe(400);
    expect(await record()).toMatchObject({ status: 'active' });
    expect(fake.notifies).toHaveLength(0);
    expect(fake.keycastPuts).toHaveLength(0);
  });
});


// ---------------------------------------------------------------------------
// B5: change a suspension's end date, and list timed suspensions.
// ---------------------------------------------------------------------------

async function call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, e: unknown = env()) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
  const res = await worker.fetch(new Request(`https://api.example${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': 'k',
      'X-Divine-Login-Token': 'tok',
      Origin: 'https://app.example',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }), e as never, ctx);
  const json = await res.json() as Record<string, unknown>;
  await Promise.allSettled(pending);
  return { status: res.status, json };
}
const changeEnd = (body: Record<string, unknown>, e?: unknown) => call('POST', '/api/suspensions/end', body, e);
const THREE_DAYS = { value: 3, unit: 'days' };

async function seedAgeCase() {
  await DB.prepare(
    `INSERT INTO age_review_cases (id, pubkey, state, deadline_at, clock_paused, version)
     VALUES ('c1', ?, 'restricted_pending_user_response', ?, 0, 0)`,
  ).bind(PK, new Date(Date.now() + 864e5).toISOString()).run();
}

describe('POST /api/suspensions/end', () => {
  it('changes an active record\'s end, writes change_suspension_end, and sends ACCOUNT_SUSPENSION_CHANGED with the new end', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension('policy')]]) });
    const old = '2030-01-01T00:00:00.000Z';
    await seedRecord('active', old);
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });

    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
    expect(res.json.decisionRecorded).toBe(true);
    const endsAt = res.json.endsAt as string;
    expect(endsAt).toMatch(/Z$/);
    expect(await record()).toMatchObject({ status: 'active', ends_at: endsAt });
    const rows = await decisions();
    expect(rows).toEqual([{ action: 'change_suspension_end', reason: `Ends ${endsAt}; was ${old}`, moderator_pubkey: MOD }]);
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, endsAt });
    expect(fake.relayWrites()).toEqual([]);
    expect(fake.keycastPuts).toEqual([]);
  });

  // A record still aimed at an older relay suspension (a failed lift's target) while the relay
  // lists a newer one whose record write failed: the new end is for the newer one, so the old
  // target is cleared and the timer lifts the suspension the moderator gave this end to.
  it('binds the new end to the suspension it read on the relay, clearing an older lift target', async () => {
    setup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord('active', '2030-01-01T00:00:00.000Z');
    await DB.prepare('UPDATE timed_suspensions SET attempts = 1, lift_suspended_at = ? WHERE pubkey = ?')
      .bind('2026-11-30T12:00:00.000Z', PK).run();
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });

    expect(res.status).toBe(200);
    expect(await record()).toMatchObject({ status: 'active', ends_at: res.json.endsAt, lift_suspended_at: null });
  });

  it('Change end date marks end_told once the notice is accepted', async () => {
    setup({ suspended: new Map([[PK, suspension('policy')]]) });
    await seedRecord('active', '2030-01-01T00:00:00.000Z', 0);
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(await record()).toMatchObject({ end_told: 1, ends_at: res.json.endsAt });
  });

  it('Change end date answered dm_sent false leaves end_told 0', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension('policy')]]), notifyAnswer: { dm_sent: false } });
    await seedRecord('active', '2030-01-01T00:00:00.000Z', 0);
    await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(fake.notifies).toHaveLength(1);
    expect((await record())?.end_told).toBe(0);
  });

  it('adds an end date to a suspended account with no record', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]) });
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });

    expect(res.status).toBe(200);
    expect(await record()).toMatchObject({ status: 'active', ends_at: res.json.endsAt, set_by: MOD });
    expect((await decisions())[0].reason).toBe(`Ends ${res.json.endsAt}; was no end date`);
    expect(fake.notifies).toHaveLength(1);
  });

  it('refuses a non-canonical pubkey with 400 invalid_pubkey', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]) });
    const res = await changeEnd({ pubkey: PK.toUpperCase(), duration: THREE_DAYS });
    expect(res.status).toBe(400);
    expect(res.json.code).toBe('invalid_pubkey');
    expect(fake.notifies).toEqual([]);
  });

  it.each(['not json', 'null', '[]', '"text"', '3', 'false'])(
    'refuses a non-object request body (%s) with 400 invalid_body', async (body) => {
      const fake = setup({ suspended: new Map([[PK, suspension(null)]]) });
      const res = await worker.fetch(new Request('https://api.example/api/suspensions/end', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'k', 'X-Divine-Login-Token': 'tok', Origin: 'https://app.example' },
        body,
      }), env(), { waitUntil: () => {} } as unknown as ExecutionContext);
      expect(res.status).toBe(400);
      expect((await res.json() as { code: string }).code).toBe('invalid_body');
      expect(fake.relayWrites()).toEqual([]);
      expect(fake.notifies).toEqual([]);
    },
  );

  it.each([[{ value: 0, unit: 'days' }], [{ value: 1.5, unit: 'hours' }], [null], [undefined]])(
    'refuses duration %j with 400 invalid_duration', async (duration) => {
      setup({ suspended: new Map([[PK, suspension(null)]]) });
      const res = await changeEnd({ pubkey: PK, duration });
      expect(res.status).toBe(400);
      expect(res.json.code).toBe('invalid_duration');
      expect(res.json.error).toBe(DURATION_ERROR);
    });

  it('answers 503 without a DB binding', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]) });
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS }, { ...(env() as object), DB: undefined });
    expect(res.status).toBe(503);
    expect(fake.notifies).toEqual([]);
  });

  it('returns a retryable error without sending a notice when saving the end date fails', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]) });
    await seedRecord('active', null);
    const unavailable = new Proxy(DB, {
      get(target, key) {
        if (key !== 'prepare') return Reflect.get(target, key);
        return (sql: string) => {
          if (/UPDATE timed_suspensions\s+SET ends_at/.test(sql)) throw new Error('D1 unavailable');
          return target.prepare(sql);
        };
      },
    });
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS }, { ...(env() as object), DB: unavailable });
    expect(res.status).toBe(503);
    expect(res.json.code).toBe('db_unavailable');
    expect((await record())?.ends_at).toBeNull();
    expect(await decisions()).toEqual([]);
    expect(fake.notifies).toEqual([]);
  });

  it('refuses with the age-review 409 while the account has an open case', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]) });
    await seedRecord('active', null);
    await seedAgeCase();
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('age_review_active');
    expect((await record())?.ends_at).toBeNull();
    expect(await decisions()).toEqual([]);
    expect(fake.notifies).toEqual([]);
  });

  // H3 (hm21): the timer never lifts an age_review relay row (that is the age-review flow's), so
  // an end date there would tell the person "your suspension now ends on…" for a lift that never
  // comes. Reached with no open case: a denied case bans the account and leaves the row behind.
  it('refuses an age_review relay row with no open case, and sends no message', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension('age_review')]]) });
    await seedRecord('active', FUTURE_END);
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });

    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({
      success: false, code: 'age_review_suspension',
      error: 'This suspension is from age review, so it has no end date to change.',
    });
    expect(fake.notifies).toHaveLength(0);
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END, version: 0 });
    expect(await decisions()).toHaveLength(0);
  });

  it('refuses with 409 account_banned when the relay ban list has the account', async () => {
    const fake = setup({ banned: new Set([PK]), suspended: new Map([[PK, suspension(null)]]) });
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('account_banned');
    expect(await record()).toBeNull();
    expect(await decisions()).toEqual([]);
    expect(fake.notifies).toEqual([]);
  });

  it('refuses with 409 account_banned when only Keycast has the ban (F17)', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]), keycast: new Map([[PK, 'banned']]) });
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('account_banned');
    expect(await record()).toBeNull();
    expect(fake.notifies).toEqual([]);
  });

  it('proceeds when the Keycast status cannot be read', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]), fail: { keycast_get: true } });
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(res.status).toBe(200);
    expect(fake.notifies).toHaveLength(1);
  });

  it('refuses with 409 not_suspended when the relay does not list the account', async () => {
    const fake = setup();
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('not_suspended');
    expect(await record()).toBeNull();
    expect(await decisions()).toEqual([]);
    expect(fake.notifies).toEqual([]);
  });

  it('answers 503 status_unavailable, never not_suspended, when the suspension list cannot be read', async () => {
    const fake = setup({ fail: { listsuspendedpubkeys: true } });
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(res.status).toBe(503);
    expect(res.json.code).toBe('status_unavailable');
    expect(await record()).toBeNull();
    expect(fake.notifies).toEqual([]);
  });

  it('answers 503 status_unavailable when the ban list cannot be read', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]), fail: { listbannedpubkeys: true } });
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(res.status).toBe(503);
    expect(res.json.code).toBe('status_unavailable');
    expect(await record()).toBeNull();
    expect(fake.notifies).toEqual([]);
  });

  it.each(['lifting', 'keycast_pending'])('refuses while the record is %s and leaves ends_at unchanged', async (status) => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]) });
    const old = '2030-01-01T00:00:00.000Z';
    await seedRecord(status, old);
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('suspension_ending');
    expect(await record()).toMatchObject({ status, ends_at: old });
    expect(await decisions()).toEqual([]);
    expect(fake.notifies).toEqual([]);
  });

  it('refuses with 409 conflict when the record changes under the write', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension(null)]]) });
    await seedRecord('active', null);
    // A second moderator's change lands between this request's read of the row and its guarded write.
    const racing = new Proxy(DB, {
      get(target, key) {
        if (key !== 'prepare') { const v = Reflect.get(target, key); return typeof v === 'function' ? v.bind(target) : v; }
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!/UPDATE timed_suspensions\s+SET ends_at/.test(sql)) return stmt;
          return {
            bind: (...args: unknown[]) => {
              const bound = stmt.bind(...args);
              // The guarded write reads its RETURNING row through first().
              return { first: async <T,>() => {
                await DB.prepare('UPDATE timed_suspensions SET version = version + 1').run();
                return bound.first<T>();
              } };
            },
          };
        };
      },
    });
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS }, { ...(env() as object), DB: racing });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('conflict');
    expect((await record())?.ends_at).toBeNull();
    expect(await decisions()).toEqual([]);
    expect(fake.notifies).toEqual([]);
  });
});

describe('GET /api/suspensions', () => {
  it('lists active, lifting and cancelled_ban records only, as TimedSuspensionView', async () => {
    const PK2 = 'e5'.repeat(32); const PK3 = 'f6'.repeat(32); const PK4 = 'a7'.repeat(32); const PK5 = 'b8'.repeat(32);
    const at = '2031-01-01T00:00:00.000Z';
    const ins = (pk: string, st: string) => DB.prepare(
      `INSERT INTO timed_suspensions (pubkey, ends_at, status, set_by, set_at) VALUES (?, ?, ?, ?, ?)`,
    ).bind(pk, at, st, MOD, '2030-01-01T00:00:00.000Z').run();
    await ins(PK, 'active'); await ins(PK2, 'cancelled_ban'); await ins(PK3, 'lifting');
    await ins(PK4, 'lifted'); await ins(PK5, 'cancelled_unsuspend');
    const res = await call('GET', '/api/suspensions');
    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
    const list = res.json.suspensions as Array<Record<string, unknown>>;
    expect(list.map(v => v.pubkey).sort()).toEqual([PK, PK2, PK3].sort());
    expect(list.find(v => v.pubkey === PK)).toEqual({
      pubkey: PK, endsAt: at, status: 'active', setBy: MOD, setAt: '2030-01-01T00:00:00.000Z', changedAt: null, version: 0,
    });
    expect(list.find(v => v.pubkey === PK2)?.status).toBe('cancelled_ban');
    expect(list.find(v => v.pubkey === PK3)?.status).toBe('active');
  });

  it('answers 503 without a DB binding', async () => {
    const res = await call('GET', '/api/suspensions', undefined, { ...(env() as object), DB: undefined });
    expect(res.status).toBe(503);
  });
});

// ---------------------------------------------------------------------------
// B7: an unban asks what happens to a running suspension.
// ---------------------------------------------------------------------------

// Minute-aligned, relative to now (F2): never a real-clock literal that can go stale.
const minuteAhead = (ms: number) => new Date(Math.ceil((Date.now() + ms) / 60_000) * 60_000).toISOString();
const FUTURE_END = minuteAhead(3 * 864e5);
const PAST_END = minuteAhead(-864e5);
const unban = (suspensionChoice?: unknown) =>
  rpc({ method: 'unbanpubkey', params: [PK], ...(suspensionChoice !== undefined && { suspensionChoice }) });
const bannedSetup = (overrides: Partial<ManagementState> = {}) => setup({
  banned: new Set([PK]), keycast: new Map([[PK, 'banned']]), ...overrides,
});
const suspendedSetup = (overrides: Partial<ManagementState> = {}) => bannedSetup({
  suspended: new Map([[PK, suspension('policy')]]), ...overrides,
});

describe('unbanpubkey and a running suspension', () => {
  it('not suspended: Keycast active, state not_suspended, and an in-force record goes already_lifted', async () => {
    const fake = bannedSetup();
    await seedRecord('cancelled_ban', FUTURE_END);
    const res = await unban();

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'not_suspended' });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', actor: MOD }]);
    expect(await record()).toMatchObject({ status: 'already_lifted' });
    expect(fake.notifies).toHaveLength(0);
    expect(await decisions()).toHaveLength(0);
  });

  it('unban of an account the relay reports not suspended closes the record and clears end_told', async () => {
    bannedSetup();
    await seedRecord('cancelled_ban', FUTURE_END, 1);
    const res = await rpc({ method: 'unbanpubkey', params: [PK], suspensionChoice: 'resume', suspensionVersion: 0 });
    expect(res.json.suspension).toMatchObject({ state: 'not_suspended' });
    expect(await record()).toMatchObject({ status: 'already_lifted', end_told: 0 });
  });

  // A record the timer closed as replaced keeps the flag while the newer suspension stands. The
  // relay no longer suspending the account means that one has ended too, so the flag goes, even
  // though the dialog lists no record (an ended one is not in force) and nothing is closed.
  it.each([
    ['a dialog that listed no record', null],
    ['a caller that sends no version', undefined],
  ])('unban of an account no longer suspended clears end_told left on an ended record, for %s', async (_l, version) => {
    bannedSetup();
    await seedRecord('already_lifted', FUTURE_END, 1, '2026-11-30T12:00:00.000Z');
    const res = await rpc({
      method: 'unbanpubkey', params: [PK], ...(version !== undefined && { suspensionVersion: version }),
    });
    expect(res.json.suspension).toMatchObject({ state: 'not_suspended' });
    expect(await record()).toMatchObject({ status: 'already_lifted', end_told: 0, version: 0 });
  });

  it('an unban whose close loses to a changed record keeps end_told', async () => {
    bannedSetup();
    // A lift in progress is left to the tick: the close does not apply, so the flag stays.
    await seedRecord('lifting', FUTURE_END, 1);
    const res = await rpc({ method: 'unbanpubkey', params: [PK], suspensionChoice: 'resume' });
    expect(res.json.suspension).toMatchObject({ state: 'not_suspended' });
    expect(await record()).toMatchObject({ status: 'lifting', end_told: 1 });
  });

  it.each([
    ['a pinned version', 0],
    ['no version', undefined],
  ])('an unban with %s whose close loses to a replacement close keeps end_told', async (_l, version) => {
    await seedRecord('cancelled_ban', FUTURE_END, 1, '2026-11-30T12:00:00.000Z');
    bannedSetup({
      before: {
        listsuspendedpubkeys: async () => {
          // The timer closes the row as replaced (version 1, already_lifted, end_told=1) after
          // the pre-read saw the live row and before unban writes its close.
          await DB.prepare(`UPDATE timed_suspensions SET status = 'already_lifted', version = 1 WHERE pubkey = ?`)
            .bind(PK).run();
        },
      },
    });
    const res = await rpc({
      method: 'unbanpubkey', params: [PK], suspensionChoice: 'resume',
      ...(version !== undefined && { suspensionVersion: version }),
    });
    expect(res.json.suspension).toMatchObject({ state: 'not_suspended' });
    expect(await record()).toMatchObject({ status: 'already_lifted', end_told: 1, version: 1 });
  });

  it('an unreadable suspended list: Keycast untouched, record untouched, state unknown, and an alert', async () => {
    const fake = bannedSetup({ fail: { listsuspendedpubkeys: true } });
    await seedRecord('cancelled_ban', FUTURE_END);
    const res = await unban('end_now');

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(fake.keycastPuts).toHaveLength(0);
    expect(fake.notifies).toHaveLength(0);
    expect(fake.relayWrites().map(c => c.method)).toEqual(['unbanpubkey']);
    expect(await record()).toMatchObject({ status: 'cancelled_ban' });
    // Callers that never show the outcome (moderation-service allow_pubkey, EventDetail)
    // would otherwise leave the account Keycast-banned with no trace.
    expect(fake.alerts).toHaveLength(1);
    expect(fake.alerts[0]).toContain(PK);
    expect(fake.alerts[0]).toContain('[test]');
  });

  it('a version race on resume is unknown but sends no alert: the list was read', async () => {
    const fake = suspendedSetup();
    await seedRecord('lifting', FUTURE_END);
    const res = await unban();
    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(fake.alerts).toEqual([]);
  });

  it('default (no choice) resumes: Keycast suspended, record active, CHANGED with the original end, no decision row', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    const res = await unban();

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, endsAt: FUTURE_END });
    expect(await decisions()).toHaveLength(0);
  });

  it.each([undefined, 'resume'])('resume leaves an unchanged end alone: changed_by and changed_at stay as they were (choice %s)', async (choice) => {
    suspendedSetup();
    await seedRecord('active', FUTURE_END);
    await unban(choice);
    const row = await DB.prepare('SELECT changed_by, changed_at FROM timed_suspensions WHERE pubkey = ?').bind(PK)
      .first<{ changed_by: string | null; changed_at: string | null }>();
    expect(row).toEqual({ changed_by: null, changed_at: null });
  });

  // G5: a change-end landing between the resume's read and its write must win, not be
  // overwritten with the end the resume read.
  it.each(['active', 'cancelled_ban'])('resume of an %s record never overwrites a change that landed after its read', async (status) => {
    const fake = suspendedSetup();
    await seedRecord(status, FUTURE_END);
    const OTHER = '2031-06-01T00:00:00.000Z';
    let reads = 0;
    const racingDb = new Proxy(DB, {
      get(target, prop) {
        if (prop !== 'prepare') return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.startsWith('SELECT * FROM timed_suspensions WHERE pubkey = ?')) return stmt;
          return {
            bind: (...args: unknown[]) => ({
              first: async () => {
                const row = await stmt.bind(...args).first();
                if (reads++ === 0) {
                  await target.prepare(`UPDATE timed_suspensions SET ends_at = ?, status = 'active', version = version + 1 WHERE pubkey = ?`)
                    .bind(OTHER, PK).run();
                }
                return row;
              },
            }),
          };
        };
      },
    });
    const res = await call('POST', '/api/relay-rpc', { method: 'unbanpubkey', params: [PK] }, { ...(env() as object), DB: racingDb });

    expect(reads).toBeGreaterThan(0);
    expect(await record()).toMatchObject({ status: 'active', ends_at: OTHER });
    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(fake.notifies).toHaveLength(0);
  });

  it('records a default timer restart without counting it as human handling', async () => {
    suspendedSetup();
    await seedRecord('cancelled_ban', FUTURE_END);
    const res = await unban();

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    const rows = await decisions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'resume_suspension_timer', moderator_pubkey: MOD });
    expect(rows[0].reason).toBe(
      `Unbanned; suspension resumed until ${formatSuspensionEnd(FUTURE_END)} (no choice sent; the ban had paused the timer)`);
    expect(isHumanHandling(rows[0])).toBe(false);
  });

  it('resume with an explicit choice writes a change_suspension_end decision naming the end', async () => {
    suspendedSetup();
    await seedRecord('active', FUTURE_END);
    const res = await unban('resume');

    expect((res.json.suspension as { decisionRecorded?: boolean }).decisionRecorded).toBe(true);
    const rows = await decisions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'change_suspension_end', moderator_pubkey: MOD });
    expect(rows[0].reason).toBe(`Unbanned; suspension resumed until ${formatSuspensionEnd(FUTURE_END)}`);
  });

  it('resuming a cancelled_ban record makes it active with the same end', async () => {
    const fake = suspendedSetup();
    await seedRecord('cancelled_ban', FUTURE_END);
    const res = await unban('resume');

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END });
    expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_SUSPENSION_CHANGED']);
    // The explicit choice's own row only, not the default's as well.
    expect((await decisions()).map(r => r.reason)).toEqual([`Unbanned; suspension resumed until ${formatSuspensionEnd(FUTURE_END)}`]);
  });

  // The H3 sibling: the timer never lifts an age_review relay row, so "your suspension now ends
  // on…" would announce a lift that never comes. The resume itself still goes ahead.
  it.each([['the default', undefined], ['an explicit resume', 'resume']])('%s over an age_review relay row sends no end-date message', async (_label, choice) => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('age_review')]]) });
    await seedRecord('active', FUTURE_END);
    const res = await unban(choice);

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(fake.notifies).toHaveLength(0);
  });

  it('resuming a cancelled_ban record whose end is already past sends no message', async () => {
    const fake = suspendedSetup();
    await seedRecord('cancelled_ban', PAST_END);
    const res = await unban('resume');

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: PAST_END });
    expect(await record()).toMatchObject({ status: 'active', ends_at: PAST_END });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(fake.notifies).toHaveLength(0);
  });

  // With lifting on, the next tick lifts a passed end and sends the restored message, so the
  // told date is not withdrawn here.
  it('resuming a cancelled_ban record whose told end is already past sends no message while lifting is on', async () => {
    const fake = suspendedSetup();
    await seedRecord('cancelled_ban', PAST_END, 1);
    await unban('resume');
    expect(fake.notifies).toHaveLength(0);
    expect((await record())?.end_told).toBe(1);
  });

  // A told flag over no end means an earlier withdrawal was not accepted; the resume sends it,
  // as an undated suspend does.
  it('resuming a told record with no end while lifting is on sends the withdrawal and clears the flag', async () => {
    const fake = suspendedSetup();
    await seedRecord('cancelled_ban', null, 1);
    const res = await unban('resume');

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, endDateWithdrawn: true });
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect(await record()).toMatchObject({ status: 'active', ends_at: null, end_told: 0 });
  });

  it('resuming a cancelled_ban record with no end makes it active, with no message', async () => {
    const fake = suspendedSetup();
    await seedRecord('cancelled_ban', null);
    const res = await unban('resume');

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(await record()).toMatchObject({ status: 'active', ends_at: null });
    expect(fake.notifies).toHaveLength(0);
  });

  it('resume with no record suspends in Keycast only and writes no record', async () => {
    const fake = suspendedSetup();
    const res = await unban();

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(await record()).toBeNull();
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(fake.notifies).toHaveLength(0);
  });

  it('unban resume marks end_told once the dated notice is accepted', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END, 0);
    await unban('resume');
    expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_SUSPENSION_CHANGED']);
    expect(await record()).toMatchObject({ end_told: 1, ends_at: FUTURE_END });
  });

  // A record still aimed at an older relay suspension (a failed lift's target) while the relay
  // lists a newer one whose record write failed: the end the person is told on resume is for
  // the newer one, so the old target is cleared and the end is not later closed as replaced.
  it.each(['active', 'cancelled_ban'])('resume of an %s record binds its end to the suspension it read on the relay, clearing an older lift target', async (status) => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord(status, FUTURE_END, 0, '2026-11-30T12:00:00.000Z');
    const res = await unban('resume');

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END, lift_suspended_at: null, end_told: 1 });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, endsAt: FUTURE_END });
  });

  // An explicit Resume that tells the person an end date adopts the suspension the relay lists,
  // even one the record predates: otherwise the timer would refuse to keep the date just told.
  it.each([
    ['an older lift target', '2026-11-30T12:00:00.000Z'],
    ['no lift target', null],
  ])('a resumed end is kept for a suspension newer than the record (%s)', async (_label, target) => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord('cancelled_ban', FUTURE_END, 0, target);
    await DB.prepare('UPDATE timed_suspensions SET set_at = ? WHERE pubkey = ?').bind('2026-11-30T12:00:00.000Z', PK).run();
    await unban('resume');
    expect(fake.notifies).toEqual([expect.objectContaining({ endsAt: FUTURE_END })]);
    const row = await DB.prepare('SELECT changed_by, changed_at FROM timed_suspensions').first<{ changed_by: string; changed_at: string }>();
    expect(row!.changed_by).toBe(MOD);

    const io = liveSuspensionIo(env(), async () => true);
    const summary = await runTimedSuspensionTick({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true' }, io,
      new Date(new Date(FUTURE_END).getTime() + 60_000));
    expect(summary.lifted).toBe(1);
    expect(fake.state.suspended.has(PK)).toBe(false);
  });

  const beforeTheSuspension = () =>
    DB.prepare('UPDATE timed_suspensions SET set_at = ? WHERE pubkey = ?').bind('2026-11-30T12:00:00.000Z', PK).run();
  const changedStamps = () => DB.prepare('SELECT changed_by, changed_at FROM timed_suspensions WHERE pubkey = ?').bind(PK).first();

  // Nobody chose the old end for the newer suspension and the tick will refuse it, so the person is
  // not told it, a date they were told is withdrawn, and neither the answer nor the history states it.
  it.each([
    ['cancelled_ban', 0], ['cancelled_ban', 1], ['active', 0], ['active', 1],
  ])('a choice-less unban does not give the old end to a suspension newer than the record (%s, end_told %i)', async (status, endTold) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord(status, FUTURE_END, endTold);
    await beforeTheSuspension();
    const res = await unban();

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(fake.notifies).toHaveLength(endTold);
    if (endTold) {
      expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', endDateWithdrawn: true });
      expect('endsAt' in fake.notifies[0]).toBe(false);
    }
    expect((await decisions()).map(d => d.reason)).toEqual(status === 'cancelled_ban'
      ? ['Unbanned; suspension resumed with no end date (no choice sent; the ban had paused the timer)'] : []);
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END, end_told: 0 });
    expect(await changedStamps()).toEqual({ changed_by: null, changed_at: null });

    const io = liveSuspensionIo(env(), async () => true);
    const summary = await runTimedSuspensionTick({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true' }, io,
      new Date(new Date(FUTURE_END).getTime() + 60_000));
    expect(summary).toMatchObject({ lifted: 0, failed: 1 });
    expect(fake.state.suspended.has(PK)).toBe(true);
  });

  // The stored target names the listed suspension, so the tick will lift it at this end.
  it('a choice-less unban still tells the end when the lift target is the listed suspension, newer than the record', async () => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord('active', FUTURE_END, 0, '2026-11-30T13:00:00.000Z');
    await beforeTheSuspension();
    const res = await unban();

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(fake.notifies).toEqual([expect.objectContaining({ endsAt: FUTURE_END })]);
    expect(await record()).toMatchObject({ end_told: 1 });
  });

  it.each([
    ['lifting is off', 'false', FUTURE_END, null],
    ['the end has passed', 'true', PAST_END, null],
    ['lifting is off and the target was not a valid time', 'false', FUTURE_END, '2026-11-31T12:00:00.000Z'],
  ])('resume tells no date, so it does not adopt a suspension newer than the record: %s', async (_label, autoLift, endsAt, target) => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord('active', endsAt, 0, target);
    await beforeTheSuspension();
    const res = await rpc({ method: 'unbanpubkey', params: [PK], suspensionChoice: 'resume' }, envWithAutoLift(autoLift));

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect((await decisions()).map(d => d.reason)).toEqual(['Unbanned; suspension resumed with no end date']);
    expect(fake.notifies).toEqual([]);
    expect(await changedStamps()).toEqual({ changed_by: null, changed_at: null });
  });

  it('resume keeps the lift target when the relay lists the same suspension', async () => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T12:00:00.000Z')]]) });
    await seedRecord('active', FUTURE_END, 0, '2026-11-30T12:00:00.000Z');
    const res = await unban('resume');

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END, lift_suspended_at: '2026-11-30T12:00:00.000Z' });
    expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_SUSPENSION_CHANGED']);
  });

  // Restarting a timer the ban had paused resets its attempts and alert stamp, so it also forgets
  // a lift sent before the ban and the last manual-lift prompt. An active record whose older
  // target is cleared for a newer suspension forgets the sent lift with it.
  it.each([
    ['cancelled_ban', '2026-11-30T12:00:00.000Z', { lift_sent_at: null, last_prompted_at: null }],
    ['active', '2026-11-30T11:00:00.000Z', { lift_sent_at: null, last_prompted_at: '2026-11-20T00:00:00.000Z' }],
  ])('resume of a %s record clears the stamps it no longer stands behind', async (status, target, expected) => {
    suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T12:00:00.000Z')]]) });
    await seedRecord(status, FUTURE_END, 0, target);
    await DB.prepare('UPDATE timed_suspensions SET lift_sent_at = ?, last_prompted_at = ? WHERE pubkey = ?')
      .bind('2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z', PK).run();
    await unban('resume');

    expect(await DB.prepare('SELECT lift_sent_at, last_prompted_at FROM timed_suspensions WHERE pubkey = ?').bind(PK).first())
      .toEqual(expected);
  });

  // This unban suspends in Keycast, which moves its status_version. A version kept from a lift
  // attempted before would refuse the next one for nothing.
  it.each([['cancelled_ban', 'resume'], ['active', 'resume'], ['active', undefined]] as const)(
    'an unban that keeps the suspension of a %s record (choice %s) forgets the Keycast version of an earlier lift attempt', async (status, choice) => {
      suspendedSetup();
      await seedRecord(status, FUTURE_END);
      await DB.prepare('UPDATE timed_suspensions SET lift_keycast_version = 7 WHERE pubkey = ?').bind(PK).run();
      await unban(choice);
      expect(await DB.prepare('SELECT status, lift_keycast_version FROM timed_suspensions WHERE pubkey = ?').bind(PK).first())
        .toEqual({ status: 'active', lift_keycast_version: null });
    });

  // A stored target that is not a valid time can never be lifted conditionally (the tick fails it
  // closed), so an explicit Resume clears it, as Change end date does, with its sent lift. The end
  // is then told and reported as for any resumed suspension. A choice-less unban never chose that
  // end, so it keeps the target (the tests below).
  it('explicit resume clears a stored target that is not a valid time', async () => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T12:00:00.000Z')]]) });
    await seedRecord('active', FUTURE_END, 0, '2026-11-31T12:00:00.000Z');
    await DB.prepare('UPDATE timed_suspensions SET lift_sent_at = ? WHERE pubkey = ?').bind('2026-11-20T00:00:00.000Z', PK).run();
    const res = await unban('resume');

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(await DB.prepare('SELECT lift_suspended_at, lift_sent_at FROM timed_suspensions WHERE pubkey = ?').bind(PK).first())
      .toEqual({ lift_suspended_at: null, lift_sent_at: null });
    expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_SUSPENSION_CHANGED']);
  });

  it('a choice-less unban keeps an invalid target without assigning the old end date', async () => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T12:00:00.000Z')]]) });
    const invalidTarget = '2026-11-31T12:00:00.000Z';
    await seedRecord('active', FUTURE_END, 0, invalidTarget);
    const res = await unban();

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END, lift_suspended_at: invalidTarget, end_told: 0 });
    expect(fake.notifies).toEqual([]);
  });

  // The kept invalid target means the timer will not lift at that end, so a date the person was
  // told will not hold: it is withdrawn, as for a kept newer target, and the target stays.
  it('a choice-less unban that keeps an invalid target withdraws a told end date and clears end_told', async () => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T12:00:00.000Z')]]) });
    const invalidTarget = '2026-11-31T12:00:00.000Z';
    await seedRecord('active', FUTURE_END, 1, invalidTarget);
    const res = await unban();

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END, lift_suspended_at: invalidTarget, end_told: 0 });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({
      action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, reason: 'Suspension end date withdrawn', endDateWithdrawn: true,
    });
  });

  // An earlier suspended_at than the target is a list read still catching up, not a newer
  // suspension: the tick will still lift this timer at its end, so the target is kept and the
  // end is told and reported as for the same suspension, with or without a choice.
  it.each([['resume', 'resume'], ['a choice-less unban', undefined]])('%s keeps the lift target and tells the end when the relay lists an earlier suspended_at', async (_label, choice) => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T11:00:00.000Z')]]) });
    await seedRecord('active', FUTURE_END, 0, '2026-11-30T12:00:00.000Z');
    const res = await unban(choice);

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END, lift_suspended_at: '2026-11-30T12:00:00.000Z', end_told: 1 });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, endsAt: FUTURE_END });
  });

  // No suspended_at listed (an empty value reads as none) names no other suspension, so it is
  // no reason to drop the target.
  it('resume keeps the lift target when the relay lists no suspended_at', async () => {
    suspendedSetup({ suspended: new Map([[PK, suspension('policy', '')]]) });
    await seedRecord('active', FUTURE_END, 0, '2026-11-30T12:00:00.000Z');
    const res = await unban('resume');

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(await record()).toMatchObject({ status: 'active', lift_suspended_at: '2026-11-30T12:00:00.000Z' });
  });

  // A choice-less unban (allow_pubkey, Coop) never chose to adopt the old end date for a newer
  // suspension, so it keeps the older lift target for the tick to close as replaced and reports
  // no governing end date.
  it('a choice-less unban keeps an older lift target when the relay lists a newer suspension', async () => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord('active', FUTURE_END, 0, '2026-11-30T12:00:00.000Z');
    const res = await unban();

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(await record()).toMatchObject({ status: 'active', lift_suspended_at: '2026-11-30T12:00:00.000Z' });
    expect(fake.notifies).toHaveLength(0);
    expect(await decisions()).toEqual([]);
  });

  // With automatic lifting off, no end date is told on resume, so keeping the older lift target
  // lets the tick close the superseded timer as replaced instead of alerting a moderator to lift
  // the newer suspension by hand, and the response reports no governing end date.
  it('resume keeps an older lift target when automatic lifting is off', async () => {
    suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord('active', FUTURE_END, 0, '2026-11-30T12:00:00.000Z');
    const res = await call('POST', '/api/relay-rpc', { method: 'unbanpubkey', params: [PK], suspensionChoice: 'resume' }, {
      ...(env() as object), TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'false',
    });

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(await record()).toMatchObject({ status: 'active', lift_suspended_at: '2026-11-30T12:00:00.000Z' });
  });

  // The kept target means the tick closes this timer as replaced at its end, with no lift and
  // no message, so a date the person was told will not hold: it is withdrawn now and the
  // response reports no governing end date. Untold, the test above shows nothing goes out.
  it('a choice-less unban that keeps an older lift target withdraws a told end date and clears end_told', async () => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord('active', FUTURE_END, 1, '2026-11-30T12:00:00.000Z');
    const res = await unban();

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, endDateWithdrawn: true });
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect(await record()).toMatchObject({ status: 'active', lift_suspended_at: '2026-11-30T12:00:00.000Z', end_told: 0 });
  });

  it('a choice-less unban that keeps an older lift target keeps end_told when the withdrawal is not accepted', async () => {
    const fake = suspendedSetup({
      suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]), notifyAnswer: { dm_sent: false },
    });
    await seedRecord('active', FUTURE_END, 1, '2026-11-30T12:00:00.000Z');
    await unban();

    expect(fake.notifies.map(n => [n.action, n.endDateWithdrawn])).toEqual([['ACCOUNT_SUSPENSION_CHANGED', true]]);
    expect(await record()).toMatchObject({ lift_suspended_at: '2026-11-30T12:00:00.000Z', end_told: 1 });
  });

  // If a choice-less unban starts withdrawing a told date while a concurrent explicit resume
  // clears the stale target and re-announces the same date, the late withdrawal acknowledgement
  // must not erase end_told back to 0.
  it.each([
    ['an older lift target', '2026-11-30T12:00:00.000Z'],
    ['no lift target, a record older than the suspension', null],
  ])('a late withdrawal acknowledgement does not clear end_told after an explicit resume adopts the date (%s)', async (_label, target) => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord('active', FUTURE_END, 1, target);
    if (target === null) await beforeTheSuspension();

    const prevFetch = globalThis.fetch;
    let releaseFirstNotify!: () => void;
    let heldFirst = false;
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!heldFirst && url.includes('/api/v1/notify')) {
        heldFirst = true;
        await new Promise<void>(resolve => { releaseFirstNotify = resolve; });
      }
      return prevFetch(input, init);
    }) as typeof globalThis.fetch;

    try {
      const firstPending: Promise<unknown>[] = [];
      const firstCtx = { waitUntil: (p: Promise<unknown>) => { firstPending.push(p); } } as unknown as ExecutionContext;
      const firstRes = await worker.fetch(new Request('https://api.example/api/relay-rpc', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'X-Admin-Key': 'k',
          'X-Divine-Login-Token': 'tok', Origin: 'https://app.example',
        },
        body: JSON.stringify({ method: 'unbanpubkey', params: [PK] }),
      }), env(), firstCtx);
      expect(firstRes.status).toBe(200);
      expect(heldFirst).toBe(true);

      // Explicit resume lands while the first withdrawal notice is still in flight.
      const secondRes = await unban('resume');
      expect(secondRes.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
      expect(await record()).toMatchObject({ status: 'active', lift_suspended_at: null, end_told: 1 });

      // Now the first withdrawal acknowledgement arrives last; it must not clear end_told.
      releaseFirstNotify();
      await Promise.allSettled(firstPending);

      expect(fake.notifies).toHaveLength(2);
      expect(await record()).toMatchObject({ status: 'active', lift_suspended_at: null, end_told: 1 });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  // A past end tells no date, so an explicit resume does not adopt it for the newer suspension:
  // the target stays, the tick closes the timer as replaced, and the response reports no
  // governing end date. Nothing is sent, told or not (lifting is on and the record has an end,
  // so no withdrawal either).
  it.each([0, 1])('resume with a past end keeps an older lift target and sends nothing (end_told %i)', async (endTold) => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('policy', '2026-11-30T13:00:00.000Z')]]) });
    await seedRecord('active', PAST_END, endTold, '2026-11-30T12:00:00.000Z');
    const res = await unban('resume');

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: null });
    expect(await record()).toMatchObject({
      status: 'active', ends_at: PAST_END, lift_suspended_at: '2026-11-30T12:00:00.000Z', end_told: endTold,
    });
    expect(fake.notifies).toHaveLength(0);
    expect((await decisions()).at(-1)?.reason).toBe('Unbanned; suspension resumed with no end date');
  });

  it('unban resume answered dm_sent false leaves end_told 0', async () => {
    const fake = suspendedSetup({ notifyAnswer: { dm_sent: false } });
    await seedRecord('active', FUTURE_END, 0);
    await unban('resume');
    expect(fake.notifies).toHaveLength(1);
    expect((await record())?.end_told).toBe(0);
  });

  it('keep-suspended-no-end when never told sends the plain notice', async () => {
    const fake = suspendedSetup();
    await seedRecord('cancelled_ban', FUTURE_END, 0);
    const res = await unban('open_ended');

    expect(res.json.suspension).toMatchObject({ state: 'open_ended', endsAt: null });
    expect(await record()).toMatchObject({ status: 'active', ends_at: null, end_told: 0 });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENDED', recipientPubkey: PK });
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect('endDateWithdrawn' in fake.notifies[0]).toBe(false);
    const rows = await decisions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'change_suspension_end', reason: 'Unbanned; suspended with no end date' });
  });

  it('keep-suspended-no-end sends the withdrawal when told and clears the flag', async () => {
    const fake = suspendedSetup();
    await seedRecord('cancelled_ban', FUTURE_END, 1);
    const res = await unban('open_ended');

    expect(res.json.suspension).toMatchObject({ state: 'open_ended', endsAt: null });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, endDateWithdrawn: true });
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect(await record()).toMatchObject({ status: 'active', ends_at: null, end_told: 0 });
  });

  it('keep-suspended-no-end over an age_review relay row sends the plain notice even when told', async () => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('age_review')]]) });
    await seedRecord('cancelled_ban', FUTURE_END, 1);
    await unban('open_ended');

    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENDED' });
    expect('endDateWithdrawn' in fake.notifies[0]).toBe(false);
    expect((await record())?.end_told).toBe(1);
  });

  it('a late dated acknowledgement after keep-suspended-no-end marks nothing', async () => {
    suspendedSetup();
    // A dated notice for this end is still in flight (end_told 0) when the moderator unbans.
    await seedRecord('active', FUTURE_END, 0);
    const told = await record();
    await unban('open_ended');
    const before = await record();
    expect(before).toMatchObject({ ends_at: null, set_at: told!.set_at });
    expect(await markEndTold(DB, { pubkey: PK, setAt: told!.set_at, endsAt: FUTURE_END }, 1)).toBe(false);
    expect(await record()).toEqual(before);
  });

  it('open_ended with no record creates an open-ended one', async () => {
    suspendedSetup();
    await unban('open_ended');
    expect(await record()).toMatchObject({ status: 'active', ends_at: null });
  });

  it('end_now lifts the suspension: relay unsuspend, record cancelled_unsuspend, one RESTORED, Keycast active, decision row', async () => {
    const fake = suspendedSetup();
    await seedRecord('cancelled_ban', FUTURE_END);
    const res = await unban('end_now');

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'ended' });
    // The moderator's relay calls stay unconditional: the plain unsuspend with the pubkey alone,
    // never the timer's unsuspendpubkeyif.
    expect(fake.relayWrites().map(c => c.method)).toEqual(['unbanpubkey', 'unsuspendpubkey']);
    expect(fake.relayWrites()[1].params).toEqual([PK]);
    expect(await record()).toMatchObject({ status: 'cancelled_unsuspend' });
    expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_RESTORED']);
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', actor: MOD }]);
    const rows = await decisions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'unsuspend_user', reason: 'Unbanned; suspension ended' });
  });

  it('end_now where the relay unsuspend fails: 200, end_failed, Keycast suspended, record still in force', async () => {
    const fake = suspendedSetup({ fail: { unsuspendpubkey: true } });
    await seedRecord('cancelled_ban', FUTURE_END);
    const res = await unban('end_now');

    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
    expect(res.json.suspension).toMatchObject({ state: 'end_failed' });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(await record()).toMatchObject({ status: 'cancelled_ban' });
    expect(fake.notifies).toHaveLength(0);
    expect(await decisions()).toHaveLength(0);
  });

  // The failed "end now" still suspends in Keycast, which moves its status_version, as the unbans
  // that keep the suspension do. A version left from an earlier lift attempt would refuse the next
  // lift's activate: the person is told they are restored while Keycast stays suspended.
  const seedWithLiftVersion = async (status: string) => {
    await seedRecord(status, FUTURE_END, 0, '2026-11-30T12:00:00.000Z');
    await DB.prepare('UPDATE timed_suspensions SET lift_keycast_version = 7 WHERE pubkey = ?').bind(PK).run();
  };
  // Puts `around` in charge of the write that forgets the version.
  const aroundForget = (around: (write: () => Promise<unknown>) => Promise<unknown>) => new Proxy(DB, {
    get(target, prop) {
      const v = Reflect.get(target, prop);
      if (prop !== 'prepare') return typeof v === 'function' ? v.bind(target) : v;
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!/^\s*UPDATE timed_suspensions SET lift_keycast_version = NULL, version/.test(sql)) return statement;
        return { bind: (...args: unknown[]) => ({ run: () => around(() => statement.bind(...args).run()) }) };
      };
    },
  });

  it.each(['active', 'cancelled_ban'])('end_now where the relay unsuspend fails forgets the Keycast version of a %s record, before Keycast is suspended', async (status) => {
    const fake = suspendedSetup({ fail: { unsuspendpubkey: true } });
    await seedWithLiftVersion(status);
    const before = (await record())!;
    const putsOnceForgotten: number[] = [];
    const db = aroundForget(async (write) => {
      const res = await write();
      putsOnceForgotten.push(fake.keycastPuts.length);
      return res;
    });
    const res = await call('POST', '/api/relay-rpc', { method: 'unbanpubkey', params: [PK], suspensionChoice: 'end_now' },
      { ...(env() as object), DB: db });

    expect(res.json.suspension).toMatchObject({ state: 'end_failed' });
    // The version bump makes a tick that read the row before lose its claim.
    expect(await record()).toEqual({ ...before, lift_keycast_version: null, version: before.version + 1 });
    expect(putsOnceForgotten).toEqual([0]);
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
  });

  it.each(['lifting', 'keycast_pending', 'lifted', 'already_lifted', 'cancelled_unsuspend'])(
    'end_now where the relay unsuspend fails leaves a %s record untouched', async (status) => {
      suspendedSetup({ fail: { unsuspendpubkey: true } });
      await seedWithLiftVersion(status);
      const before = await record();
      const res = await unban('end_now');

      expect(res.json.suspension).toMatchObject({ state: 'end_failed' });
      expect(await record()).toEqual(before);
    });

  it('end_now where the relay unsuspend fails answers the same when the version cannot be forgotten', async () => {
    suspendedSetup({ fail: { unsuspendpubkey: true } });
    await seedWithLiftVersion('active');
    const usual = await unban('end_now');

    const fake = suspendedSetup({ fail: { unsuspendpubkey: true } });
    await DB.prepare('UPDATE timed_suspensions SET lift_keycast_version = 7 WHERE pubkey = ?').bind(PK).run();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    let failed = 0;
    const res = await call('POST', '/api/relay-rpc', { method: 'unbanpubkey', params: [PK], suspensionChoice: 'end_now' },
      { ...(env() as object), DB: aroundForget(async () => { failed += 1; throw new Error('D1 down'); }) });

    expect(failed).toBe(1);
    expect(res.status).toBe(200);
    expect(res).toEqual(usual);
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(logged.mock.calls.map(c => c.join(' ')).join('\n')).toContain(`forgetting the Keycast version failed for ${PK}`);
  });

  it.each(['resume', 'open_ended'])('%s while the timer is lifting (F7): nothing changes, no message, state unknown', async (choice) => {
    const fake = suspendedSetup();
    await seedRecord('lifting', FUTURE_END);
    const res = await unban(choice);

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(await record()).toMatchObject({ status: 'lifting', ends_at: FUTURE_END });
    expect(fake.keycastPuts).toHaveLength(0);
    expect(fake.notifies).toHaveLength(0);
    expect(await decisions()).toHaveLength(0);
  });

  it('open_ended losing a version race (F7 conflict): nothing further, state unknown', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    // A concurrent edit lands between changeSuspensionEnd's read and its guarded write.
    let bumped = false;
    const racingDb = new Proxy(DB, {
      get(target, prop) {
        if (prop !== 'prepare') return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (bumped || !sql.includes('UPDATE timed_suspensions') || !sql.includes('AND version = ?')) return stmt;
          return {
            bind: (...args: unknown[]) => ({
              first: async <T,>() => {
                bumped = true;
                await target.prepare('UPDATE timed_suspensions SET version = version + 1 WHERE pubkey = ?').bind(PK).run();
                return stmt.bind(...args).first<T>();
              },
            }),
          };
        };
      },
    });
    const res = await call('POST', '/api/relay-rpc',
      { method: 'unbanpubkey', params: [PK], suspensionChoice: 'open_ended' }, { ...(env() as object), DB: racingDb });
    expect(bumped).toBe(true);

    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(fake.keycastPuts).toHaveLength(0);
    expect(fake.notifies).toHaveLength(0);
  });

  it('a non-canonical target skips the choice (F8): only the unban runs, and the response says so', async () => {
    const UPPER = PK.toUpperCase();
    const fake = setup({
      banned: new Set([UPPER]), suspended: new Map([[PK, suspension('policy')]]), keycast: new Map([[UPPER, 'banned']]),
    });
    const res = await rpc({ method: 'unbanpubkey', params: [UPPER], suspensionChoice: 'end_now' });

    expect(res.status).toBe(200);
    expect(res.json.suspension).toBeUndefined();
    expect(res.json.suspensionChoiceSkipped).toBe('non_canonical_pubkey');
    expect(fake.relayWrites().map(c => c.method)).toEqual(['unbanpubkey']);
    // Keycast refuses a non-canonical pubkey outright, so today's call changes nothing either.
    expect(fake.keycastPuts.every(p => p.status !== 'suspended')).toBe(true);
    expect(fake.notifies).toHaveLength(0);
    expect(fake.state.suspended.has(PK)).toBe(true);
  });

  it('an invalid suspensionChoice is refused with 400 before the relay is called', async () => {
    const fake = bannedSetup();
    const res = await unban('bogus');

    expect(res.status).toBe(400);
    expect(res.json.code).toBe('invalid_suspension_choice');
    expect(fake.rpcCalls).toHaveLength(0);
    expect(fake.keycastPuts).toHaveLength(0);
  });

  it('the age-review guard still refuses an unban with an open case', async () => {
    const fake = suspendedSetup();
    await seedAgeCase();
    const res = await unban('end_now');

    expect(res.status).toBe(409);
    expect(fake.relayWrites()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Ask again if it changed (PR #444 review): the unban dialog sends the version of the timer it
// showed, or null when it showed none. A record that has moved since refuses the choice.
// ---------------------------------------------------------------------------

describe('unbanpubkey with the timer version the dialog showed', () => {
  const OTHER_END = minuteAhead(10 * 864e5);
  const unbanShown = (suspensionChoice: string, suspensionVersion: unknown, e?: unknown) =>
    call('POST', '/api/relay-rpc', { method: 'unbanpubkey', params: [PK], suspensionChoice, suspensionVersion }, e);
  // Another moderator or tab changes the end after the dialog read version 0.
  const changeAfterDialogRead = () => DB.prepare(
    `UPDATE timed_suspensions SET ends_at = ?, version = version + 1 WHERE pubkey = ?`,
  ).bind(OTHER_END, PK).run();
  const expectNothingChanged = async (fake: ReturnType<typeof setup>, endsAt: string | null) => {
    expect(await record()).toMatchObject({ status: 'active', ends_at: endsAt });
    expect(fake.keycastPuts).toHaveLength(0);
    expect(fake.notifies).toHaveLength(0);
    expect(await decisions()).toHaveLength(0);
  };

  it.each(['resume', 'end_now', 'open_ended'])('%s against a changed record is refused with 409 before the relay is called', async (choice) => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    await changeAfterDialogRead();
    const res = await unbanShown(choice, 0);

    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ success: false, code: 'suspension_changed' });
    expect(fake.relayWrites()).toHaveLength(0);
    expect(fake.state.banned.has(PK)).toBe(true);
    await expectNothingChanged(fake, OTHER_END);
  });

  // The review's case: a cached read showed no timer, so the default was "no end date",
  // while another moderator had since set an end. That end must survive.
  it('a dialog that showed no timer is refused when a timer now exists, and the end stands', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    const res = await unbanShown('open_ended', null);

    expect(res.status).toBe(409);
    expect(res.json.code).toBe('suspension_changed');
    expect(fake.relayWrites()).toHaveLength(0);
    await expectNothingChanged(fake, FUTURE_END);
  });

  it.each([
    ['resume', { state: 'resumed', endsAt: FUTURE_END }, { status: 'active', ends_at: FUTURE_END }],
    ['end_now', { state: 'ended' }, { status: 'cancelled_unsuspend' }],
    ['open_ended', { state: 'open_ended', endsAt: null }, { status: 'active', ends_at: null }],
  ])('%s against the record the dialog showed goes ahead', async (choice, outcome, row) => {
    suspendedSetup();
    await seedRecord('cancelled_ban', FUTURE_END);
    const res = await unbanShown(choice, 0);

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject(outcome);
    expect(await record()).toMatchObject(row);
  });

  it.each([
    ['no record', null],
    ['a finished record', 'lifted'],
  ])('a dialog that showed no timer goes ahead when there is %s', async (_label, status) => {
    suspendedSetup();
    if (status) await seedRecord(status, PAST_END);
    const res = await unbanShown('open_ended', null);

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'open_ended', endsAt: null });
    expect(await record()).toMatchObject({ status: 'active', ends_at: null });
  });

  // A DB that throws on the nth read of the record, or on end_now's guarded close.
  const throwsAt = (what: { read?: number; close?: boolean }) => {
    let reads = 0;
    return new Proxy(DB, {
      get(target, prop) {
        if (prop !== 'prepare') return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (what.close && sql.includes(`UPDATE timed_suspensions SET status = ?, changed_by = NULL`)) {
            return { bind: () => ({ run: async () => { throw new Error('D1 down'); } }) };
          }
          if (!sql.startsWith('SELECT * FROM timed_suspensions WHERE pubkey = ?')) return stmt;
          return {
            bind: (...args: unknown[]) => ({
              first: async () => {
                if (++reads === what.read) throw new Error('D1 down');
                return stmt.bind(...args).first();
              },
            }),
          };
        };
      },
    });
  };

  // After end_now's relay unsuspend the record must be verified before anything restores the
  // account. A D1 error there leaves it unverified: fail closed, as for a moved record.
  it.each([
    ['the re-read', { read: 3 }],
    ['the guarded close', { close: true }],
  ])('end_now when %s after the relay unsuspend throws: no restore, state unknown, an alert', async (_label, what) => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await unbanShown('end_now', 0, { ...(env() as object), DB: throwsAt(what) });

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(fake.relayWrites().map(c => c.method)).toEqual(['unbanpubkey', 'unsuspendpubkey']);
    await expectNothingChanged(fake, FUTURE_END);
    expect(fake.alerts).toHaveLength(1);
    expect(fake.alerts[0]).toContain(PK);
    expect(fake.alerts[0]).toContain('could not be checked');
  });

  // Legacy callers keep today's behaviour: the close is best effort, and the restore runs.
  it('end_now with no version whose close throws still restores, as before', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call('POST', '/api/relay-rpc', { method: 'unbanpubkey', params: [PK], suspensionChoice: 'end_now' },
      { ...(env() as object), DB: throwsAt({ close: true }) });

    expect(res.json.suspension).toMatchObject({ state: 'ended' });
    expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_RESTORED']);
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', actor: MOD }]);
    expect(fake.alerts).toEqual([]);
  });

  it('end_now from a dialog that showed no timer, over a finished record, ends with the restore and no alert', async () => {
    const fake = suspendedSetup();
    await seedRecord('lifted', PAST_END);
    const res = await unbanShown('end_now', null);

    expect(res.json.suspension).toMatchObject({ state: 'ended' });
    expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_RESTORED']);
    expect(fake.alerts).toEqual([]);
  });

  it.each([['a string', '0'], ['a negative number', -1], ['a fraction', 1.5], ['an object', {}]])(
    'a version that is %s is refused with 400 before the relay is called', async (_label, version) => {
      const fake = suspendedSetup();
      await seedRecord('active', FUTURE_END);
      const res = await unbanShown('resume', version);

      expect(res.status).toBe(400);
      expect(res.json.code).toBe('invalid_suspension_version');
      expect(fake.rpcCalls).toHaveLength(0);
    });

  it('an unreadable record refuses with 503 before the relay is called', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    const failingDb = new Proxy(DB, {
      get(target, prop) {
        if (prop !== 'prepare') return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
        return (sql: string) => (sql.startsWith('SELECT * FROM timed_suspensions WHERE pubkey = ?')
          ? { bind: () => ({ first: async () => { throw new Error('D1 down'); } }) }
          : target.prepare(sql));
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await unbanShown('resume', 0, { ...(env() as object), DB: failingDb });

    expect(res.status).toBe(503);
    expect(res.json.code).toBe('status_unavailable');
    expect(fake.relayWrites()).toHaveLength(0);
  });

  // The record moves during the relay unban itself, after the first check passed: the unban
  // has landed, but the choice is not applied and the timer and messages are untouched. The
  // relay suspension still stands, so Keycast follows it from banned to suspended.
  it.each(['resume', 'end_now', 'open_ended'])('%s whose record changes during the relay unban: state changed, timer untouched, no message, Keycast suspended', async (choice) => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    let reads = 0;
    const racingDb = new Proxy(DB, {
      get(target, prop) {
        if (prop !== 'prepare') return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.startsWith('SELECT * FROM timed_suspensions WHERE pubkey = ?')) return stmt;
          return {
            bind: (...args: unknown[]) => ({
              first: async () => {
                const row = await stmt.bind(...args).first();
                if (reads++ === 0) await changeAfterDialogRead();
                return row;
              },
            }),
          };
        };
      },
    });
    const res = await unbanShown(choice, 0, { ...(env() as object), DB: racingDb });

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'changed' });
    expect(fake.relayWrites().map(c => c.method)).toEqual(['unbanpubkey']);
    expect(await record()).toMatchObject({ status: 'active', ends_at: OTHER_END });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(fake.notifies).toHaveLength(0);
    expect(await decisions()).toHaveLength(0);
  });

  // A DB whose record moves right after the nth read of it: read 1 is the pre-relay check,
  // read 2 applyUnbanChoice's first read, read 3 end_now's read after the relay unsuspend.
  const movesAfterRead = (n: number, move: () => Promise<unknown>) => {
    let reads = 0;
    return new Proxy(DB, {
      get(target, prop) {
        if (prop !== 'prepare') return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.startsWith('SELECT * FROM timed_suspensions WHERE pubkey = ?')) return stmt;
          return {
            bind: (...args: unknown[]) => ({
              first: async () => {
                const row = await stmt.bind(...args).first();
                if (++reads === n) await move();
                return row;
              },
            }),
          };
        };
      },
    });
  };

  // The tick claims the row during the relay unban. "Left as it was" would be untrue while the
  // timer is lifting, so every choice says 'unknown'. Keycast is left as it is: the timer sets
  // it active when the lift finishes, and a suspend from here could land after that and never
  // be repaired.
  it.each([
    ['open_ended', 'lifting'], ['end_now', 'lifting'], ['resume', 'lifting'],
    ['open_ended', 'keycast_pending'], ['end_now', 'keycast_pending'], ['resume', 'keycast_pending'],
  ])('%s whose row the tick moves to %s during the relay unban: state unknown, Keycast left as it is', async (choice, status) => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    const claim = () => DB.prepare(`UPDATE timed_suspensions SET status = ?, version = version + 1 WHERE pubkey = ?`).bind(status, PK).run();
    const res = await unbanShown(choice, 0, { ...(env() as object), DB: movesAfterRead(1, claim) });

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(fake.relayWrites().map(c => c.method)).toEqual(['unbanpubkey']);
    expect(await record()).toMatchObject({ status, ends_at: FUTURE_END });
    expect(fake.keycastPuts).toHaveLength(0);
    expect(fake.notifies).toHaveLength(0);
  });

  // The stuck timer (Meylis, PR #444): a due, banned account's tick sees the ban and moves the
  // row to cancelled_ban during the relay unban. The unban says 'changed'. Keycast used to stay
  // banned, so the timer would never lift, Change end date refused ("banned"), and no Unban was
  // offered (the relay is not banned). Keycast now follows the relay to suspended, so Change
  // end date restarts the timer and the timer lifts it.
  it.each(['resume', 'end_now', 'open_ended'])('%s racing the tick\'s ban cancel no longer strands the timer', async (choice) => {
    const fake = suspendedSetup();
    await seedRecord('active', PAST_END);
    await DB.prepare('UPDATE timed_suspensions SET lift_keycast_version = 7 WHERE pubkey = ?').bind(PK).run();
    const tickCancels = () => DB.prepare(
      `UPDATE timed_suspensions SET status = 'cancelled_ban', version = version + 1 WHERE pubkey = ?`,
    ).bind(PK).run();
    const res = await unbanShown(choice, 0, { ...(env() as object), DB: movesAfterRead(1, tickCancels) });

    expect(res.json.suspension).toMatchObject({ state: 'changed' });
    expect(fake.relayWrites().map(c => c.method)).toEqual(['unbanpubkey']);
    // This unban's Keycast suspend moves the version, so an earlier lift attempt's is forgotten.
    expect(await record()).toMatchObject({ status: 'cancelled_ban', ends_at: PAST_END, lift_keycast_version: null });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(fake.state.keycast.get(PK)).toBe('suspended');

    // Change end date now works, and restarts the timer.
    const edit = await changeEnd({ pubkey: PK, duration: THREE_DAYS });
    expect(edit.status).toBe(200);
    expect(await record()).toMatchObject({ status: 'active', ends_at: edit.json.endsAt });

    // And the timer lifts it at the new end, with the one restored message.
    const tickNotifies: string[] = [];
    const io = liveSuspensionIo(env() as never, async (_pk, action) => { tickNotifies.push(action); return true; });
    const summary = await runTimedSuspensionTick({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true' }, io,
      new Date(new Date(edit.json.endsAt as string).getTime() + 60_000));
    expect(summary.lifted).toBe(1);
    expect(await record()).toMatchObject({ status: 'lifted' });
    expect(fake.state.suspended.has(PK)).toBe(false);
    expect(fake.state.keycast.get(PK)).toBe('active');
    expect(tickNotifies).toEqual(['ACCOUNT_RESTORED']);
  });

  // If the record can't be checked after it moved, whether a lift is running is unknown, so
  // Keycast is left as it is and the outcome is unknown.
  it('a record that moved and then cannot be checked: state unknown, Keycast left as it is', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    const moved = movesAfterRead(1, changeAfterDialogRead);
    const failingCheck = new Proxy(moved, {
      get(target, prop) {
        if (prop !== 'prepare') return Reflect.get(target, prop);
        return (sql: string) => (/^\s*UPDATE timed_suspensions SET lift_keycast_version = NULL, version/.test(sql)
          ? { bind: () => ({ run: async () => { throw new Error('D1 down'); } }) }
          : target.prepare(sql));
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await unbanShown('resume', 0, { ...(env() as object), DB: failingCheck });

    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(fake.keycastPuts).toHaveLength(0);
  });

  // H2 (hm21): an unban that finds the account not suspended closes only the record the dialog
  // showed. A re-suspend whose record lands during the relay unban (and whose relay call lands
  // after this unban's list read) keeps its new timer. Keycast still follows the relay to active.
  it('not suspended: a record that changed during the relay unban is not closed', async () => {
    const fake = bannedSetup();
    await seedRecord('active', FUTURE_END);
    const res = await unbanShown('resume', 0, { ...(env() as object), DB: movesAfterRead(1, changeAfterDialogRead) });

    expect(res.json.suspension).toMatchObject({ state: 'not_suspended' });
    expect(await record()).toMatchObject({ status: 'active', ends_at: OTHER_END });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', actor: MOD }]);
  });

  it('not suspended: a dialog that showed no timer leaves a record that appeared during the relay unban', async () => {
    const fake = bannedSetup();
    const res = await unbanShown('resume', null,
      { ...(env() as object), DB: movesAfterRead(1, () => seedRecord('active', FUTURE_END)) });

    expect(res.json.suspension).toMatchObject({ state: 'not_suspended' });
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', actor: MOD }]);
  });

  it('not suspended: the record the dialog showed is still closed', async () => {
    bannedSetup();
    await seedRecord('cancelled_ban', FUTURE_END);
    const res = await unbanShown('resume', 0);

    expect(res.json.suspension).toMatchObject({ state: 'not_suspended' });
    expect(await record()).toMatchObject({ status: 'already_lifted' });
  });

  // A suspension that ended during the relay unban (the tick lifted it or found it lifted, or a
  // manual Unsuspend ended it): "left as it was" would be untrue, so the outcome is unknown and
  // the moderator checks the account. Keycast is left as it is: whatever ended it owns the restore.
  it.each([
    ['resume', 'lifted'], ['end_now', 'lifted'], ['open_ended', 'lifted'],
    ['resume', 'already_lifted'], ['end_now', 'already_lifted'], ['open_ended', 'already_lifted'],
    ['resume', 'cancelled_unsuspend'], ['end_now', 'cancelled_unsuspend'], ['open_ended', 'cancelled_unsuspend'],
  ])('%s over a record that went %s during the relay unban: state unknown, Keycast left as it is', async (choice, status) => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    const end = () => DB.prepare(`UPDATE timed_suspensions SET status = ?, version = version + 1 WHERE pubkey = ?`)
      .bind(status, PK).run();
    const res = await unbanShown(choice, 0, { ...(env() as object), DB: movesAfterRead(1, end) });

    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(await record()).toMatchObject({ status });
    expect(fake.keycastPuts).toHaveLength(0);
    expect(fake.notifies).toHaveLength(0);
  });

  // end_now's relay unsuspend cannot be taken back. A change landing during it (a re-suspend
  // whose relay call may land after ours, say) must not be overwritten, nor followed by a
  // restored message or Keycast activate; the account's state is then unknown, so a person checks.
  it.each([
    ['during the relay unsuspend', 2],
    ['between the re-read after it and the guarded write', 3],
  ])('end_now whose record changes %s: record kept, no restore, state unknown, an alert', async (_label, n) => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await unbanShown('end_now', 0, { ...(env() as object), DB: movesAfterRead(n, changeAfterDialogRead) });

    expect(res.status).toBe(200);
    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect(fake.relayWrites().map(c => c.method)).toEqual(['unbanpubkey', 'unsuspendpubkey']);
    await expectNothingChanged(fake, OTHER_END);
    expect(fake.alerts).toHaveLength(1);
    expect(fake.alerts[0]).toContain(PK);
    expect(fake.alerts[0]).toContain('[test]');
  });

  it('end_now that withholds the restore keeps end_told', async () => {
    suspendedSetup();
    await seedRecord('active', FUTURE_END, 1);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await unbanShown('end_now', 0, { ...(env() as object), DB: movesAfterRead(2, changeAfterDialogRead) });
    expect(res.json.suspension).toMatchObject({ state: 'unknown' });
    expect((await record())?.end_told).toBe(1);
  });

  it('a caller that sends no version keeps today\'s behaviour against a changed record', async () => {
    suspendedSetup();
    await seedRecord('active', FUTURE_END);
    await changeAfterDialogRead();
    const res = await unban('open_ended');

    expect(res.json.suspension).toMatchObject({ state: 'open_ended', endsAt: null });
    expect(await record()).toMatchObject({ status: 'active', ends_at: null });
  });
});

describe('an unban whose Keycast write fails', () => {
  it('keeps the timer, and a manual Unsuspend restores the account', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const fake = suspendedSetup({ fail: { keycast_put: true } });
    await seedRecord('active', FUTURE_END);
    await unban('resume');
    expect(fake.state.keycast.get(PK)).toBe('banned');

    const io = liveSuspensionIo(env(), async () => true);
    const due = new Date(FUTURE_END).getTime();
    for (const m of [1, 6, 11]) {
      await runTimedSuspensionTick({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true' }, io, new Date(due + m * 60_000));
    }
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END });
    expect(fake.state.suspended.has(PK)).toBe(true);
    expect(fake.alerts).toHaveLength(1);

    fake.state.fail = {};
    await rpc({ method: 'unsuspendpubkey', params: [PK, 'lifted by hand'] });
    expect(fake.state.suspended.has(PK)).toBe(false);
    expect(fake.state.keycast.get(PK)).toBe('active');
    expect(await record()).toMatchObject({ status: 'cancelled_unsuspend' });
  });
});

// ---------------------------------------------------------------------------
// The timer's Keycast activate is conditional on Keycast still reading suspended, so a change
// landing after the tick's reads is never written over (decision 2).
// ---------------------------------------------------------------------------

describe('the timer\'s conditional Keycast activate', () => {
  it('a Keycast ban landing between the tick\'s reads and its activate answers 409, and the row settles with Keycast still banned', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension('policy')]]), keycast: new Map([[PK, 'suspended']]) });
    expect(fake.state.legacyKeycast).toBeFalsy();
    // After the tick read Keycast as suspended, before its activate: during the relay lift.
    fake.state.before = { unsuspendpubkeyif: async () => { fake.state.keycast.set(PK, 'banned'); } };
    await seedRecord('active', PAST_END);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const tickNotifies: string[] = [];
    const io = liveSuspensionIo(env() as never, async (_pk, action) => { tickNotifies.push(action); return true; });

    const summary = await runTimedSuspensionTick({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true' }, io);

    expect(summary).toMatchObject({ lifted: 1, failed: 0 });
    expect(fake.state.suspended.has(PK)).toBe(false);
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', expected_status: 'suspended' }]);
    // This fake Keycast reads without status_version (today's build): the status-only body.
    expect(fake.keycastBodies).toEqual(['{"status":"active","expected_status":"suspended"}']);
    expect(fake.state.keycast.get(PK)).toBe('banned');
    expect(await record()).toMatchObject({ status: 'lifted' });
    // The restored message starts alongside the activate, so it still went out (a residual the
    // design accepts; the Keycast write no longer undoes the ban).
    expect(tickNotifies).toEqual(['ACCOUNT_RESTORED']);
  });
});

describe('a late Keycast activate after a moderator re-suspend', () => {
  it('a slow activate that lands after a moderator re-suspend leaves Keycast suspended', async () => {
    const fake = setup({
      suspended: new Map([[PK, suspension('policy')]]),
      keycast: new Map([[PK, 'suspended']]),
      keycastVersions: new Map([[PK, 5]]),
    });
    // Hold only the timer's activate; the moderator's own Keycast suspend goes straight through.
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let held: Promise<void> | undefined;
    const heldBodies: unknown[] = [];
    fake.state.holdKeycastPut = (body) => {
      if (body.status !== 'active') return Promise.resolve();
      heldBodies.push(body);
      held = released;
      return released;
    };
    await seedRecord('active', PAST_END);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const io = tickSuspensionIo(env() as never, async () => 'sent' as const, { noticeMs: 50, keycastWriteMs: 50 });

    // Tick 1: the relay lift lands, the activate is still in flight when the tick stops waiting.
    await runTimedSuspensionTick({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true' }, io);
    expect(await record()).toMatchObject({ status: 'keycast_pending' });
    expect(fake.state.suspended.has(PK)).toBe(false);
    expect(heldBodies).toHaveLength(1);

    // A moderator suspends the account again. Keycast already reads suspended, so only its
    // status_version moves.
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: { value: 3, unit: 'days' } } });
    expect(res.status).toBe(200);
    expect(fake.state.keycast.get(PK)).toBe('suspended');
    expect(fake.state.keycastVersions!.get(PK)).toBe(6);

    // The slow activate finally reaches Keycast.
    release();
    await held;
    await new Promise(resolve => setTimeout(resolve, 0));

    // The outcome first, so a dropped precondition fails on what the person would get.
    expect(fake.state.keycast.get(PK)).toBe('suspended');
    expect(fake.state.keycastVersions!.get(PK)).toBe(6);
    expect(fake.state.suspended.has(PK)).toBe(true);
    expect(heldBodies[0]).toEqual({ status: 'active', expected_status: 'suspended', expected_status_version: 5 });
  });
});

// ---------------------------------------------------------------------------
// Automatic lifting switched off: everything else ships, and the person is never told an end
// date nothing will act on. Moderator-facing ends and decision rows are unchanged.
// ---------------------------------------------------------------------------

describe('automatic lifting switched off', () => {
  // A function: DB is bound in beforeAll, after this block is collected.
  const OFF = () => envWithAutoLift('false');

  it('suspend with an end stores and records the end, but the message states no end', async () => {
    const fake = setup();
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: { value: 3, unit: 'days' } } }, OFF());

    const suspension = res.json.suspension as { endsAt: string; recorded: boolean };
    expect(suspension.recorded).toBe(true);
    expect(suspension.endsAt).toMatch(/Z$/);
    expect(await record()).toMatchObject({ status: 'active', ends_at: suspension.endsAt });
    expect((await decisions())[0].reason).toContain(suspension.endsAt);
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENDED', recipientPubkey: PK });
    expect(fake.notifies[0]).not.toHaveProperty('endsAt');
  });

  it.each([['missing', undefined], ['unrecognised', 'on']])('a %s value is off: the message states no end', async (_l, value) => {
    const fake = setup();
    await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: { value: 3, unit: 'days' } } },
      envWithAutoLift(value));
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENDED' });
    expect(fake.notifies[0]).not.toHaveProperty('endsAt');
  });

  it('Change end date when never told saves and records the end, and sends no message', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension('policy')]]) });
    await seedRecord('active', '2030-01-01T00:00:00.000Z', 0);
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS }, OFF());

    expect(res.status).toBe(200);
    const endsAt = res.json.endsAt as string;
    expect(await record()).toMatchObject({ status: 'active', ends_at: endsAt, end_told: 0 });
    expect((await decisions()).map(d => d.action)).toEqual(['change_suspension_end']);
    expect(fake.notifies).toEqual([]);
  });

  // Nothing lifts while the switch is off, so a date the person was told no longer applies.
  it('Change end date while lifting is off over a told date sends the withdrawal and clears the flag', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension('policy')]]) });
    await seedRecord('active', '2030-01-01T00:00:00.000Z', 1);
    const res = await changeEnd({ pubkey: PK, duration: THREE_DAYS }, OFF());

    expect(res.status).toBe(200);
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, endDateWithdrawn: true });
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect(await record()).toMatchObject({ ends_at: res.json.endsAt, end_told: 0 });
  });

  it('an unban that resumes a future end when never told sends no message', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END, 0);
    const res = await rpc({ method: 'unbanpubkey', params: [PK], suspensionChoice: 'resume' }, OFF());

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END, end_told: 0 });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(fake.notifies).toEqual([]);
    expect((await decisions()).map(d => d.action)).toEqual(['change_suspension_end']);
  });

  it('unban resume while lifting is off over a told date sends the withdrawal and clears the flag', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END, 1);
    const res = await rpc({ method: 'unbanpubkey', params: [PK], suspensionChoice: 'resume' }, OFF());

    expect(res.json.suspension).toMatchObject({ state: 'resumed', endsAt: FUTURE_END });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0]).toMatchObject({ action: 'ACCOUNT_SUSPENSION_CHANGED', recipientPubkey: PK, endDateWithdrawn: true });
    expect('endsAt' in fake.notifies[0]).toBe(false);
    expect(await record()).toMatchObject({ status: 'active', ends_at: FUTURE_END, end_told: 0 });
  });

  // The told date no longer applies whatever end the record holds: a passed end is not lifted
  // either, and a told flag over no end is a withdrawal that was not accepted earlier.
  it.each([['a passed end', PAST_END], ['no end', null]])(
    'unban resume of a cancelled_ban record with %s while lifting is off over a told date sends the withdrawal', async (_l, end) => {
      const fake = suspendedSetup();
      await seedRecord('cancelled_ban', end, 1);
      await rpc({ method: 'unbanpubkey', params: [PK], suspensionChoice: 'resume' }, OFF());

      expect(fake.notifies.map(n => [n.action, n.endDateWithdrawn])).toEqual([['ACCOUNT_SUSPENSION_CHANGED', true]]);
      expect(await record()).toMatchObject({ status: 'active', ends_at: end, end_told: 0 });
    });

  it('unban resume while lifting is off over an age_review relay row sends nothing even when told', async () => {
    const fake = suspendedSetup({ suspended: new Map([[PK, suspension('age_review')]]) });
    await seedRecord('active', FUTURE_END, 1);
    await rpc({ method: 'unbanpubkey', params: [PK], suspensionChoice: 'resume' }, OFF());

    expect(fake.notifies).toEqual([]);
    expect((await record())?.end_told).toBe(1);
  });

  it('keep-suspended-no-end while lifting is off over a told date sends the withdrawal', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END, 1);
    await rpc({ method: 'unbanpubkey', params: [PK], suspensionChoice: 'open_ended' }, OFF());

    expect(fake.notifies.map(n => [n.action, n.endDateWithdrawn])).toEqual([['ACCOUNT_SUSPENSION_CHANGED', true]]);
    expect((await record())?.end_told).toBe(0);
  });

  it('keep-suspended-no-end while lifting is off when never told sends the plain notice', async () => {
    const fake = suspendedSetup();
    await seedRecord('active', FUTURE_END, 0);
    await rpc({ method: 'unbanpubkey', params: [PK], suspensionChoice: 'open_ended' }, OFF());

    expect(fake.notifies.map(n => [n.action, n.endDateWithdrawn])).toEqual([['ACCOUNT_SUSPENDED', undefined]]);
    expect((await record())?.end_told).toBe(0);
  });

  it('an end that has passed is not lifted: the tick alerts, and a manual Unsuspend closes the record', async () => {
    const fake = setup({ suspended: new Map([[PK, suspension('policy')]]), keycast: new Map([[PK, 'suspended']]) });
    await seedRecord('active', '2030-01-01T00:00:00.000Z');
    const edit = await changeEnd({ pubkey: PK, duration: { value: 1, unit: 'hours' } }, OFF());
    expect(edit.status).toBe(200);

    const io = liveSuspensionIo(OFF(), async () => { throw new Error('the tick must not notify'); });
    const summary = await runTimedSuspensionTick({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'false' }, io,
      new Date(new Date(edit.json.endsAt as string).getTime() + 60_000));

    expect(summary).toMatchObject({ lifted: 0, dueForManualLift: 1 });
    expect(fake.state.suspended.has(PK)).toBe(true);
    expect(fake.state.keycast.get(PK)).toBe('suspended');
    expect(fake.relayWrites()).toEqual([]);
    expect(fake.keycastPuts).toEqual([]);
    expect(await record()).toMatchObject({ status: 'active', ends_at: edit.json.endsAt });
    expect(fake.alerts).toEqual([`:warning: [test] ${PK}: timed suspension ended at `
      + `${formatSuspensionEnd(edit.json.endsAt as string)}; automatic lifting is off, so unsuspend it by hand.`]);

    await rpc({ method: 'unsuspendpubkey', params: [PK, 'lifted by hand'] }, OFF());
    expect(await record()).toMatchObject({ status: 'cancelled_unsuspend' });
    expect(fake.state.suspended.has(PK)).toBe(false);
  });

  it('GET /api/suspensions says whether automatic lifting is on, and off for a missing or unrecognised value', async () => {
    setup();
    expect((await call('GET', '/api/suspensions')).json.autoLift).toBe(true);
    expect((await call('GET', '/api/suspensions', undefined, OFF())).json.autoLift).toBe(false);
    expect((await call('GET', '/api/suspensions', undefined, envWithAutoLift(undefined))).json.autoLift).toBe(false);
    expect((await call('GET', '/api/suspensions', undefined, envWithAutoLift('True'))).json.autoLift).toBe(false);
  });
});

describe('the told-end flag when the suspension really ends', () => {
  it('manual Unsuspend of an unbanned account clears end_told', async () => {
    setup({ keycast: new Map([[PK, 'suspended']]), suspended: new Map([[PK, suspension('policy')]]) });
    await seedRecord('active', FUTURE_END, 1);
    await rpc({ method: 'unsuspendpubkey', params: [PK] });
    expect(await record()).toMatchObject({ status: 'cancelled_unsuspend', end_told: 0 });
  });

  // The suspension ended even though the ban stands: the ended record must not carry the told
  // date into a later undated suspend (after an unban, nothing else would ever clear it).
  it('manual Unsuspend of a banned account clears end_told too, with no restored message', async () => {
    const fake = setup({ banned: new Set([PK]), keycast: new Map([[PK, 'banned']]), suspended: new Map([[PK, suspension('policy')]]) });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seedRecord('cancelled_ban', FUTURE_END, 1);
    await rpc({ method: 'unsuspendpubkey', params: [PK] });
    expect(fake.notifies).toHaveLength(0);
    expect(await record()).toMatchObject({ status: 'cancelled_unsuspend', end_told: 0 });
  });

  // An ended record can still hold 1 when a stand-down closed it while a newer suspension stood
  // on the relay (the conditional-lift change does this on purpose). Lifting that newer
  // suspension really ends it, so the ended record's flag is cleared too.
  it.each(['lifted', 'already_lifted', 'cancelled_unsuspend'])(
    'manual Unsuspend clears end_told left on an ended %s record', async (status) => {
      const fake = setup({ keycast: new Map([[PK, 'suspended']]), suspended: new Map([[PK, suspension('policy')]]) });
      await seedRecord(status, FUTURE_END, 1);
      const before = (await record())!;
      await rpc({ method: 'unsuspendpubkey', params: [PK] });
      expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_RESTORED']);
      expect(await record()).toMatchObject({ status, end_told: 0, version: before.version });
    });

  it.each([undefined, null])('End now clears end_told left on an ended record (dialog version %s)', async (shown) => {
    const fake = suspendedSetup();
    await seedRecord('already_lifted', FUTURE_END, 1);
    const before = (await record())!;
    const res = await rpc({
      method: 'unbanpubkey', params: [PK], suspensionChoice: 'end_now',
      ...(shown !== undefined && { suspensionVersion: shown }),
    });
    expect(res.json.suspension).toMatchObject({ state: 'ended' });
    expect(fake.notifies.map(n => n.action)).toEqual(['ACCOUNT_RESTORED']);
    expect(await record()).toMatchObject({ status: 'already_lifted', end_told: 0, version: before.version });
  });

  it('a late dated acknowledgement after a manual Unsuspend marks nothing, so a later undated suspend is plain', async () => {
    const fake = setup({ keycast: new Map([[PK, 'suspended']]) });
    const first = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: { value: 3, unit: 'days' } } });
    const firstEnds = (first.json.suspension as { endsAt: string }).endsAt;
    const firstRow = (await record())!;
    // The dated notice's acknowledgement has not landed yet: undo the suspend first.
    await DB.prepare('UPDATE timed_suspensions SET end_told = 0 WHERE pubkey = ?').bind(PK).run();
    await rpc({ method: 'unsuspendpubkey', params: [PK] });
    expect(await record()).toMatchObject({ status: 'cancelled_unsuspend', end_told: 0 });

    expect(await markEndTold(DB, { pubkey: PK, setAt: firstRow.set_at, endsAt: firstEnds }, 1)).toBe(false);
    expect((await record())?.end_told).toBe(0);

    fake.notifies.length = 0;
    await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: null } });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENDED');
    expect('endDateWithdrawn' in fake.notifies[0]).toBe(false);
  });

  it('End now clears end_told', async () => {
    suspendedSetup();
    await seedRecord('cancelled_ban', FUTURE_END, 1);
    const res = await unban('end_now');
    expect(res.json.suspension).toMatchObject({ state: 'ended' });
    expect(await record()).toMatchObject({ end_told: 0 });
  });

  it('after a timed lift, an undated suspend sends the plain notice', async () => {
    const fake = setup({ keycast: new Map([[PK, 'suspended']]), suspended: new Map([[PK, suspension('policy')]]) });
    await seedRecord('active', PAST_END, 1);
    const io = liveSuspensionIo(env() as never, async () => true);
    const summary = await runTimedSuspensionTick({ DB, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true' }, io, new Date());
    expect(summary.lifted).toBe(1);
    expect((await record())?.end_told).toBe(0);

    await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: { duration: null } });
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].action).toBe('ACCOUNT_SUSPENDED');
    expect('endDateWithdrawn' in fake.notifies[0]).toBe(false);
  });
});
