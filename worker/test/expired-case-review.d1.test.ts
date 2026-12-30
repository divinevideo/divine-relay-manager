// ABOUTME: An expired restricted age-review case goes to a moderator instead of
// ABOUTME: being closed (2026-12-16); only an under-13 case still closes itself.
import { Miniflare } from 'miniflare';
import worker, { CASE_NOTICE_ANSWER_WITHIN_MS } from '../src/index';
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

// The real two-switch boundary is covered in appeal-queue.d1.test.ts.
vi.mock('../src/appeal-queue', () => ({ appealWritesEnabled: async () => true }));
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

it('closes the oldest deadlines first across states despite new arrivals', async () => {
  for (let i = 0; i < 11; i++) {
    await insert(i.toString(16), 'under_13');
  }
  await insert('bb', 'under_13', { state: 'restricted_pending_support_email' });
  await DB.prepare("UPDATE age_review_cases SET deadline_at = '2021-01-01' WHERE id = 'bb'").run();
  await checkAgeReviewDeadlines(env);
  expect((await row('9'))?.state).toBe('denied_closed');
  expect((await row('a'))?.state).toBe('restricted_pending_user_response');
  for (let i = 0; i < 10; i++) {
    await insert('cc' + i, 'under_13', { state: 'restricted_pending_support_email' });
  }
  await DB.prepare("UPDATE age_review_cases SET deadline_at = '2022-01-01' WHERE id LIKE 'cc%'").run();
  await checkAgeReviewDeadlines(env);
  expect((await row('a'))?.state).toBe('denied_closed');
  expect((await row('bb'))?.state).toBe('denied_closed');
});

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

  it.each([false, true])('alerts once when the under-13 close repeatedly fails (recent warning: %s)', async warned => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const slack = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    await insert('u13', 'under_13');
    await DB.prepare(`UPDATE age_review_cases SET deadline_at = datetime('now', '-1 minute'),
      last_alerted_at = CASE WHEN ? THEN datetime('now', '-5 minutes') END`).bind(warned ? 1 : 0).run();
    await DB.prepare(`CREATE TRIGGER fail_expiry BEFORE UPDATE OF state ON age_review_cases
      WHEN NEW.state = 'denied_closed' BEGIN SELECT RAISE(ABORT, 'failed close'); END`).run();
    try {
      for (let i = 0; i < 2; i++) await checkAgeReviewDeadlines({ ...env, SLACK_WEBHOOK_URL: 'https://hooks.test/x' });
      expect(slack).toHaveBeenCalledTimes(1);
      expect(String(slack.mock.calls[0][1]?.body)).toContain('past deadline awaiting moderator action');
      expect(await row('u13')).toMatchObject({ state: 'restricted_pending_user_response' });
      expect(banUser).not.toHaveBeenCalled();
    } finally {
      await DB.prepare('DROP TRIGGER fail_expiry').run();
    }
  });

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

// Exercise the agent through the Worker, including its credential boundary.
const agentHeaders = { Authorization: 'Bearer test-agent-key' };
const adminHeaders = { 'X-Admin-Key': 'test-admin-key' };
const source = 'https://support.example/tickets/123';
const prefix = '/api/internal/age-review/';
function request(path: string, method: string, body?: unknown, headers: HeadersInit = agentHeaders, db = DB) {
  return worker.fetch(new Request('https://worker.test' + path, {
    method, headers, body: JSON.stringify(body),
  }), partialEnv<Parameters<typeof worker.fetch>[1]>({
    DB: db, AGE_REVIEW_AGENT_KEYS: JSON.stringify({ intake: 'test-agent-key' }), ADMIN_API_KEY: 'test-admin-key',
  }), {} as ExecutionContext);
}
const mark = (db = DB) => request(prefix + 'mark_appealed', 'POST', { case_id: 'a', source_link: source }, agentHeaders, db);
const history = async () => (await DB.prepare('SELECT * FROM age_review_activity ORDER BY id').all()).results;

describe('age review agent', () => {
  it('opens one audited appeal, freezes remaining time and lets a moderator undo it', async () => {
    await insert('a', 'under_13');
    await DB.prepare("UPDATE age_review_cases SET deadline_at = datetime('now', '+4 days')").run();
    const first = await mark();
    expect(first.status).toBe(200);
    const opened = await row('a');
    expect(opened).toMatchObject({ clock_paused: 1, version: 3, last_alerted_at: null });
    expect(opened?.remaining_days_when_paused).toBeCloseTo(4, 3);
    expect(Date.parse(opened!.appeal_deadline_at!) - Date.parse(opened!.clock_paused_at!)).toBe(7 * 864e5);
    expect((await mark()).status).toBe(200);
    expect(await row('a')).toEqual(opened);
    expect(await history()).toMatchObject([{ kind: 'appealed', actor: 'intake', content: source, created_at: opened!.clock_paused_at }]);
    expect((await patch('a', { clock_paused: false })).status).toBe(409);
    expect((await patch('a', { undo_appeal: true, expected_version: 2 })).status).toBe(409);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 864e5);
    expect((await patch('a', { undo_appeal: true, expected_version: 3 })).status).toBe(200);
    const undone = await row('a');
    expect(undone).toMatchObject({ clock_paused: 0, appeal_deadline_at: null, version: 4 });
    expect((Date.parse(undone!.deadline_at!) - Date.now()) / 864e5).toBeCloseTo(4, 3);
    expect(await history()).toMatchObject([{ kind: 'appealed' }, { kind: 'undo', actor: 'f'.repeat(64) }]);
    expect(banUser).not.toHaveBeenCalled();
  });

  it.each([true, false])('settles a slow corrected deadline notice on undo (note confirmed: %s)', async confirmed => {
    await insert('a', 'under_13');
    await DB.prepare("UPDATE age_review_cases SET deadline_at = datetime('now', '+4 days')").run();
    expect((await mark()).status).toBe(200);
    const kept: Promise<unknown>[] = [];
    const notify = vi.fn(async () => {
      await vi.advanceTimersByTimeAsync(CASE_NOTICE_ANSWER_WITHIN_MS + 100);
      return Response.json({ success: true, dm_sent: true, suspension_message: confirmed });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const response = await worker.fetch(new Request('https://worker.test/api/age-review/cases/a', {
        method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ undo_appeal: true, expected_version: 3 }),
      }), partialEnv<Parameters<typeof worker.fetch>[1]>({
        DB, ADMIN_API_KEY: 'test-admin-key', SERVICE_API_TOKEN: 'test-token',
        MODERATION_ADMIN_URL: 'https://moderation.example.test', MODERATION_API: { fetch: notify } as unknown as Fetcher,
      }), { waitUntil: (task: Promise<unknown>) => kept.push(task) } as unknown as ExecutionContext);
      await Promise.all(kept);
      expect(notify).toHaveBeenCalledOnce();
      const resumed = (await row('a'))!;
      expect(resumed.pending_notice_deadline).toBe(confirmed ? null : resumed.deadline_at);
      expect(await response.json()).toMatchObject({
        enforcement: { noticeOutcome: confirmed ? 'sent' : 'unconfirmed' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a separate pause intact, and a human decision ends the appeal', async () => {
    await insert('a', 'age_16_plus_claimed', { paused: true });
    await DB.prepare('UPDATE age_review_cases SET remaining_days_when_paused = 6').run();
    expect((await mark()).status).toBe(200);
    expect((await patch('a', { undo_appeal: true, expected_version: 3 })).status).toBe(200);
    expect(await row('a')).toMatchObject({ clock_paused: 1, remaining_days_when_paused: 6 });
    // A retry of the same message must not reverse a human undo.
    expect((await mark()).status).toBe(409);
    expect(await row('a')).toMatchObject({ appeal_deadline_at: null, version: 4 });
    const next = await request(prefix + 'mark_appealed', 'POST', { case_id: 'a', source_link: source + '#reply-2' });
    expect(next.status).toBe(200);
    const decision = { state: 'cleared', resolution: 'not_minor', expected_version: 5 };
    expect((await patch('a', decision)).status).toBe(409);
    expect([200, 207]).toContain((await patch('a', { ...decision, expected_appeal_deadline_at: (await row('a'))!.appeal_deadline_at })).status);
    expect(await row('a')).toMatchObject({ state: 'cleared', appeal_deadline_at: null });
    expect((await mark()).status).toBe(409);
  });

  it('asks stale moderators to reload after intake marks an appeal', async () => {
    await insert('a', 'under_13');
    await mark();
    for (const change of [{ state: 'denied_closed' }, { state: 'cleared' }, { clock_paused: true }]) {
      const res = await patch('a', { ...change, expected_version: 2 });
      expect(await res.json()).toMatchObject({ code: 'version_conflict', current_version: 3 });
    }
  });

  it('does not accept a decision from a client that cannot acknowledge the appeal', async () => {
    await insert('a', 'under_13');
    await mark();
    expect((await patch('a', { state: 'denied_closed', expected_version: 3 })).status).toBe(409);
    expect(banPubkey).not.toHaveBeenCalled();
    expect(runBulkModeration).not.toHaveBeenCalled();
  });

  it('acknowledges only the recorded permalink for sequential and concurrent deliveries', async () => {
    await insert('a', 'under_13');
    const second = () => request(prefix + 'mark_appealed', 'POST', { case_id: 'a', source_link: source + '#other' });
    const results = await Promise.all([mark(), second()]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await history()).toHaveLength(1);
    expect((await mark()).status).toBe(results[0].status);
    expect((await second()).status).toBe(results[1].status);
  });

  it.each(['mark', 'undo', 'mark then undo'])('checks for %s during restriction before sending the notice', async action => {
    await insert('a', 'under_13', { state: 'open_reported' });
    if (action === 'undo') await mark();
    const notify = vi.fn(async () => true);
    const change = (body: object) => handleUpdateAgeReviewCase(new Request('https://api.test/case', {
      method: 'PATCH', body: JSON.stringify(body),
    }), 'a', env, {}, undefined, async () => notify);
    let interveningStatus;
    vi.mocked(runBulkModeration).mockImplementationOnce(async () => {
      if (action === 'mark then undo') await mark();
      interveningStatus = (action === 'mark' ? await mark() : await change({ undo_appeal: true, expected_version: 4 })).status;
      return { success: true, eventsProcessed: 0, mediaProcessed: 0, mediaSkipped: 0, failures: [], notes: [] };
    });
    await change({ state: 'restricted_pending_support_email' });
    expect(interveningStatus).toBe(200);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      note: expect.stringContaining(action === 'mark' ? 'received your appeal' : 'contact Divine support'),
    }));
  });

  it.each(['mark', 'undo'])('checks for %s while notification credentials resolve', async action => {
    await insert('a', 'under_13', { state: 'open_reported' });
    if (action === 'undo') await mark();
    vi.mocked(runBulkModeration).mockResolvedValueOnce({
      success: true, eventsProcessed: 0, mediaProcessed: 0, mediaSkipped: 0, failures: [], notes: [],
    });
    const notes: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async req => {
      const data = await (req as Request).json<{ suspension: { note: string } }>();
      notes.push(data.suspension.note);
      return Response.json({ dm_sent: true, suspension_message: true });
    });
    let during: number | undefined;
    const change = (body: object, token: string | { get: () => Promise<string> }) => worker.fetch(
      new Request('https://worker.test/api/age-review/cases/a', {
        method: 'PATCH', headers: adminHeaders, body: JSON.stringify(body),
      }), partialEnv<Parameters<typeof worker.fetch>[1]>({
        DB, ADMIN_API_KEY: 'test-admin-key', MODERATION_ADMIN_URL: 'https://notify.test', SERVICE_API_TOKEN: token,
      }), { waitUntil() {} } as unknown as ExecutionContext);
    await change({ state: 'restricted_pending_support_email' }, { get: async () => {
      during = (action === 'mark' ? await mark() : await change({ undo_appeal: true, expected_version: 4 }, 'test')).status;
      return 'test';
    } });
    expect(during).toBe(200);
    expect(notes).toEqual([expect.stringContaining(action === 'mark' ? 'received your appeal' : 'contact Divine support')]);
  });

  it.each(['mark', 'undo'])('uses the current deadline after %s during internal ticket setup', async action => {
    await insert('a', 'under_13', { state: 'open_reported' });
    if (action === 'undo') await mark();
    vi.mocked(runBulkModeration).mockResolvedValueOnce({
      success: true, eventsProcessed: 0, mediaProcessed: 0, mediaSkipped: 0, failures: [], notes: [],
    });
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ticket: { id: 42 } }));
    const token = { get: async () => {
      if (action === 'mark') await mark();
      else await patch('a', { undo_appeal: true, expected_version: 4 });
      return 'test';
    } };
    await handleUpdateAgeReviewCase(new Request('https://api.test/case', { method: 'PATCH',
      body: JSON.stringify({ state: 'restricted_pending_support_email' }),
    }), 'a', { ...env, ZENDESK_SUBDOMAIN: 'test', ZENDESK_EMAIL: 'agent@example.test', ZENDESK_API_TOKEN: token,
      ZENDESK_FIELD_AGE_REVIEW_DEADLINE: '123' }, {}, undefined);
    const current = (await row('a'))!;
    expect(!!current.appeal_deadline_at).toBe(action === 'mark');
    const due = (current.appeal_deadline_at ?? current.deadline_at)!.split('T')[0];
    const ticket = JSON.parse(String(send.mock.calls[0][1]?.body)).ticket;
    expect(ticket.comment.body).toContain((action === 'mark' ? 'Appeal deadline ' : 'Deadline ') + due);
    expect(ticket.custom_fields).toContainEqual({ id: 123, value: due });
  });

  it('puts the appeal deadline on a new internal restriction ticket', async () => {
    await insert('a', 'under_13', { state: 'open_reported' });
    await mark();
    await DB.prepare("UPDATE age_review_cases SET parent_contact_email = 'saved@example.test'").run();
    const due = (await row('a'))!.appeal_deadline_at!.split('T')[0];
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ticket: { id: 42 } }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const notify = vi.fn(async () => true);
    await handleUpdateAgeReviewCase(new Request('https://api.test/case', { method: 'PATCH',
      body: JSON.stringify({ state: 'restricted_pending_support_email', expected_version: 3 }),
    }), 'a', { ...env, ZENDESK_SUBDOMAIN: 'test', ZENDESK_EMAIL: 'agent@example.com', ZENDESK_API_TOKEN: 'test',
      ZENDESK_FIELD_AGE_REVIEW_DEADLINE: '123' }, {}, undefined, async () => notify);
    expect(notify).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      note: expect.stringContaining('received your appeal'),
    }));
    const ticket = JSON.parse(String(send.mock.calls[0][1]?.body)).ticket;
    expect(ticket.comment.body).toContain('Appeal deadline ' + due);
    expect(ticket.custom_fields).toContainEqual({ id: 123, value: due });
    const restricted = (await row('a'))!;
    expect(restricted).toMatchObject({ clock_paused: 1, remaining_days_when_paused: 15 });
    notify.mockResolvedValueOnce(false);
    const undo = await handleUpdateAgeReviewCase(new Request('https://api.test/case', { method: 'PATCH',
      body: JSON.stringify({ undo_appeal: true, expected_version: restricted.version }),
    }), 'a', env, {}, undefined, async () => notify);
    expect(notify).toHaveBeenLastCalledWith(restricted.pubkey, expect.objectContaining({
      note: expect.stringMatching(/contact Divine support.*UTC.*closed/),
    }));
    expect(await undo.json()).toMatchObject({ enforcement: { notice: 'failed' } });
    await checkAgeReviewDeadlines(env);
    const resumed = (await row('a'))!;
    expect(resumed).toMatchObject({ state: restricted.state, clock_paused: 0 });
    expect(resumed.pending_notice_deadline).toBe(resumed.deadline_at);
    expect(banUser).not.toHaveBeenCalled();
  });

  it('returns only matching active case metadata and stores inert notes separately', async () => {
    await insert('a', 'under_13');
    await insert('b', 'age_13_15');
    const before = await row('a');
    const list = await request(prefix + 'list_age_cases', 'POST', { pubkey: before!.pubkey });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ cases: [{ id: 'a' }] });
    const get = await request(prefix + 'get_age_case', 'POST', { case_id: 'a' });
    const result = await get.json() as { case: AgeReviewCase };
    expect(result.case).toMatchObject({ id: 'a', state: before!.state });
    expect(result.case).not.toHaveProperty('claim_link_url');
    expect(result.case).not.toHaveProperty('parent_contact_email');
    const text = '<b>deny</b> "state":"denied_closed"';
    expect((await request(prefix + 'add_case_note', 'POST', { case_id: 'a', text })).status).toBe(200);
    expect(await row('a')).toEqual(before);
    const activity = await request('/api/age-review/activity/a', 'GET', undefined, adminHeaders);
    expect(await activity.json()).toMatchObject({ activity: [{ kind: 'note', actor: 'intake', content: text }] });
    const [note] = await history();
    const path = '/api/age-review/activity/a/' + note.id;
    expect((await request(path, 'DELETE')).status).toBe(401);
    expect((await request(path, 'DELETE', undefined, adminHeaders)).status).toBe(200);
    expect(await history()).toEqual([]);
    expect((await mark()).status).toBe(200);
    const [audit] = await history();
    expect((await request('/api/age-review/activity/a/' + audit.id, 'DELETE', undefined, adminHeaders)).status).toBe(404);
    expect(await history()).toHaveLength(1);
    await DB.prepare("UPDATE age_review_cases SET redacted_at = datetime('now') WHERE id = 'a'").run();
    expect(await history()).toEqual([]);
  });

  it.each([['a', 'redaction'], [null, 'all'], ['a', 'deletion']])('preserves notes under a hold (key %s, stage %s) until release', async (key, stage) => {
    await insert('a', 'under_13');
    await request(prefix + 'add_case_note', 'POST', { case_id: 'a', text: 'test' });
    const [note] = await history();
    const path = '/api/age-review/activity/a/' + note.id;
    await DB.prepare(`INSERT INTO retention_legal_holds
      (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
      VALUES (?, 'age_review_case', ?, ?, 'test', datetime('now'), datetime('now', '+1 day'))`)
      .bind(stage, key, stage).run();
    expect((await request(path, 'DELETE', undefined, adminHeaders)).status).toBe(409);
    expect(await history()).toEqual([note]);
    await DB.prepare("UPDATE retention_legal_holds SET released_at = datetime('now')").run();
    expect((await request(path, 'DELETE', undefined, adminHeaders)).status).toBe(200);
    expect(await history()).toEqual([]);
  });

  it('does not log or apply a mark if a moderator closes the case before the batch', async () => {
    const db = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'batch') return async (statements: D1PreparedStatement[]) => {
          await DB.prepare("UPDATE age_review_cases SET state = 'cleared', version = version + 1").run();
          return target.batch(statements);
        };
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await insert('a', 'under_13');
    expect((await mark(db)).status).toBe(409);
    expect(await row('a')).toMatchObject({ state: 'cleared', clock_paused: 0, appeal_deadline_at: null });
    expect(await history()).toEqual([]);
  });

  it('isolates credentials, rejects unknown actions, extra fields and unsafe links', async () => {
    await insert('a', 'under_13');
    for (const path of ['cases/a', 'config', 'activity/a']) {
      expect((await request('/api/age-review/' + path, 'PATCH', { state: 'denied_closed' })).status).toBe(401);
    }
    for (const path of ['moderate', 'relay-rpc', 'internal/private-reports', 'bulk-moderate']) {
      expect((await request('/api/' + path, 'POST', {})).status).toBe(401);
    }
    expect((await request(prefix + 'list_age_cases', 'POST', {}, adminHeaders)).status).toBe(401);
    expect((await request(prefix + 'resolve_appeal', 'POST', {})).status).toBe(404);
    for (const args of [{ source_link: 'javascript:alert(1)' }, { source_link: source, state: 'cleared' }]) {
      expect((await request(prefix + 'mark_appealed', 'POST', { case_id: 'a', ...args })).status).toBe(400);
    }
    expect(await history()).toEqual([]);
  });
});

describe('appeal deadlines', () => {
  it.each(['under_13', 'age_13_15', 'age_16_plus_claimed'])('%s: even a stale running clock cannot expire an appealed case', async band => {
    await insert('a', band);
    expect((await mark()).status).toBe(200);
    // Exercise the cron guard independently of the rollback protection.
    await DB.prepare('DROP TRIGGER guard_open_age_appeal').run();
    try {
      await DB.prepare('UPDATE age_review_cases SET clock_paused = 0').run();
      const before = await row('a');
      await checkAgeReviewDeadlines(env);
      expect(await row('a')).toEqual(before);
    } finally {
      await ensureSchema(DB);
    }
    expect(banUser).not.toHaveBeenCalled();
    expect(banPubkey).not.toHaveBeenCalled();
    expect(runBulkModeration).not.toHaveBeenCalled();
    expect(clearVerifiedMinor).not.toHaveBeenCalled();
  });

  it('rejects legacy Begin Review and lets a current moderator preserve the appeal through undo', async () => {
    await insert('a', 'under_13', { state: 'open_reported' });
    await DB.prepare("UPDATE age_review_cases SET deadline_at = datetime('now', '+4 days')").run();
    await mark();
    await expect(DB.prepare(`UPDATE age_review_cases SET state = 'under_moderator_review',
      version = version + 1 WHERE id = 'a'`).run()).rejects.toThrow(/open appeal/);
    expect((await patch('a', { state: 'under_moderator_review', expected_version: 3 })).status).toBe(200);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 864e5);
    expect((await patch('a', { undo_appeal: true, expected_version: 4 })).status).toBe(200);
    const current = (await row('a'))!;
    expect(current).toMatchObject({ clock_paused: 0, appeal_deadline_at: null });
    expect((Date.parse(current.deadline_at!) - Date.now()) / 864e5).toBeCloseTo(4, 3);
  });

  it('rejects a legacy restriction that would resume an expired report window on undo', async () => {
    await insert('a', 'under_13', { state: 'open_reported' });
    await mark();
    await expect(DB.prepare(`UPDATE age_review_cases SET state = 'restricted_pending_user_response',
      version = version + 1 WHERE id = 'a'`).run()).rejects.toThrow(/open appeal/);
    await patch('a', { undo_appeal: true, expected_version: 3 });
    await checkAgeReviewDeadlines(env);
    expect(await row('a')).toMatchObject({ state: 'open_reported', appeal_deadline_at: null });
    expect(banUser).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves a legacy reply through Re-review, restrict again = %s', async restrict => {
    await insert('a', 'under_13');
    await DB.prepare("UPDATE age_review_cases SET deadline_at = datetime('now', '+4 days')").run();
    await mark();
    await DB.prepare(`UPDATE age_review_cases SET state = 'submitted_for_review', clock_paused = 1,
      clock_paused_at = datetime('now'), version = version + 1`).run();
    await patch('a', { state: 'under_moderator_review' });
    if (restrict) await patch('a', { state: 'restricted_pending_support_email' });
    await patch('a', { undo_appeal: true, expected_version: (await row('a'))!.version });
    expect(await row('a')).toMatchObject({ clock_paused: 1, appeal_deadline_at: null,
      state: restrict ? 'restricted_pending_support_email' : 'under_moderator_review' });
    expect((await row('a'))!.remaining_days_when_paused).toBeCloseTo(4, 3);
  });

  it('preserves a legacy parent contact pause on undo', async () => {
    await insert('a', 'age_16_plus_claimed');
    await DB.prepare("UPDATE age_review_cases SET deadline_at = datetime('now', '+4 days')").run();
    await mark();
    const saved = await DB.prepare(`UPDATE age_review_cases SET parent_contact_email = 'parent@example.com',
      state = 'restricted_pending_support_email', version = version + 1 WHERE id = 'a'`).run();
    expect(saved.meta.changes).toBe(1); // Older contact handlers check this before outreach.
    const notify = vi.fn(async () => true);
    await handleUpdateAgeReviewCase(new Request('https://api.test/case', { method: 'PATCH',
      body: JSON.stringify({ undo_appeal: true, expected_version: 4 }),
    }), 'a', env, {}, undefined, async () => notify);
    expect(await row('a')).toMatchObject({ clock_paused: 1, appeal_deadline_at: null });
    expect((await row('a'))!.remaining_days_when_paused).toBeCloseTo(4, 3);
    expect(notify).not.toHaveBeenCalled();
  });

  it('blocks legacy resume and close writes while the appeal stays open', async () => {
    await insert('a', 'under_13');
    await mark();
    for (const change of ['clock_paused = 0', "state = 'denied_closed'", "state = 'cleared'"]) {
      await expect(DB.prepare(`UPDATE age_review_cases SET ${change}, version = version + 1`).run()).rejects.toThrow(/open appeal/);
    }
    expect(await row('a')).toMatchObject({ version: 3, clock_paused: 1, state: 'restricted_pending_user_response' });
  });

  it('prioritizes an approaching appeal ahead of undated cases and counts beyond the cap', async () => {
    await insert('a', 'under_13');
    await mark();
    await DB.prepare("UPDATE age_review_cases SET appeal_deadline_at = datetime('now', '+1 day')").run();
    await DB.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 501)
      INSERT INTO age_review_cases (id, pubkey) SELECT 'id_' || n, 'pk_' || n FROM seq`).run();
    const list = async () => {
      const res = await handleGetAgeReviewCases(new Request('https://api.test/cases?state=active'), env, {});
      return await res.json() as { cases: AgeReviewCase[]; urgent: number; total: number };
    };
    expect((await list()).cases[0].id).toBe('a');
    await DB.prepare("UPDATE age_review_cases SET deadline_at = datetime('now', '-1 day') WHERE id LIKE 'id_%'").run();
    const capped = await list();
    expect(capped).toMatchObject({ urgent: 502, total: 502 });
    expect(capped.cases[0].id).toBe('a');
    // A fresh Buzz item should be visible before ordinary, nonurgent cases.
    await DB.prepare("UPDATE age_review_cases SET appeal_deadline_at = datetime('now', '+7 days') WHERE id = 'a'").run();
    await DB.prepare("UPDATE age_review_cases SET deadline_at = datetime('now', '+4 days') WHERE id LIKE 'id_%'").run();
    expect((await list()).cases[0].id).toBe('a');
  });

  it('uses the appeal deadline for the queue and throttled past-due alert even when already paused', async () => {
    const slack = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    await insert('a', 'under_13', { paused: true });
    await insert('b', 'age_13_15', { state: 'open_reported' });
    expect((await mark()).status).toBe(200);
    const list = async () => {
      const res = await handleGetAgeReviewCases(new Request('https://api.test/cases?state=active'), env, {});
      return (await res.json() as { cases: AgeReviewCase[] }).cases.map(c => c.id);
    };
    expect(await list()).toEqual(['b', 'a']);
    await DB.prepare("UPDATE age_review_cases SET appeal_deadline_at = '2019-01-01T00:00:00Z' WHERE id = 'a'").run();
    for (let i = 0; i < 2; i++) await checkAgeReviewDeadlines({ ...env, SLACK_WEBHOOK_URL: 'https://hooks.test/x' });
    expect(await list()).toEqual(['a', 'b']);
    expect(slack).toHaveBeenCalledTimes(1);
    const body = String(slack.mock.calls[0][1]?.body);
    expect(body).toContain('past deadline awaiting moderator action');
    expect(body).toContain('appeal');
    expect(body).toContain('2019-01-01');
    expect(body).not.toContain(source);
    expect(await row('a')).toMatchObject({ state: 'restricted_pending_user_response', clock_paused: 1, version: 3 });
    expect(banPubkey).not.toHaveBeenCalled();
    expect(banUser).not.toHaveBeenCalled();
    expect(runBulkModeration).not.toHaveBeenCalled();
  });

  it('retries a past-due alert after a tick stops before delivery', async () => {
    await insert('a', 'under_13');
    await mark();
    const slack = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    await DB.prepare(`UPDATE age_review_cases SET appeal_deadline_at = datetime('now', '-1 day'),
      alert_claimed_at = datetime('now', '-6 minutes')`).run();
    await checkAgeReviewDeadlines({ ...env, SLACK_WEBHOOK_URL: 'https://hooks.test/x' });
    expect(slack).toHaveBeenCalledTimes(1);
    expect((await row('a'))!.last_alerted_at).not.toBeNull();
  });

  it.each(['overlap', 'edit', 'retry'])('claims only one past-due alert during %s', async scenario => {
    await insert('a', 'under_13');
    await mark();
    await DB.prepare("UPDATE age_review_cases SET appeal_deadline_at = datetime('now', '-1 day')").run();
    const tick = () => checkAgeReviewDeadlines({ ...env, SLACK_WEBHOOK_URL: 'https://hooks.test/x' });
    const slack = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok')).mockImplementationOnce(async () => {
      if (scenario === 'overlap') await tick();
      if (scenario === 'edit') await DB.prepare('UPDATE age_review_cases SET version = version + 1').run();
      return new Response(null, { status: scenario === 'retry' ? 503 : 200 });
    });
    await tick();
    await tick();
    expect(slack).toHaveBeenCalledTimes(scenario === 'retry' ? 2 : 1);
  });

  it('skips enforcement and the under-13 expiry alert if a mark lands after selection', async () => {
    await insert('a', 'under_13');
    const slack = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    let marked: number | undefined;
    const db = new Proxy(DB, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== 'prepare') return typeof value === 'function' ? value.bind(target) : value;
        return (sql: string) => sql.includes("SET state = 'denied_closed'")
          ? { bind: (...args: unknown[]) => ({ run: async () => {
            marked = (await mark()).status;
            return target.prepare(sql).bind(...args).run();
          } }) }
          : target.prepare(sql);
      },
    });
    await checkAgeReviewDeadlines({ ...env, DB: db, SLACK_WEBHOOK_URL: 'https://hooks.test/x' });
    expect(marked).toBe(200);
    expect(await row('a')).toMatchObject({ state: 'restricted_pending_user_response', clock_paused: 1, version: 3 });
    expect(banPubkey).not.toHaveBeenCalled();
    expect(banUser).not.toHaveBeenCalled();
    expect(runBulkModeration).not.toHaveBeenCalled();
    expect(slack).not.toHaveBeenCalled();
  });
});
