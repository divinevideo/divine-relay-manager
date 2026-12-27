// ABOUTME: Real-D1 tests for the reason and note a moderator gives with a suspension: checked before
// ABOUTME: the relay is called, saved, sent to the person, and kept out of everywhere else.
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import worker from '../src/index';
import { ensureSchema } from '../src/db';
import { RETENTION_DAYS } from '../../shared/retention';
import { emptyManagementState, managementFake, type ManagementState } from '../src/test-helpers/management-fake';

const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
const PK = 'c3'.repeat(32);
const MOD = 'd4'.repeat(32);
const NOTE = 'PRIVATE-NOTE please stop replying';
const ZENDESK_SECRET = 'zendesk-jwt-secret';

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
  // Through the worker, which then remembers the schema is ready: a test that drops a table needs it
  // to stay dropped, whichever tests ran before.
  setup();
  expect((await call(`/api/decisions/${PK}`)).status).toBe(200);
  vi.restoreAllMocks();
});
afterAll(async () => { await mf?.dispose(); });
afterEach(async () => {
  vi.restoreAllMocks();
  await ensureSchema(DB);
  for (const table of ['age_review_cases', 'timed_suspensions', 'suspension_messages', 'moderation_decisions', 'moderation_targets']) {
    await DB.prepare(`DELETE FROM ${table}`).run();
  }
});

const env = (extra: Record<string, unknown> = {}) => ({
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
  ZENDESK_JWT_SECRET: ZENDESK_SECRET,
  ENVIRONMENT: 'test',
  TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true',
  DB,
  ...extra,
});

// Every console line, so a test can assert the note is in none of them.
function setup(overrides: Partial<ManagementState> = {}) {
  const logged: string[] = [];
  for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(a => a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a)).join(' '));
    });
  }
  const fake = managementFake({ ...emptyManagementState(), keycast: new Map([[PK, 'active']]), moderator: MOD, ...overrides });
  return { ...fake, logged };
}

async function call(path: string, init: RequestInit = {}, e: unknown = env()) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
  const res = await worker.fetch(new Request(`https://api.example${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json', 'X-Admin-Key': 'k', 'X-Divine-Login-Token': 'tok', Origin: 'https://app.example',
      ...init.headers,
    },
  }), e as never, ctx);
  const text = await res.text();
  await Promise.allSettled(pending);
  return { status: res.status, headers: res.headers, text, json: JSON.parse(text) as Record<string, unknown> };
}

const PARAMS = [PK, 'Suspended by moderator'];
const suspend = (suspension: unknown, e?: unknown) =>
  call('/api/relay-rpc', { method: 'POST', body: JSON.stringify({ method: 'suspendpubkey', params: PARAMS, suspension }) }, e);

const FULL = { reason: 'harassment_comments', qualifier: 'follows_earlier', banWarning: true, note: NOTE };
const DAYS = { value: 7, unit: 'days' };

const messages = async () => (await DB.prepare(
  `SELECT m.reason, m.qualifier, m.ban_warning, m.note, d.target_id, d.action, d.reason AS decision_reason
   FROM suspension_messages m JOIN moderation_decisions d ON d.id = m.decision_id ORDER BY d.id`,
).all<Record<string, unknown>>()).results;
const decisions = async () => (await DB.prepare('SELECT action, reason FROM moderation_decisions ORDER BY id')
  .all<{ action: string; reason: string }>()).results;
const seedRecord = (status: string, endTold = 0) => DB.prepare(
  `INSERT INTO timed_suspensions (pubkey, ends_at, status, set_at, end_told) VALUES (?, '2030-01-01T00:00:00.000Z', ?, ?, ?)`,
).bind(PK, status, new Date().toISOString(), endTold).run();
const endTold = async () => (await DB.prepare('SELECT end_told FROM timed_suspensions WHERE pubkey = ?').bind(PK).first<{ end_told: number }>())?.end_told;

describe('suspending with a message', () => {
  it('sends it with the length and end, and saves it with the decision', async () => {
    const fake = setup();
    const res = await suspend({ duration: DAYS, message: { ...FULL, note: `  ${NOTE}\r\n` } });

    expect(res.status).toBe(200);
    const endsAt = (res.json.suspension as { endsAt: string }).endsAt;
    expect(res.json.suspension).toEqual({ endsAt: expect.any(String), recorded: true, decisionRecorded: true, messageRecorded: true });
    expect(fake.notifies).toEqual([{
      recipientPubkey: PK, action: 'ACCOUNT_SUSPENDED', reason: 'Suspended by moderator', endsAt,
      suspension: { ...FULL, length: DAYS },
    }]);
    expect(await endTold()).toBe(1);
    expect(await messages()).toEqual([{
      reason: 'harassment_comments', qualifier: 'follows_earlier', ban_warning: 1, note: NOTE, target_id: PK, action: 'suspend_user',
      decision_reason: `Suspended by moderator until ${endsAt}; reason: harassment in comments; follows an earlier suspension; `
        + 'with a ban warning',
    }]);
    expect(await DB.prepare('SELECT ever_human_reviewed AS r FROM moderation_targets WHERE target_id = ?').bind(PK).first()).toEqual({ r: 1 });
  });

  it('sends and saves only what was given', async () => {
    const fake = setup();
    await suspend({ duration: null, message: { reason: 'harassment_dms' } });
    expect(fake.notifies).toEqual([{
      recipientPubkey: PK, action: 'ACCOUNT_SUSPENDED', reason: 'Suspended by moderator', suspension: { reason: 'harassment_dms' },
    }]);
    expect(await messages()).toEqual([{
      reason: 'harassment_dms', qualifier: null, ban_warning: 0, note: null, target_id: PK, action: 'suspend_user',
      decision_reason: 'Suspended by moderator, no end date; reason: harassment in DMs',
    }]);
  });

  it('keeps the note out of the relay, Keycast, Slack, the logs and the response', async () => {
    // Every table the suspend writes is missing, so it also alerts and logs errors.
    const fake = setup();
    for (const table of ['timed_suspensions', 'suspension_messages']) await DB.prepare(`DROP TABLE ${table}`).run();
    const res = await suspend({ duration: DAYS, message: FULL });

    expect(res.status).toBe(200);
    expect(fake.relayWrites()).toEqual([{ method: 'suspendpubkey', params: PARAMS }]);
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'suspended', actor: MOD }]);
    expect(fake.keycastBodies).toHaveLength(1);
    expect(fake.alerts).toHaveLength(1);
    expect(fake.logged.length).toBeGreaterThan(0);
    expect(JSON.stringify([fake.rpcCalls, fake.keycastBodies, fake.alerts, fake.logged, res.text])).not.toContain('PRIVATE-NOTE');
    // The only place it went.
    expect(fake.notifies).toHaveLength(1);
    expect(fake.notifies[0].suspension).toMatchObject({ note: NOTE });
  });

  it.each([
    ['automatic lifting is off', async () => {}, { TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'false' }],
    ['the end date could not be saved', () => DB.prepare('DROP TABLE timed_suspensions').run(), {}],
    ['there is no database', async () => {}, { DB: undefined }],
  ])('sends no length or end when %s', async (_name, arrange, extra) => {
    const fake = setup();
    await arrange();
    const res = await suspend({ duration: DAYS, message: FULL }, env(extra));
    expect(res.status).toBe(200);
    expect(fake.notifies).toEqual([{
      recipientPubkey: PK, action: 'ACCOUNT_SUSPENDED', reason: 'Suspended by moderator', suspension: FULL,
    }]);
  });

  it.each([
    ['not an object', NOTE], ['null', null], ['an unknown reason', { ...FULL, reason: NOTE }], ['a long note', { ...FULL, note: NOTE.repeat(20) }],
    ['other without a note', { reason: 'other' }], ['banWarning as text', { ...FULL, banWarning: 'true' }],
  ])('suspends nobody when the message is bad: %s', async (_name, message) => {
    const fake = setup();
    const res = await suspend({ duration: DAYS, message });
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ success: false, error: expect.stringContaining('suspension.message'), code: 'invalid_suspension_message' });
    expect([...fake.rpcCalls, ...fake.keycastPuts, ...fake.notifies]).toEqual([]);
    expect(await decisions()).toEqual([]);
    expect(await DB.prepare('SELECT 1 FROM timed_suspensions').first()).toBeNull();
    expect(res.text + fake.logged.join()).not.toContain('PRIVATE-NOTE');
  });

  it('answers a body that is not JSON without repeating any of it', async () => {
    const fake = setup();
    const res = await call('/api/relay-rpc', { method: 'POST', body: `{"note":"${NOTE}` });
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ success: false, error: 'Invalid JSON body' });
    expect(fake.rpcCalls).toEqual([]);
    expect(res.text + fake.logged.join()).not.toContain('PRIVATE');
  });

  it('saves and sends nothing when the relay refuses the suspend', async () => {
    const fake = setup({ fail: { suspendpubkey: true } });
    expect((await suspend({ duration: DAYS, message: FULL })).status).toBe(400);
    expect(fake.notifies).toEqual([]);
    expect(await decisions()).toEqual([]);
    expect(await messages()).toEqual([]);
  });

  it('saves and sends nothing when a timed lift is already running', async () => {
    const fake = setup();
    await seedRecord('lifting');
    expect((await suspend({ duration: DAYS, message: FULL })).status).toBe(409);
    expect([...fake.rpcCalls, ...fake.notifies]).toEqual([]);
    expect(await decisions()).toEqual([]);
  });

  it('saves and sends no message when a timed lift starts during the relay call', async () => {
    const fake = setup({ before: { suspendpubkey: async () => {
      await DB.prepare(`UPDATE timed_suspensions SET status = 'lifting' WHERE pubkey = ?`).bind(PK).run();
    } } });
    await seedRecord('active');
    expect((await suspend({ duration: DAYS, message: FULL })).status).toBe(409);
    expect(fake.notifies).toEqual([]);
    expect(await messages()).toEqual([]);
    const rows = await decisions();
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).not.toContain('harassment');
    expect(JSON.stringify([rows, fake.alerts, fake.logged])).not.toContain('PRIVATE-NOTE');
  });
});

describe('when the message cannot be saved or sent', () => {
  it('still records the suspension, once, and says the message was not saved', async () => {
    const fake = setup();
    await DB.prepare('DROP TABLE suspension_messages').run();
    const res = await suspend({ duration: null, message: FULL });
    expect(res.status).toBe(200);
    expect(res.json.suspension).toEqual({ endsAt: null, recorded: true, decisionRecorded: true, messageRecorded: false });
    expect(fake.relayWrites()).toHaveLength(1);
    expect(await decisions()).toEqual([{ action: 'suspend_user', reason: expect.stringContaining('reason: harassment in comments') }]);
    expect(await DB.prepare('SELECT ever_human_reviewed AS r FROM moderation_targets WHERE target_id = ?').bind(PK).first()).toEqual({ r: 1 });
    expect(fake.notifies[0].suspension).toEqual(FULL);
    expect(fake.logged.join()).toContain('suspension message');
  });

  it('still suspends when moderation-service is down, and sends once', async () => {
    const fake = setup({ fail: { notify: true } });
    const res = await suspend({ duration: DAYS, message: FULL });
    expect(res.status).toBe(200);
    expect(fake.relayWrites()).toHaveLength(1);
    expect(fake.notifies).toHaveLength(1);
    expect(await messages()).toHaveLength(1);
    expect(await endTold()).toBe(0);
  });
});

describe('when an end date the person was told no longer applies', () => {
  it.each([
    ['no end date', null, {}],
    ['automatic lifting off', DAYS, { TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'false' }],
  ])('sends the reason and the withdrawal together: %s', async (_name, duration, extra) => {
    const fake = setup();
    await seedRecord('active', 1);
    await suspend({ duration, message: FULL }, env(extra));
    expect(fake.notifies).toEqual([{
      recipientPubkey: PK, action: 'ACCOUNT_SUSPENDED', reason: 'Suspended by moderator', endDateWithdrawn: true, suspension: FULL,
    }]);
    expect(await endTold()).toBe(0);
  });

  it('still withdraws the date when an older moderation-service refuses the pair', async () => {
    const fake = setup({ legacyNotify: true });
    await seedRecord('active', 1);
    await suspend({ duration: null, message: FULL });
    expect(fake.notifies.slice(1)).toEqual([{
      recipientPubkey: PK, action: 'ACCOUNT_SUSPENSION_CHANGED', reason: 'Suspension end date withdrawn', endDateWithdrawn: true,
    }]);
    expect(await endTold()).toBe(0);
    expect(fake.logged.join()).toContain('without the reason and note');
  });

  it('keeps the told flag when the message is not sent', async () => {
    setup({ notifyAnswer: { dm_sent: false } });
    await seedRecord('active', 1);
    await suspend({ duration: null, message: FULL });
    expect(await endTold()).toBe(1);
  });
});

describe('suspending without a message', () => {
  it('answers, records and sends as before', async () => {
    const fake = setup();
    const res = await suspend({ duration: null });
    expect(res.json).toEqual({ success: true, result: true, suspension: { endsAt: null, recorded: true, decisionRecorded: true } });
    expect(fake.notifies).toEqual([{ recipientPubkey: PK, action: 'ACCOUNT_SUSPENDED', reason: 'Suspended by moderator' }]);
    expect(await decisions()).toEqual([{ action: 'suspend_user', reason: 'Suspended by moderator, no end date' }]);
    expect(await messages()).toEqual([]);
  });

  it('withdraws a told date as before', async () => {
    const fake = setup();
    await seedRecord('active', 1);
    await suspend({ duration: null });
    expect(fake.notifies).toEqual([{
      recipientPubkey: PK, action: 'ACCOUNT_SUSPENSION_CHANGED', reason: 'Suspension end date withdrawn', endDateWithdrawn: true,
    }]);
  });
});

describe('reading a saved message', () => {
  const b64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString('base64url');
  async function zendeskJwt() {
    const now = Math.floor(Date.now() / 1000);
    const body = `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64(JSON.stringify({ iss: 'zendesk', iat: now, exp: now + 300, email: 'a@example.test' }))}`;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(ZENDESK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return `${body}.${b64(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))))}`;
  }

  it('shows it in the account\'s own history, on its own row only', async () => {
    setup();
    await suspend({ duration: null });
    await suspend({ duration: null, message: FULL });
    await suspend({ duration: null, message: { reason: 'harassment_dms' } });
    const { headers, json } = await call(`/api/decisions/${PK}`);
    expect(headers.get('Cache-Control')).toBe('private, no-store');
    const rows = json.decisions as Record<string, unknown>[];
    expect(rows.map(r => r.suspension_message)).toEqual([{ reason: 'harassment_dms' }, FULL, undefined]);
    // The oldest row has no message, so it reads exactly as before.
    expect(Object.keys(rows[2]).sort()).toEqual(
      ['action', 'created_at', 'id', 'moderator_pubkey', 'reason', 'report_id', 'reporter_pubkey', 'target_id', 'target_type']);
    expect(Object.keys(rows[1]).sort()).toEqual([...Object.keys(rows[2]), 'suspension_message'].sort());
    expect(rows[1].reason).toContain('Suspended by moderator, no end date');
    expect((await call(`/api/decisions/${'b2'.repeat(32)}`)).json.decisions).toEqual([]);
  });

  describe('a year later', () => {
    const age = (minutes: string) => DB.prepare(`UPDATE moderation_decisions SET created_at = datetime('now', ?, ?)`)
      .bind(`-${RETENTION_DAYS.suspensionNote} days`, minutes).run();
    const history = async () => ((await call(`/api/decisions/${PK}`)).json.decisions as Record<string, unknown>[])
      .map(r => r.suspension_message);
    const OTHER = { reason: 'other', qualifier: 'more_serious', note: NOTE };
    const withoutNote = [{ reason: 'other', qualifier: 'more_serious' }, { reason: 'harassment_comments', qualifier: 'follows_earlier', banWarning: true }];

    it('no longer shows the note, even before it is deleted', async () => {
      setup();
      await suspend({ duration: null, message: FULL });
      await suspend({ duration: null, message: OTHER });
      await age('+1 minute');
      expect(await history()).toEqual([OTHER, FULL]);
      await age('-1 minute');
      expect((await messages()).map(m => m.note)).toEqual([NOTE, NOTE]);
      expect(await history()).toEqual(withoutNote);
    });

    it('the hourly cron deletes the note, and the history still reads', async () => {
      const fake = setup();
      await suspend({ duration: null, message: FULL });
      await suspend({ duration: null, message: OTHER });
      await age('-1 minute');
      await worker.scheduled({ scheduledTime: Date.UTC(2027, 0, 1, 14, 0) } as ScheduledEvent, env() as never, { waitUntil() {} } as never);
      expect((await messages()).map(m => m.note)).toEqual([null, null]);
      expect(await history()).toEqual(withoutNote);
      expect(fake.logged).toContain('[scheduled] Disposed 2 expired protected record(s)');
      expect(fake.logged.join()).not.toContain('PRIVATE-NOTE');
    });
  });

  it('shows the note in no other read', async () => {
    setup();
    await suspend({ duration: null, message: FULL });
    const all = await call('/api/decisions');
    expect(all.json.decisions).toHaveLength(1);
    const states = await call('/api/resolution-state');
    const list = await call('/api/suspensions');
    const zendesk = await call(`/api/zendesk/context?pubkey=${PK}`, { headers: { Authorization: `Bearer ${await zendeskJwt()}` } });
    expect((zendesk.json.context as { decisions: unknown[] }).decisions).toHaveLength(1);
    for (const read of [all, states, list, zendesk]) {
      expect(read.status).toBe(200);
      expect(read.text).not.toContain('PRIVATE-NOTE');
      expect(read.text).not.toContain('suspension_message');
    }
  });
});

describe('suspension_messages schema', () => {
  it('is the same from the migration and from ensureSchema', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      const sql = readFileSync(new URL('../migrations/0027_suspension_messages.sql', import.meta.url), 'utf8');
      await db2.prepare(sql.replace(/^--.*$/gm, '').replace(/;\s*$/, '')).run();
      const ddl = async (d: D1Database) => (await d.prepare(`SELECT sql FROM sqlite_master WHERE name = 'suspension_messages'`)
        .first<{ sql: string }>())!.sql.replace(/\s+/g, ' ').replace(/ ?([(),]) ?/g, '$1');
      expect(await ddl(db2)).toBe(await ddl(DB));
    } finally { await fresh.dispose(); }
  });

  it('goes when its decision is deleted', async () => {
    setup();
    await suspend({ duration: null, message: FULL });
    await DB.prepare('DELETE FROM moderation_decisions').run();
    expect(await DB.prepare('SELECT 1 FROM suspension_messages').first()).toBeNull();
  });
});

describe("reading a list address's history", () => {
  it('returns only the rows recorded on the address, not another type stored under the same id', async () => {
    setup();
    const address = `30005:${PK}:show`;
    for (const type of ['address', 'event']) {
      await DB.prepare(
        `INSERT INTO moderation_decisions (target_type, target_id, action, moderator_pubkey) VALUES (?, ?, 'dismissed', ?)`,
      ).bind(type, address, MOD).run();
    }
    const { status, json } = await call(`/api/decisions/${encodeURIComponent(address)}?targetType=address`);
    expect(status).toBe(200);
    expect((json.decisions as Record<string, unknown>[]).map(r => r.target_type)).toEqual(['address']);
  });
});
