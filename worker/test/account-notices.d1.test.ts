// ABOUTME: Real-D1 tests for the account_notices table, the log of messages sent to a person about their account.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import worker from '../src/index';
import { ensureSchema } from '../src/db';
import { emptyManagementState, managementFake, suspension, type ManagementState } from '../src/test-helpers/management-fake';
import { loadSchemaMigrations, schemaSql } from './d1-schema-helpers';

const PK = 'a1'.repeat(32);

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
  await ensureSchema(DB);
});
afterAll(async () => { await mf?.dispose(); });

const insert = (kind: string, source: string, state: string) =>
  DB.prepare(`INSERT INTO account_notices (pubkey, kind, source, state, created_at, state_at)
    VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
    .bind(PK, kind, source, state).run();

describe('account_notices schema', () => {
  it('is the same from the migration and from ensureSchema', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadSchemaMigrations(db2, ['0001_initial_schema.sql', '0029_account_notices.sql', '0030_today_indexes.sql']);
      const fromMigration = await schemaSql(db2, ['account_notices']);
      const decisionsIndex = 'index:idx_today_decision_action';
      const migrated = (await schemaSql(db2)).get(decisionsIndex);
      expect(migrated).toBeDefined();
      expect((await schemaSql(DB)).get(decisionsIndex)).toEqual(migrated);
      const fromEnsureSchema = await schemaSql(DB, ['account_notices']);
      expect([...fromMigration.keys()]).toEqual(
        expect.arrayContaining(['table:account_notices', 'index:idx_account_notices_pubkey_created', 'index:idx_today_notice_failures']));
      expect(fromEnsureSchema).toEqual(fromMigration);
    } finally { await fresh.dispose(); }
  });

  it('refuses an unknown state, kind or source', async () => {
    await expect(insert('ACCOUNT_SUSPENDED', 'moderator', 'bogus')).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert('ACCOUNT_BOGUS', 'moderator', 'sent')).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert('ACCOUNT_SUSPENDED', 'bogus', 'sent')).rejects.toThrow(/CHECK constraint failed/);
  });

  it('accepts every kind and the states a later change will use', async () => {
    for (const kind of ['ACCOUNT_SUSPENDED', 'ACCOUNT_SUSPENSION_CHANGED', 'ACCOUNT_RESTORED', 'ACCOUNT_BANNED']) {
      await insert(kind, 'timer', 'sent');
    }
    for (const state of ['waiting', 'sending', 'failed', 'unconfirmed', 'cancelled']) {
      await insert('ACCOUNT_SUSPENDED', 'moderator', state);
    }
    await DB.prepare('DELETE FROM account_notices').run();
  });

  it('ensureSchema is idempotent', async () => {
    await ensureSchema(DB);
    await ensureSchema(DB);
  });
});

// ---------------------------------------------------------------------------
// Task 3: every moderator account message is recorded with what became of it.
// ---------------------------------------------------------------------------

const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
const TARGET = 'c3'.repeat(32);
const MOD = 'd4'.repeat(32);
const minuteAhead = (ms: number) => new Date(Math.ceil((Date.now() + ms) / 60_000) * 60_000).toISOString();
const FUTURE_END = minuteAhead(3 * 864e5);

const env = (db: unknown = DB) => ({
  ADMIN_API_KEY: 'k',
  ALLOWED_ORIGINS: 'https://app.example',
  RELAY_URL: 'wss://relay.example',
  NOSTR_NSEC: TEST_NSEC,
  MODERATION_ADMIN_URL: 'https://moderation.example',
  SERVICE_API_TOKEN: 'service-token',
  KEYCAST_URL: 'https://login.example',
  KEYCAST_SERVICE_TOKEN: 'keycast-token',
  MODERATOR_LOGIN_URL: 'https://login.example',
  ENVIRONMENT: 'test',
  TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true',
  DB: db,
}) as never;

type NotifyStub = (call: number) => Response | Promise<Response>;
const ok = (extra: Record<string, unknown> = { dm_sent: true }) => new Response(JSON.stringify({ success: true, ...extra }), { status: 200 });

// The management fake, with the notify route replaced by a stub that can throw or answer anything.
function setup(overrides: Partial<ManagementState> = {}, notify?: NotifyStub) {
  const fake = managementFake({ ...emptyManagementState(), keycast: new Map([[TARGET, 'active']]), moderator: MOD, ...overrides });
  const base = fake.spy.getMockImplementation()!;
  const notifyCalls: string[] = [];
  if (notify) {
    fake.spy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (new URL(req.url).pathname === '/api/v1/notify') {
        notifyCalls.push(await req.text());
        return notify(notifyCalls.length);
      }
      return base(input, init);
    }) as never);
  }
  return { ...fake, notifyCalls };
}

async function call(path: string, body: Record<string, unknown>, e: unknown = env()) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
  const res = await worker.fetch(new Request(`https://api.example${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'k', 'X-Divine-Login-Token': 'tok', Origin: 'https://app.example' },
    body: JSON.stringify(body),
  }), e as never, ctx);
  const text = await res.text();
  await Promise.allSettled(pending);
  return { status: res.status, text, json: JSON.parse(text) as Record<string, unknown> };
}
const rpc = (body: Record<string, unknown>, e?: unknown) => call('/api/relay-rpc', body, e);
const rows = async () => (await DB.prepare('SELECT pubkey, kind, source, state FROM account_notices ORDER BY id')
  .all<{ pubkey: string; kind: string; source: string; state: string }>()).results;
const seedRecord = (status: string, endsAt: string | null, endTold = 0) => DB.prepare(
  `INSERT INTO timed_suspensions (pubkey, ends_at, status, set_by, set_at, end_told) VALUES (?, ?, ?, NULL, ?, ?)`,
).bind(TARGET, endsAt, status, new Date().toISOString(), endTold).run();
const endTold = async () => (await DB.prepare('SELECT end_told FROM timed_suspensions WHERE pubkey = ?').bind(TARGET)
  .first<{ end_told: number }>())?.end_told;
const bannedSuspended = (overrides: Partial<ManagementState> = {}) => setup({
  banned: new Set([TARGET]), keycast: new Map([[TARGET, 'banned']]), suspended: new Map([[TARGET, suspension('policy')]]), ...overrides,
});

describe('moderator account messages are recorded', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const table of ['account_notices', 'timed_suspensions', 'moderation_decisions', 'moderation_targets']) {
      await DB.prepare(`DELETE FROM ${table}`).run();
    }
  });

  it('records a ban as one sent ACCOUNT_BANNED row', async () => {
    setup();
    const res = await rpc({ method: 'banpubkey', params: [TARGET, 'r'] });
    expect(res.status).toBe(200);
    expect(await rows()).toEqual([{ pubkey: TARGET, kind: 'ACCOUNT_BANNED', source: 'moderator', state: 'sent' }]);
  });

  // banpubkey refuses an uppercase pubkey, but unsuspendpubkey accepts any spelling, so the
  // restored notice is where a non-canonical key reaches the recorder.
  it('stores the pubkey lowercase when an unsuspend is sent an uppercase one', async () => {
    setup({ keycast: new Map([['a'.repeat(64), 'suspended']]), suspended: new Map([['a'.repeat(64), suspension('policy')]]) });
    const res = await rpc({ method: 'unsuspendpubkey', params: ['A'.repeat(64)] });
    expect(res.status).toBe(200);
    expect(await rows()).toEqual([{ pubkey: 'a'.repeat(64), kind: 'ACCOUNT_RESTORED', source: 'moderator', state: 'sent' }]);
  });

  it('records a suspension as one ACCOUNT_SUSPENDED row', async () => {
    setup();
    await rpc({ method: 'suspendpubkey', params: [TARGET, 'r'] });
    expect(await rows()).toEqual([{ pubkey: TARGET, kind: 'ACCOUNT_SUSPENDED', source: 'moderator', state: 'sent' }]);
  });

  it('records one row, with the retry result, when a suspension notice is retried after a 400', async () => {
    const fake = setup({}, call => call === 1 ? new Response('{}', { status: 400 }) : ok());
    await rpc({ method: 'suspendpubkey', params: [TARGET, 'r'], suspension: { duration: { value: 3, unit: 'days' }, message: { reason: 'harassment_comments' } } });
    expect(fake.notifyCalls).toHaveLength(2);
    expect(await rows()).toEqual([{ pubkey: TARGET, kind: 'ACCOUNT_SUSPENDED', source: 'moderator', state: 'sent' }]);
  });

  it('records an unsuspend that restores the account as ACCOUNT_RESTORED', async () => {
    setup({ keycast: new Map([[TARGET, 'suspended']]), suspended: new Map([[TARGET, suspension('policy')]]) });
    await rpc({ method: 'unsuspendpubkey', params: [TARGET] });
    expect(await rows()).toEqual([{ pubkey: TARGET, kind: 'ACCOUNT_RESTORED', source: 'moderator', state: 'sent' }]);
  });

  it('records nothing for an unsuspend of a banned account, which sends nothing', async () => {
    setup({ banned: new Set([TARGET]), keycast: new Map([[TARGET, 'banned']]), suspended: new Map([[TARGET, suspension('policy')]]) });
    await rpc({ method: 'unsuspendpubkey', params: [TARGET] });
    expect(await rows()).toEqual([]);
  });

  it('records an unban with end_now as ACCOUNT_RESTORED', async () => {
    bannedSuspended();
    await seedRecord('cancelled_ban', FUTURE_END);
    await rpc({ method: 'unbanpubkey', params: [TARGET], suspensionChoice: 'end_now' });
    expect(await rows()).toEqual([{ pubkey: TARGET, kind: 'ACCOUNT_RESTORED', source: 'moderator', state: 'sent' }]);
  });

  it('records an unban with open_ended and no told end as ACCOUNT_SUSPENDED', async () => {
    bannedSuspended();
    await seedRecord('cancelled_ban', FUTURE_END, 0);
    await rpc({ method: 'unbanpubkey', params: [TARGET], suspensionChoice: 'open_ended' });
    expect((await rows()).map(r => r.kind)).toEqual(['ACCOUNT_SUSPENDED']);
  });

  it('records an unban with open_ended and a told end as ACCOUNT_SUSPENSION_CHANGED', async () => {
    bannedSuspended();
    await seedRecord('cancelled_ban', FUTURE_END, 1);
    await rpc({ method: 'unbanpubkey', params: [TARGET], suspensionChoice: 'open_ended' });
    expect((await rows()).map(r => r.kind)).toEqual(['ACCOUNT_SUSPENSION_CHANGED']);
  });

  it('records an unban that resumes a timed suspension as ACCOUNT_SUSPENSION_CHANGED', async () => {
    bannedSuspended();
    await seedRecord('cancelled_ban', FUTURE_END);
    await rpc({ method: 'unbanpubkey', params: [TARGET], suspensionChoice: 'resume' });
    expect((await rows()).map(r => r.kind)).toEqual(['ACCOUNT_SUSPENSION_CHANGED']);
  });

  it('records nothing for an unban that finds no suspension', async () => {
    setup({ banned: new Set([TARGET]), keycast: new Map([[TARGET, 'banned']]) });
    await rpc({ method: 'unbanpubkey', params: [TARGET] });
    expect(await rows()).toEqual([]);
  });

  it('records a changed end date as ACCOUNT_SUSPENSION_CHANGED', async () => {
    setup({ suspended: new Map([[TARGET, suspension('policy')]]) });
    await seedRecord('active', '2030-01-01T00:00:00.000Z');
    const res = await call('/api/suspensions/end', { pubkey: TARGET, duration: { value: 3, unit: 'days' } });
    expect(res.status).toBe(200);
    expect(await rows()).toEqual([{ pubkey: TARGET, kind: 'ACCOUNT_SUSPENSION_CHANGED', source: 'moderator', state: 'sent' }]);
  });

  it('records unconfirmed when the notify request throws, and the caller still logs it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup({}, () => { throw new TypeError('network down'); });
    await rpc({ method: 'banpubkey', params: [TARGET, 'r'] });
    expect((await rows()).map(r => r.state)).toEqual(['unconfirmed']);
    expect(logged.mock.calls.some(c => c[0] === '[notifyAccountState] DM notification error:')).toBe(true);
  });

  it('records unconfirmed for a 503 answer', async () => {
    setup({}, () => new Response('down', { status: 503 }));
    await rpc({ method: 'banpubkey', params: [TARGET, 'r'] });
    expect((await rows()).map(r => r.state)).toEqual(['unconfirmed']);
  });

  it('records failed when moderation-service reports a definite not-sent reason', async () => {
    setup({}, () => ok({ dm_sent: false, reason: 'Rate limited' }));
    await rpc({ method: 'banpubkey', params: [TARGET, 'r'] });
    expect((await rows()).map(r => r.state)).toEqual(['failed']);
  });

  it('a failing insert changes nothing about the send, the response or end_told', async () => {
    const suspend = (e: unknown) => rpc({
      method: 'suspendpubkey', params: [TARGET, 'r'], suspension: { duration: { value: 3, unit: 'days' } },
    }, e);
    // endsAt is now plus three days, so it differs between the two runs.
    const normalize = (v: unknown) => { const j = JSON.parse(JSON.stringify(v)); delete j.endsAt; delete j.suspension?.endsAt; return j; };

    const plain = setup();
    const baseline = await suspend(env());
    const baselineTold = await endTold();
    // The baseline must have recorded, or the failing run below proves nothing about recording.
    expect(await rows()).toHaveLength(1);
    await DB.prepare('DELETE FROM timed_suspensions').run();
    await DB.prepare('DELETE FROM account_notices').run();
    vi.restoreAllMocks();

    const failing = setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let recordAttempts = 0;
    const throwingDb = new Proxy(DB, {
      get(target, prop) {
        if (prop !== 'prepare') { const v = Reflect.get(target, prop); return typeof v === 'function' ? v.bind(target) : v; }
        return (sql: string) => {
          if (sql.includes('account_notices')) { recordAttempts++; throw new Error('boom'); }
          return target.prepare(sql);
        };
      },
    });
    const res = await suspend(env(throwingDb));

    // The failure was actually hit, not skipped.
    expect(recordAttempts).toBeGreaterThan(0);
    expect(res.status).toBe(baseline.status);
    expect(normalize(res.json)).toEqual(normalize(baseline.json));
    expect(plain.notifies).toHaveLength(1);
    expect(failing.notifies).toHaveLength(1);
    expect(normalize(failing.notifies[0])).toEqual(normalize(plain.notifies[0]));
    expect(await endTold()).toBe(baselineTold);
    expect(baselineTold).toBe(1);
    expect(await rows()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Task 4: the timer's own restored messages are recorded, including one that timed out.
// ---------------------------------------------------------------------------

describe('timer account messages are recorded', () => {
  const SET_AT = '2026-11-30T12:00:00.000Z';
  const seedDue = () => DB.prepare(
    `INSERT INTO timed_suspensions (pubkey, ends_at, status, set_by, set_at, version) VALUES (?, ?, 'active', NULL, ?, 1)`,
  ).bind(TARGET, new Date(Date.now() - 60_000).toISOString(), SET_AT).run();
  const tick = () => worker.scheduled({ scheduledTime: Date.UTC(2027, 0, 1, 14, 5) } as ScheduledEvent, env() as never,
    { waitUntil() {} } as never);
  const restoreNotice = async () => (await DB.prepare('SELECT restore_notice FROM timed_suspensions WHERE pubkey = ?')
    .bind(TARGET).first<{ restore_notice: string | null }>())?.restore_notice;
  const dueSetup = (notify: NotifyStub) =>
    setup({ keycast: new Map([[TARGET, 'suspended']]), suspended: new Map([[TARGET, suspension('policy', SET_AT)]]) }, notify);

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const table of ['account_notices', 'timed_suspensions', 'moderation_decisions', 'moderation_targets']) {
      await DB.prepare(`DELETE FROM ${table}`).run();
    }
  });

  it('records a sent restored message with source timer', async () => {
    dueSetup(() => ok());
    await seedDue();
    await tick();
    expect(await rows()).toEqual([{ pubkey: TARGET, kind: 'ACCOUNT_RESTORED', source: 'timer', state: 'sent' }]);
    expect(await restoreNotice()).toBe('sent');
  });

  it('records a definite refusal as failed', async () => {
    dueSetup(() => ok({ dm_sent: false, reason: 'Rate limited' }));
    await seedDue();
    await tick();
    expect((await rows()).map(r => r.state)).toEqual(['failed']);
    expect(await restoreNotice()).toBe('failed');
  });

  it('records the one-time resend of a failed restored message as its own sent row', async () => {
    // Keycast and the relay already show the account restored, so the resend check is clear.
    const fake = setup({}, () => ok());
    await DB.prepare(
      `INSERT INTO timed_suspensions (pubkey, ends_at, status, set_by, set_at, version, restore_notice, restore_notice_attempts, restore_notice_at)
       VALUES (?, ?, 'lifted', NULL, ?, 1, 'failed', 1, ?)`,
    ).bind(TARGET, new Date(Date.now() - 3_600_000).toISOString(), SET_AT, new Date(Date.now() - 300_000).toISOString()).run();
    await tick();
    expect(fake.notifyCalls).toHaveLength(1);
    expect(await rows()).toEqual([{ pubkey: TARGET, kind: 'ACCOUNT_RESTORED', source: 'timer', state: 'sent' }]);
    expect(await restoreNotice()).toBe('sent');
  });

  it('records one unconfirmed row when the message never answers, as the tick records it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = dueSetup(() => new Promise<Response>(() => {}));
    await seedDue();
    const running = tick();
    await vi.waitFor(() => expect(fake.notifyCalls).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(15_000);
    await running;
    expect(await rows()).toEqual([{ pubkey: TARGET, kind: 'ACCOUNT_RESTORED', source: 'timer', state: 'unconfirmed' }]);
    expect(await restoreNotice()).toBe('unconfirmed');
  });
});

// ---------------------------------------------------------------------------
// Task 5: an account's messages are read back, newest first.
// ---------------------------------------------------------------------------

describe('GET /api/account-notices/:pubkey', () => {
  const OTHER = 'e5'.repeat(32);
  const seed = (pubkey: string, kind: string, source: string, state: string, createdAt: string, stateAt = createdAt) =>
    DB.prepare(`INSERT INTO account_notices (pubkey, kind, source, state, created_at, state_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(pubkey, kind, source, state, createdAt, stateAt).run();
  const get = async (id: string, headers: Record<string, string> = { 'X-Admin-Key': 'k' }, e: unknown = env()) => {
    const res = await worker.fetch(new Request(`https://api.example/api/account-notices/${id}`, {
      headers: { Origin: 'https://app.example', ...headers },
    }), e as never, { waitUntil() {} } as unknown as ExecutionContext);
    const text = await res.text();
    return { res, json: JSON.parse(text) as Record<string, unknown> };
  };

  afterEach(async () => {
    await DB.prepare('DELETE FROM account_notices').run();
  });

  it('returns only the asked pubkey, newest first, as camelCase views', async () => {
    await seed(TARGET, 'ACCOUNT_SUSPENDED', 'moderator', 'sent', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z');
    await seed(TARGET, 'ACCOUNT_RESTORED', 'timer', 'failed', '2026-01-03T00:00:00.000Z');
    await seed(OTHER, 'ACCOUNT_BANNED', 'moderator', 'sent', '2026-01-02T00:00:00.000Z');
    await seed(TARGET, 'ACCOUNT_SUSPENSION_CHANGED', 'moderator', 'unconfirmed', '2026-01-02T00:00:00.000Z');
    const { res, json } = await get(TARGET);
    expect(res.status).toBe(200);
    const notices = json.notices as Array<Record<string, unknown>>;
    expect(json.success).toBe(true);
    expect(notices.map(n => n.kind)).toEqual(['ACCOUNT_RESTORED', 'ACCOUNT_SUSPENSION_CHANGED', 'ACCOUNT_SUSPENDED']);
    expect(notices[2]).toEqual({
      id: expect.any(Number), kind: 'ACCOUNT_SUSPENDED', source: 'moderator', state: 'sent',
      createdAt: '2026-01-01T00:00:00.000Z', stateAt: '2026-01-01T00:00:01.000Z',
    });
  });

  it('breaks a created_at tie by newest id first', async () => {
    await seed(TARGET, 'ACCOUNT_SUSPENDED', 'moderator', 'sent', '2026-01-01T00:00:00.000Z');
    await seed(TARGET, 'ACCOUNT_RESTORED', 'moderator', 'sent', '2026-01-01T00:00:00.000Z');
    const { json } = await get(TARGET);
    expect((json.notices as Array<{ kind: string }>).map(n => n.kind)).toEqual(['ACCOUNT_RESTORED', 'ACCOUNT_SUSPENDED']);
  });

  it('answers an uppercase path id with the lowercase rows', async () => {
    await seed(TARGET, 'ACCOUNT_BANNED', 'moderator', 'sent', '2026-01-01T00:00:00.000Z');
    const { json } = await get(TARGET.toUpperCase());
    expect((json.notices as unknown[]).length).toBe(1);
  });

  it('answers 400 for a non-hex id', async () => {
    const { res, json } = await get('not-hex');
    expect(res.status).toBe(400);
    expect(json).toEqual({ success: false, error: 'Invalid pubkey' });
  });

  it('is never cached', async () => {
    const { res } = await get(TARGET);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('refuses a request without admin auth', async () => {
    await seed(TARGET, 'ACCOUNT_BANNED', 'moderator', 'sent', '2026-01-01T00:00:00.000Z');
    const { res, json } = await get(TARGET, {});
    expect(res.status).toBeGreaterThanOrEqual(401);
    expect(res.status).toBeLessThanOrEqual(403);
    expect(json.success).toBe(false);
    expect(json.notices).toBeUndefined();
  });

  it('answers 500 with a name-only log when the read fails', async () => {
    const detail = 'detail that must not be logged';
    const failingDb = new Proxy(DB, {
      get(target, prop) {
        const v = Reflect.get(target, prop);
        if (prop !== 'prepare') return typeof v === 'function' ? v.bind(target) : v;
        return (sql: string) => {
          if (sql.includes('FROM account_notices')) throw new TypeError(detail);
          return target.prepare(sql);
        };
      },
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { res, json } = await get(TARGET, { 'X-Admin-Key': 'k' }, env(failingDb));
      expect(res.status).toBe(500);
      expect(json).toEqual({ success: false, error: 'Failed to read account notices' });
      expect(spy).toHaveBeenCalledWith('Get account notices error:', 'TypeError');
      expect(JSON.stringify(spy.mock.calls)).not.toContain(detail);
    } finally {
      spy.mockRestore();
    }
  });

  it('answers 500 without a database', async () => {
    const { res, json } = await get(TARGET, { 'X-Admin-Key': 'k' }, env(null));
    expect(res.status).toBe(500);
    expect(json).toEqual({ success: false, error: 'Database not configured' });
  });
});
