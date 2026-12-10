// ABOUTME: Under-16 report intake against a real D1: a report that already opened or was attached to
// ABOUTME: a case never opens another one when it is handled again, whatever that case's state.

import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGE_REVIEW_ACTION } from '../../shared/age-review';
import { ensureSchema } from '../src/db';
import { fetchAccountIdentity } from '../src/relay-profile';
import { openReportedAgeReviewCase, type ReportedAgeReviewDecision } from '../src/reported-age-review';

// The case captures the account's profile from the relay; no relay is reached here.
vi.mock('../src/relay-profile', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/relay-profile')>(),
  fetchAccountIdentity: vi.fn(),
}));

const REPORTED = 'a1'.repeat(32);
const REPORTER = 'b2'.repeat(32);
const REPORT_ID = 'c3'.repeat(32);
const OTHER_REPORT_ID = 'd4'.repeat(32);

let mf: Miniflare;
let DB: D1Database;

beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01', d1Databases: ['DB'] });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => mf.dispose());

let decisions: ReportedAgeReviewDecision[];

beforeEach(async () => {
  await DB.prepare('DELETE FROM age_review_cases').run();
  decisions = [];
  vi.mocked(fetchAccountIdentity).mockReset();
  vi.mocked(fetchAccountIdentity).mockResolvedValue({ completed: true, profile: null });
  // Keycast is not configured (no KEYCAST_URL), so the approved-minor check
  // answers from the local registry alone and nothing leaves the test.
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network expected'); }));
});
afterEach(() => vi.unstubAllGlobals());

const intake = (reportEventId: string) => openReportedAgeReviewCase(
  DB,
  { RELAY_URL: 'wss://relay.example.test' },
  REPORTED,
  { kind: 'report', reportEventId, reporterPubkey: REPORTER },
  async (decision) => { decisions.push(decision); return true; },
  '[test]',
);

const cases = async () => (await DB.prepare('SELECT id, state, report_id FROM age_review_cases ORDER BY created_at, id')
  .all<{ id: string; state: string; report_id: string | null }>()).results;

async function startFamilyApplication(): Promise<string> {
  const caseId = crypto.randomUUID();
  await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, suspected_age_band, state, allowed_resolution, created_via)
    VALUES (?, ?, 'age_13_15', 'open_reported', 'parent_video_or_email', 'greenlight_application')`)
    .bind(caseId, REPORTED).run();
  return caseId;
}

describe('under-16 report intake run again for the same report', () => {
  it('opens no second case after a moderator closed the case that report opened', async () => {
    const first = await intake(REPORT_ID);
    expect(first.outcome).toBe('opened');
    await DB.prepare(`UPDATE age_review_cases SET state = 'cleared', closed_at = datetime('now')`).run();

    const again = await intake(REPORT_ID);

    expect(again).toEqual({ outcome: 'exists', caseId: first.caseId });
    expect(await cases()).toEqual([{ id: first.caseId, state: 'cleared', report_id: REPORT_ID }]);
    expect(decisions.filter(d => d.action === AGE_REVIEW_ACTION.caseCreated)).toHaveLength(1);
  });

  it('opens no case for a report a family application took, after that case closed', async () => {
    // A family started Greenlight first; the report was then attached to that case.
    const familyCase = await startFamilyApplication();
    expect((await intake(REPORT_ID)).outcome).toBe('exists');
    await DB.prepare(`UPDATE age_review_cases SET state = 'denied_closed', closed_at = datetime('now')`).run();

    const again = await intake(REPORT_ID);

    expect(again).toEqual({ outcome: 'exists', caseId: familyCase });
    expect((await cases()).map(c => c.id)).toEqual([familyCase]);
  });

  it('leaves a newer family application available for a new report when an old report is replayed', async () => {
    const original = await intake(REPORT_ID);
    expect(original.outcome).toBe('opened');
    await DB.prepare(`UPDATE age_review_cases SET state = 'cleared', closed_at = datetime('now') WHERE id = ?`)
      .bind(original.caseId).run();
    const familyCase = await startFamilyApplication();

    const replay = await intake(REPORT_ID);
    expect(await cases()).toContainEqual({ id: familyCase, state: 'open_reported', report_id: null });
    expect(replay).toEqual({ outcome: 'exists', caseId: original.caseId });

    expect(await intake(OTHER_REPORT_ID)).toEqual({ outcome: 'exists', caseId: familyCase });
    expect(await cases()).toContainEqual({ id: familyCase, state: 'open_reported', report_id: OTHER_REPORT_ID });
  });

  it('still opens a case for a different report once the earlier case closed', async () => {
    await intake(REPORT_ID);
    await DB.prepare(`UPDATE age_review_cases SET state = 'cleared', closed_at = datetime('now')`).run();

    const next = await intake(OTHER_REPORT_ID);

    expect(next.outcome).toBe('opened');
    expect((await cases()).map(c => c.report_id).sort()).toEqual([REPORT_ID, OTHER_REPORT_ID].sort());
  });
});
