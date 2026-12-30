// Real intake and D1. Never contacts an account, relay or Keycast.
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import { processAgeCheck, queueAgeCheck } from '../src/age-check';
import { readPubkeyBan } from '../src/nip86';
import { readSuspensionEntry } from '../src/suspended-content';
import { partialEnv } from '../src/test-helpers/partial-env';
import { getUserStatus } from '../src/keycast-client';
import { openReportedAgeReviewCase } from '../src/reported-age-review';

vi.mock('../src/relay-profile', () => ({ fetchAccountIdentity: async () => ({ completed: true, profile: null }) }));
vi.mock('../src/nip86', () => ({ readPubkeyBan: vi.fn() }));
vi.mock('../src/suspended-content', () => ({ readSuspensionEntry: vi.fn() }));
vi.mock('../src/keycast-client', () => ({ getUserStatus: vi.fn() }));

const pk = 'ab'.repeat(32);
const reporterPubkey = 'cd'.repeat(32);
const env = partialEnv<Parameters<typeof processAgeCheck>[1]>({ AGE_CHECK_FROM: '2026-01-01T00:00:00Z' });
const send = vi.fn(async () => 'sent' as const);
let mf: Miniflare;
let db: D1Database;

beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01', d1Databases: ['DB'] });
  db = (await mf.getD1Database('DB')) as unknown as D1Database;
  await ensureSchema(db);
});
afterAll(async () => mf.dispose());
beforeEach(async () => {
  await db.prepare('DELETE FROM protected_minor_account_bindings').run();
  await db.prepare('DELETE FROM protected_minor_subjects').run();
  await db.prepare('DELETE FROM age_review_cases').run();
  send.mockClear();
  vi.mocked(readPubkeyBan).mockResolvedValue(false);
  vi.mocked(readSuspensionEntry).mockResolvedValue({ suspended: false });
  vi.mocked(getUserStatus).mockResolvedValue({ success: true, verified_minor: false, status: 'active' });
});

const open = (privateReport = false, pubkey = pk, settings = env) =>
  openReportedAgeReviewCase(db, settings, pubkey, privateReport
    ? { kind: 'private_report', reportId: 'private', reporterPubkey }
    : { kind: 'report', reportEventId: 'ef'.repeat(32), reporterPubkey },
  async () => true, 'test', { reportedAtMs: Date.now() });
const tick = () => processAgeCheck(db, env, async () => send);
const status = () => db.prepare('SELECT age_check_status FROM age_review_cases WHERE pubkey = ?').bind(pk).first('age_check_status');

it('fails closed without a valid activation time and never replays older reports', async () => {
  for (const from of [undefined, 'true', '2026-02-30T00:00:00Z', '2999-01-01T00:00:00Z']) {
    expect(queueAgeCheck(from, Date.now())).toBe(false);
  }
  expect(queueAgeCheck(env.AGE_CHECK_FROM, Date.now() - 86401000)).toBe(false);
  expect(queueAgeCheck(env.AGE_CHECK_FROM, Date.now() + 60000)).toBe(false);
  await open(false, pk, { ...env, AGE_CHECK_FROM: '' });
  await tick();
  expect(await status()).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it.each([true, false])('sends once across duplicate intake and concurrent ticks, private=%s', async privateReport => {
  await open(privateReport);
  await open(!privateReport);
  const read = () => db.prepare('SELECT state, version, deadline_at, clock_paused FROM age_review_cases').first();
  const before = await read();
  expect(await status()).toBe('queued');
  await processAgeCheck(db, { ...env, AGE_CHECK_FROM: undefined }, async () => send);
  expect(send).not.toHaveBeenCalled();
  await Promise.all([tick(), tick()]);
  await tick();
  expect(send).toHaveBeenCalledExactlyOnceWith(pk, expect.anything());
  expect(await status()).toBe('sent');
  expect(await read()).toEqual(before);
});

it.each(['not_sent', 'unknown', 'timed_out'] as const)('does not repeat %s', async outcome => {
  await open();
  await processAgeCheck(db, env, async () => async () => outcome);
  await tick();
  expect(await status()).toBe(outcome === 'not_sent' ? 'not_sent' : 'unknown');
  expect(send).not.toHaveBeenCalled();
});

it('keeps an interrupted dispatch uncertain and does not resend', async () => {
  await open();
  await expect(processAgeCheck(db, env, async () => async () => { throw Error('lost'); })).rejects.toThrow('lost');
  await tick();
  expect(await status()).toBe('unknown');
  expect(send).not.toHaveBeenCalled();
});

it.each([{ success: false }, { success: true, verified_minor: true, status: 'active' },
  { success: true, verified_minor: false, status: 'suspended' }])('requires an active account and clear classification', async answer => {
  await open();
  vi.mocked(getUserStatus).mockResolvedValue(answer);
  await tick();
  expect(send).not.toHaveBeenCalled();
  expect(await status()).toBe('manual');
});

it('rechecks case state after preparing the send', async () => {
  await open();
  await processAgeCheck(db, env, async () => {
    await db.prepare("UPDATE age_review_cases SET state='cleared', version=version+1").run();
    return send;
  });
  await tick();
  expect(send).not.toHaveBeenCalled();
  expect(await status()).toBe('manual');
});

it('limits one reporter to a single contact per day', async () => {
  await open();
  await tick();
  await db.prepare("UPDATE age_review_cases SET age_check_at=datetime('now','-1 hour')").run();
  await open(true, '23'.repeat(32));
  await tick();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await db.prepare("SELECT count(*) AS n FROM age_review_cases WHERE age_check_status='manual'").first('n')).toBe(1);
});

it.each([
  "clock_paused=1",
  "created_at=datetime('now','-2 days')",
  "reporter_pubkey=pubkey",
  "suspected_age_band='under_13'",
  "zendesk_ticket_id=1",
])('leaves ineligible cases for a moderator (%s)', async change => {
  await open();
  await db.prepare(`UPDATE age_review_cases SET ${change}`).run();
  await tick();
  expect(await status()).toBe('manual');
  expect(send).not.toHaveBeenCalled();
});

it('skips a recent second report even with a different reporter', async () => {
  await open();
  await db.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
    VALUES ('earlier', ?, 'cleared', datetime('now','-20 days'))`).bind(pk).run();
  await tick();
  expect(send).not.toHaveBeenCalled();
});

it('suppresses contact when a protected binding appears during preparation', async () => {
  await open();
  await processAgeCheck(db, env, async () => {
    await db.prepare(`INSERT INTO protected_minor_subjects (subject_id, classification_state, classified_at)
      VALUES ('protected', 'active', datetime('now'))`).run();
    await db.prepare(`INSERT INTO protected_minor_account_bindings (id, subject_id, pubkey, bound_at)
      VALUES ('binding', 'protected', ?, datetime('now'))`).bind(pk).run();
    return send;
  });
  expect(send).not.toHaveBeenCalled();
});

it('hands off a preparation failure without blocking the next case', async () => {
  await open();
  await processAgeCheck(db, env, async () => { throw Error('not ready'); });
  expect(await status()).toBe('manual');
  await open(true, '12'.repeat(32));
  await tick();
  expect(send).toHaveBeenCalledExactlyOnceWith('12'.repeat(32), expect.anything());
});

it.each(['ban', 'suspension', 'unknown ban', 'unknown suspension'])(
  'leaves a relay %s for review even if Keycast is active', async conflict => {
    await open();
    if (conflict === 'ban') vi.mocked(readPubkeyBan).mockResolvedValue(true);
    if (conflict === 'suspension') vi.mocked(readSuspensionEntry).mockResolvedValue({
      suspended: true, reason: null, suspendedAt: null,
    });
    if (conflict === 'unknown ban') vi.mocked(readPubkeyBan).mockResolvedValue('unknown');
    if (conflict === 'unknown suspension') vi.mocked(readSuspensionEntry).mockResolvedValue('unknown');
    await tick();
    expect(send).not.toHaveBeenCalled();
    expect(await status()).toBe('manual');
  },
);
