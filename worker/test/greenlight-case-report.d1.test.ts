import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import { seedGreenlightApplication } from '../src/test-helpers/greenlight-case';
import { ReportWatcher, type ReportEvent, type ReportWatcherEnv } from '../src/ReportWatcher';
import { partialEnv } from '../src/test-helpers/partial-env';
import { fetchAccountIdentity } from '../src/relay-profile';

vi.mock('../src/relay-profile', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/relay-profile')>(),
  fetchAccountIdentity: vi.fn(),
}));

// ReportWatcher's constructor looks for unfinished quarantine jobs in a storage
// transaction. These cases have none.
const noQuarantineJobs = { transaction: async (fn: (tx: unknown) => unknown) => fn({ getAlarm: async () => null, list: async () => new Map() }) };

let mf: Miniflare;
let DB: D1Database;
let watcherEnv: ReportWatcherEnv;
beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };', compatibilityDate: '2024-12-01', d1Databases: ['DB'] });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  watcherEnv = partialEnv<ReportWatcherEnv>({ DB });
  await ensureSchema(DB);
});
afterAll(async () => { await mf.dispose(); });

// Greenlight intake is retired (2026-12-15), so no family application can be
// started any more. Applications opened before then still take incoming reports.
describe('an incoming age report on a Greenlight application opened before retirement', () => {
  it.each(['open_reported', 'submitted_for_review'])('attaches an incoming report to a %s family case without replacing an earlier reporter', async (caseState) => {
    await DB.prepare('DELETE FROM age_review_cases').run();
    vi.mocked(fetchAccountIdentity).mockResolvedValue({ completed: true, profile: null });
    const state = { storage: { get: async () => undefined, put: async () => {}, ...noQuarantineJobs }, blockConcurrencyWhile: async (callback: () => Promise<void>) => callback() } as unknown as DurableObjectState;
    const watcher = new ReportWatcher(state, watcherEnv);
    const owner = 'd'.repeat(64);
    await seedGreenlightApplication(DB, owner);
    await DB.prepare('UPDATE age_review_cases SET state = ? WHERE pubkey = ?').bind(caseState, owner).run();
    const event: ReportEvent = { id: 'e'.repeat(64), pubkey: 'f'.repeat(64), kind: 1984, content: '', tags: [['p', owner]], created_at: Math.floor(Date.now() / 1000) };
    await watcher['createAgeReviewCase'](event, owner);
    await watcher['createAgeReviewCase']({ ...event, id: '1'.repeat(64), pubkey: '2'.repeat(64) }, owner);
    const row = await DB.prepare('SELECT report_id, reporter_pubkey, created_via FROM age_review_cases WHERE pubkey = ?').bind(owner).first();
    expect(row).toEqual({ report_id: event.id, reporter_pubkey: event.pubkey, created_via: 'greenlight_application' });
  });
});

// The report path looks up the account's identity before it inserts. A family
// case that opened during that lookup (before retirement, the start route; now
// only a case already being written when the report arrived) must not cause a
// second active case, and the report's capture fills in a case that has none.
describe('an incoming age report when a family case opens during its identity lookup', () => {
  function pausedLookup(result: Awaited<ReturnType<typeof fetchAccountIdentity>>) {
    let releaseLookup!: () => void;
    let lookupStarted!: () => void;
    const lookupGate = new Promise<void>((resolve) => { releaseLookup = resolve; });
    const lookupEntered = new Promise<void>((resolve) => { lookupStarted = resolve; });
    vi.mocked(fetchAccountIdentity).mockReset();
    vi.mocked(fetchAccountIdentity).mockImplementationOnce(async () => {
      lookupStarted();
      await lookupGate;
      return result;
    });
    return { lookupEntered, releaseLookup };
  }
  function watcher() {
    const state = {
      storage: { get: async () => undefined, put: async () => {}, ...noQuarantineJobs },
      blockConcurrencyWhile: async (callback: () => Promise<void>) => callback(),
    } as unknown as DurableObjectState;
    return new ReportWatcher(state, watcherEnv);
  }

  it('keeps one active case and attaches the report to the family case', async () => {
    await DB.prepare('DELETE FROM age_review_cases').run();
    await DB.prepare("DELETE FROM moderation_decisions WHERE action = 'age_review_case_created'").run();
    const { lookupEntered, releaseLookup } = pausedLookup({ completed: true, profile: null });
    const owner = 'a'.repeat(64);
    const event: ReportEvent = { id: 'c'.repeat(64), pubkey: 'b'.repeat(64), kind: 1984,
      content: '', tags: [['p', owner]], created_at: Math.floor(Date.now() / 1000) };
    const report = watcher()['createAgeReviewCase'](event, owner);
    await lookupEntered;
    await seedGreenlightApplication(DB, owner);
    releaseLookup();
    await report;
    const row = await DB.prepare('SELECT report_id, reporter_pubkey FROM age_review_cases WHERE pubkey = ?').bind(owner).first<{ report_id: string; reporter_pubkey: string }>();
    expect(row).toEqual({ report_id: event.id, reporter_pubkey: event.pubkey });
    expect((await DB.prepare("SELECT COUNT(*) AS count FROM age_review_cases WHERE pubkey = ? AND state NOT IN ('cleared', 'denied_closed')").bind(owner).first<{ count: number }>())?.count).toBe(1);
    expect((await DB.prepare("SELECT COUNT(*) AS count FROM moderation_decisions WHERE action = 'age_review_case_created'").first<{ count: number }>())?.count).toBe(0);
  });

  it('fills in the report identity when the family case has no completed capture', async () => {
    await DB.prepare('DELETE FROM age_review_cases').run();
    const { lookupEntered, releaseLookup } = pausedLookup({ completed: true, profile: { name: 'Synthetic name', isVineImport: false, vineUsername: 'synthetic' } });
    const owner = '3'.repeat(64);
    const event: ReportEvent = { id: '4'.repeat(64), pubkey: '5'.repeat(64), kind: 1984,
      content: '', tags: [['p', owner]], created_at: Math.floor(Date.now() / 1000) };
    const report = watcher()['createAgeReviewCase'](event, owner);
    await lookupEntered;
    await seedGreenlightApplication(DB, owner);
    releaseLookup();
    await report;
    const row = await DB.prepare('SELECT account_name, account_vine_username, identity_captured_at FROM age_review_cases WHERE pubkey = ?')
      .bind(owner).first<{ account_name: string; account_vine_username: string; identity_captured_at: string | null }>();
    expect(row).toMatchObject({ account_name: 'Synthetic name', account_vine_username: 'synthetic' });
    expect(row?.identity_captured_at).toBeTruthy();
  });

  it('keeps the family case capture when it already has one', async () => {
    await DB.prepare('DELETE FROM age_review_cases').run();
    const { lookupEntered, releaseLookup } = pausedLookup({ completed: true, profile: { name: 'Loser name', isVineImport: false, vineUsername: 'loser' } });
    const owner = 'b'.repeat(64);
    const event: ReportEvent = { id: '0'.repeat(64), pubkey: 'e'.repeat(64), kind: 1984,
      content: '', tags: [['p', owner]], created_at: Math.floor(Date.now() / 1000) };
    const report = watcher()['createAgeReviewCase'](event, owner);
    await lookupEntered;
    const id = await seedGreenlightApplication(DB, owner);
    await DB.prepare(`UPDATE age_review_cases SET account_name = 'Winner name', account_vine_username = 'winner',
      identity_captured_at = datetime('now') WHERE id = ?`).bind(id).run();
    releaseLookup();
    await report;
    const row = await DB.prepare('SELECT account_name, account_vine_username FROM age_review_cases WHERE pubkey = ?')
      .bind(owner).first<{ account_name: string; account_vine_username: string }>();
    expect(row).toEqual({ account_name: 'Winner name', account_vine_username: 'winner' });
  });
});
