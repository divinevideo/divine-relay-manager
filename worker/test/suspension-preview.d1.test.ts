// ABOUTME: Real-D1 route tests for the suspension message preview: it sends moderation-service
// ABOUTME: the same notice body the real suspend sends, read from the same record and switch.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import worker from '../src/index';
import { ensureSchema } from '../src/db';
import { emptyManagementState, managementFake, type ManagementState } from '../src/test-helpers/management-fake';

const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
const PK = 'c3'.repeat(32);
const MOD = 'd4'.repeat(32);
// Invented.
const MESSAGE = { reason: 'harassment_dms', qualifier: 'follows_earlier', banWarning: true, note: 'An invented note.\nWith a line break.' };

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

async function preview(body: Record<string, unknown>, e: unknown = env(), w: typeof worker = worker) {
  const res = await w.fetch(new Request('https://api.example/api/suspensions/message-preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'k', Origin: 'https://app.example' },
    body: JSON.stringify(body),
  }), e as never, { waitUntil: () => {} } as unknown as ExecutionContext);
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

async function seedRecord(endsAt: string | null, endTold: number) {
  await DB.prepare(
    `INSERT INTO timed_suspensions (pubkey, ends_at, status, set_by, set_at, end_told)
     VALUES (?, ?, 'active', NULL, ?, ?)`,
  ).bind(PK, endsAt, new Date().toISOString(), endTold).run();
}

// The notify body minus what only the real send carries: the recipient, and the reason (the
// moderator's relay reason there, a fixed one in the preview; moderation-service ignores reason
// for every ACCOUNT_* action). endsAt is compared only for presence where both carry one: the two
// are computed a moment apart.
function comparable(body: Record<string, unknown>, dropEnd: boolean) {
  const { recipientPubkey: _r, reason: _reason, ...rest } = body;
  if (dropEnd) delete rest.endsAt;
  return rest;
}

describe('suspension message preview: the same body as the real suspend', () => {
  it.each([
    ['lifting on, 3 days, never told', 'true', { value: 3, unit: 'days' }, null],
    ['lifting off, 3 days, told before', undefined, { value: 3, unit: 'days' }, 1],
    ['lifting on, no end, told before', 'true', null, 1],
    ['lifting off, no end, never told', 'false', null, 0],
  ] as const)('%s', async (_name, lifting, duration, told) => {
    const fake = setup();
    if (told !== null) await seedRecord(told ? '2026-12-01T00:00:00.000Z' : null, told);
    const e = envWithAutoLift(lifting);
    const suspensionField = { duration, message: MESSAGE };

    const p = await preview({ pubkey: PK, suspension: suspensionField }, e);
    expect(p).toEqual({ status: 200, json: { text: 'PREVIEW' } });
    const res = await rpc({ method: 'suspendpubkey', params: [PK, 'policy'], suspension: suspensionField }, e);
    expect(res.status).toBe(200);

    expect(fake.previews).toHaveLength(1);
    expect(fake.notifies).toHaveLength(1);
    const sent = fake.notifies[0] as Record<string, unknown>;
    const previewed = fake.previews[0];
    const bothDated = 'endsAt' in sent && 'endsAt' in previewed;
    if (bothDated) {
      expect(typeof sent.endsAt).toBe('string');
      expect(typeof previewed.endsAt).toBe('string');
    }
    expect(comparable(previewed, bothDated)).toEqual(comparable(sent, bothDated));
    expect('endsAt' in previewed).toBe('endsAt' in sent);
  });

  it('with lifting off and never told, previews no end and no length', async () => {
    const fake = setup();
    const p = await preview({ pubkey: PK, suspension: { duration: { value: 3, unit: 'days' }, message: MESSAGE } }, envWithAutoLift(undefined));
    expect(p.json).toEqual({ text: 'PREVIEW' });
    expect(fake.previews[0]).not.toHaveProperty('endsAt');
    expect(fake.previews[0]).not.toHaveProperty('endDateWithdrawn');
    expect(fake.previews[0].suspension).not.toHaveProperty('length');
  });

  it('with lifting off and told before, previews the withdrawal', async () => {
    const fake = setup();
    await seedRecord('2026-12-01T00:00:00.000Z', 1);
    await preview({ pubkey: PK, suspension: { duration: { value: 3, unit: 'days' }, message: MESSAGE } }, envWithAutoLift(undefined));
    expect(fake.previews[0]).toMatchObject({ action: 'ACCOUNT_SUSPENDED', endDateWithdrawn: true });
  });

  it('writes nothing', async () => {
    setup();
    await seedRecord('2026-12-01T00:00:00.000Z', 1);
    const before = await DB.prepare('SELECT * FROM timed_suspensions').all();
    await preview({ pubkey: PK, suspension: { duration: null, message: MESSAGE } });
    expect((await DB.prepare('SELECT * FROM timed_suspensions').all()).results).toEqual(before.results);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM moderation_decisions').first<{ n: number }>())?.n).toBe(0);
  });

  it('says the route is missing against a moderation-service that predates it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup({ legacyPreview: true });
    const p = await preview({ pubkey: PK, suspension: { duration: null, message: MESSAGE } });
    expect(p).toEqual({ status: 200, json: { unavailable: { cause: 'no_route' } } });
    expect(error.mock.calls.flat()).toContain('[suspensionPreview] moderation-service has no preview route');
  });

  it.each([
    ['there are none', { SERVICE_API_TOKEN: undefined }],
    ['the bound token resolves empty', { SERVICE_API_TOKEN: { get: async () => '' } }],
  ])('says the credentials are missing when %s', async (_name, over) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = setup();
    const p = await preview({ pubkey: PK, suspension: { duration: null, message: MESSAGE } }, { ...(env() as object), ...over });
    expect(p).toEqual({ status: 200, json: { unavailable: { cause: 'no_credentials' } } });
    expect(fake.previews).toHaveLength(0);
  });

  it('says it is the database when the schema cannot be prepared', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = setup();
    const broken = { prepare: () => { throw new Error('D1 down'); }, batch: async () => { throw new Error('D1 down'); }, exec: async () => { throw new Error('D1 down'); } };
    // A worker prepares its schema once and remembers, so this needs one that has just started.
    vi.resetModules();
    const { default: cold } = await import('../src/index');
    const p = await preview({ pubkey: PK, suspension: { duration: null, message: MESSAGE } }, { ...(env() as object), DB: broken }, cold);
    expect(p).toEqual({ status: 200, json: { unavailable: { cause: 'database' } } });
    expect(error.mock.calls.flat()).toContain('[suspensionPreview] relay-manager database error (Error)');
    expect(fake.previews).toHaveLength(0);
  });
});
