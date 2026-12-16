// ABOUTME: An expired restricted age-review case goes to a moderator instead of
// ABOUTME: being closed (2026-12-16); only an under-13 case still closes itself.
import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgeReviewCase, ModerationStatusResponse } from '../../shared/age-review';
import { ensureSchema } from '../src/db';
import {
  checkAgeReviewDeadlines, handleGetAgeReviewCases, handleGetModerationStatus, handleUpdateAgeReviewCase,
  type AgeReviewEnv,
} from '../src/age-review';
import { createSubjectWithBinding, resolveByPubkey } from '../src/protected-minors';
import { runBulkModeration } from '../src/bulk-moderate';
import { banUser, clearVerifiedMinor } from '../src/keycast-client';
import { banPubkey } from '../src/nip86';
import { partialEnv } from '../src/test-helpers/partial-env';

vi.mock('../src/bulk-moderate', () => ({ runBulkModeration: vi.fn() }));
vi.mock('../src/keycast-client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/keycast-client')>(),
  suspendUser: vi.fn(async () => ({ success: true })),
  unsuspendUser: vi.fn(async () => ({ success: true })),
  banUser: vi.fn(async () => ({ success: true })),
  clearVerifiedMinor: vi.fn(async () => ({ success: true })),
}));
vi.mock('../src/nip86', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/nip86')>(),
  suspendPubkey: vi.fn(async () => ({ success: true })),
  unsuspendPubkey: vi.fn(async () => ({ success: true })),
  banPubkey: vi.fn(async () => ({ success: true })),
}));

const PAST = '2020-01-01T00:00:00.000Z';
let mf: Miniflare;
let DB: D1Database;
let env: AgeReviewEnv;
beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };', compatibilityDate: '2024-12-01', d1Databases: ['DB'] });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  env = partialEnv<AgeReviewEnv>({ DB });
  await ensureSchema(DB);
});
afterAll(async () => { await mf.dispose(); });
beforeEach(async () => {
  await DB.prepare('DELETE FROM age_review_cases').run();
  vi.mocked(runBulkModeration).mockReset();
  vi.mocked(banUser).mockClear();
  vi.mocked(banPubkey).mockClear();
  vi.mocked(clearVerifiedMinor).mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

async function insert(id: string, band: string, opts: { pubkey?: string; paused?: boolean; state?: string } = {}) {
  await DB.prepare(`INSERT INTO age_review_cases
    (id, pubkey, state, suspected_age_band, allowed_resolution, deadline_at, clock_paused, version, moderation_started_at, last_alerted_at)
    VALUES (?, ?, ?, ?, 'support_review_only', ?, ?, 2, datetime('now'), datetime('now'))`)
    .bind(id, opts.pubkey ?? id.padEnd(64, '0').slice(0, 64), opts.state ?? 'restricted_pending_user_response', band, PAST, opts.paused ? 1 : 0).run();
}
const row = (id: string) => DB.prepare('SELECT * FROM age_review_cases WHERE id = ?').bind(id).first<AgeReviewCase>();
const patch = (id: string, body: Record<string, unknown>) => handleUpdateAgeReviewCase(
  new Request('https://api.test/case', { method: 'PATCH', body: JSON.stringify(body) }), id, env, {}, 'f'.repeat(64));

describe('an expired restricted 13-15 or claimed 16+ case', () => {
  it.each(['age_13_15', 'age_16_plus_claimed'])('%s: goes to a moderator with no ban, no deletion and no protection change', async (band) => {
    const pubkey = (band === 'age_13_15' ? 'a1' : 'a2').repeat(32);
    await createSubjectWithBinding(DB, `onboarding-${band}`, pubkey);
    await insert('expired', band, { pubkey });

    await checkAgeReviewDeadlines(env);

    expect(await row('expired')).toMatchObject({
      state: 'needs_follow_up', deadline_at: PAST, clock_paused: 0, version: 3, last_alerted_at: null, closed_at: null,
    });
    expect(banUser).not.toHaveBeenCalled();
    expect(banPubkey).not.toHaveBeenCalled();
    expect(clearVerifiedMinor).not.toHaveBeenCalled();
    expect(runBulkModeration).not.toHaveBeenCalled();
    expect(await resolveByPubkey(DB, pubkey)).not.toBeNull();
    // The account stays restricted in the app while it waits.
    const status = await (await handleGetModerationStatus(pubkey, env, {})).json() as ModerationStatusResponse;
    expect(status.restriction.status).toBe('restricted_minor_review');
  });

  it('is not picked up again by a later tick', async () => {
    await insert('expired', 'age_13_15');
    await checkAgeReviewDeadlines(env);
    await checkAgeReviewDeadlines(env);
    expect((await row('expired'))?.version).toBe(3);
    expect(banUser).not.toHaveBeenCalled();
  });

  it('heads the moderator queue, marked as past its deadline, and raises the needs-action alert', async () => {
    const slack = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, deadline_at) VALUES ('later', ?, 'restricted_pending_user_response', ?)`)
      .bind('b'.repeat(64), new Date(Date.now() + 5 * 864e5).toISOString()).run();
    await insert('expired', 'age_13_15');

    await checkAgeReviewDeadlines({ ...env, SLACK_WEBHOOK_URL: 'https://hooks.test/x' });

    const list = await (await handleGetAgeReviewCases(new Request('https://api.test/cases?state=active'), env, {})).json() as { cases: AgeReviewCase[] };
    expect(list.cases.map(c => c.id)).toEqual(['expired', 'later']);
    const bodies = slack.mock.calls.map(([, init]) => String((init as RequestInit).body));
    expect(bodies.some(b => b.includes('past deadline awaiting moderator action') && b.includes('needs_follow_up'))).toBe(true);
    expect((await row('expired'))?.last_alerted_at).not.toBeNull();
  });

  it('can then be denied by a moderator, which bans the account', async () => {
    await insert('expired', 'age_13_15');
    await checkAgeReviewDeadlines(env);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await patch('expired', { state: 'denied_closed' });

    expect([200, 207]).toContain(res.status);
    expect((await row('expired'))?.state).toBe('denied_closed');
    expect(banUser).toHaveBeenCalled();
  });

  it('can then be cleared by a moderator as 16 or older, which bans nothing', async () => {
    await insert('expired', 'age_13_15');
    await checkAgeReviewDeadlines(env);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await patch('expired', { state: 'cleared', resolution: 'not_minor' });

    expect([200, 207]).toContain(res.status);
    expect(await row('expired')).toMatchObject({ state: 'cleared', clear_resolution: 'not_minor' });
    expect(banUser).not.toHaveBeenCalled();
  });
});

describe('an expired restricted under-13 case', () => {
  it('still closes and bans at its deadline, as Divine commits to for under-13 accounts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await insert('u13', 'under_13');

    await checkAgeReviewDeadlines(env);

    expect((await row('u13'))?.state).toBe('denied_closed');
    expect(banUser).toHaveBeenCalledWith((await row('u13'))?.pubkey, 'age_review_expired', expect.anything());
  });
});

describe('a case paused by a 16+ contact email', () => {
  it('is left untouched by the expiry cron', async () => {
    await insert('paused', 'age_16_plus_claimed', { paused: true, state: 'restricted_pending_support_email' });
    const before = await row('paused');
    await checkAgeReviewDeadlines(env);
    expect(await row('paused')).toEqual(before);
  });
});

// The move to a moderator is what keeps a 13-15 or 16+ account from being
// banned at expiry, so its failure and race paths must not fall through to
// the under-13 close.
describe('when sending an expired case to a moderator does not land', () => {
  const MOVE = "SET state = 'needs_follow_up'";
  // Runs onMove just before the cron's move statement, which then runs as written.
  function interceptMove(onMove: () => Promise<void>): D1Database {
    return new Proxy(DB, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== 'prepare') return typeof value === 'function' ? value.bind(target) : value;
        return (sql: string) => (sql.includes(MOVE)
          ? { bind: (...args: unknown[]) => ({ run: async () => { await onMove(); return target.prepare(sql).bind(...args).run(); } }) }
          : target.prepare(sql));
      },
    });
  }

  it("keeps a moderator's concurrent clear rather than reopening the case", async () => {
    await insert('expired', 'age_13_15');
    const db = interceptMove(async () => {
      await DB.prepare("UPDATE age_review_cases SET state = 'cleared', version = version + 1 WHERE id = 'expired'").run();
    });

    await checkAgeReviewDeadlines(partialEnv<AgeReviewEnv>({ DB: db }));

    expect(await row('expired')).toMatchObject({ state: 'cleared', version: 3 });
  });

  it('leaves the case restricted and unbanned when the move throws, and still closes an under-13 case that tick', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await insert('expired', 'age_13_15');
    await insert('u13', 'under_13');
    const db = interceptMove(async () => { throw new Error('D1 write failed'); });

    await checkAgeReviewDeadlines(partialEnv<AgeReviewEnv>({ DB: db }));

    expect(await row('expired')).toMatchObject({ state: 'restricted_pending_user_response', version: 2 });
    expect((await row('u13'))?.state).toBe('denied_closed');
    expect(vi.mocked(banUser).mock.calls.map(([pubkey]) => pubkey)).toEqual([(await row('u13'))?.pubkey]);
  });
});

describe('the under-13 expiry Slack alert', () => {
  const sentBodies = (slack: { mock: { calls: unknown[][] } }) =>
    slack.mock.calls.map(([, init]) => String((init as RequestInit).body))
      .filter(b => b.includes('under-13 age review case(s) expired'));

  it('lists only the under-13 cases, and does not claim they were closed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const slack = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    await insert('expired', 'age_13_15');
    await insert('u13', 'under_13');

    await checkAgeReviewDeadlines({ ...env, SLACK_WEBHOOK_URL: 'https://hooks.test/x' });

    const alerts = sentBodies(slack);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('under_13');
    expect(alerts[0]).not.toContain('age_13_15');
    expect(alerts[0]).not.toContain('expired and closed');
  });

  it('is not sent on a tick where only a 13-15 case expires', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const slack = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    await insert('expired', 'age_13_15');

    await checkAgeReviewDeadlines({ ...env, SLACK_WEBHOOK_URL: 'https://hooks.test/x' });

    expect(sentBodies(slack)).toHaveLength(0);
  });
});
