// ABOUTME: Parent-contact after Greenlight retirement (2026-12-15): a claimed
// ABOUTME: 16+ case still pauses its clock; a parent's email gets 410.
import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import type { AgeReviewCase, ModerationStatusResponse } from '../../shared/age-review';
import { ensureSchema } from '../src/db';
import { checkAgeReviewDeadlines, handleUpdateAgeReviewCase, type AgeReviewEnv } from '../src/age-review';
import { partialEnv } from '../src/test-helpers/partial-env';
import worker from '../src/index';

const HOST = 'https://api-relay-prod.divine.video';
const ctx = {} as ExecutionContext;
const secret = generateSecretKey();
const owner = getPublicKey(secret);

let mf: Miniflare;
let DB: D1Database;
beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };', compatibilityDate: '2024-12-01', d1Databases: ['DB'] });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => { await mf.dispose(); });
beforeEach(async () => { await DB.prepare('DELETE FROM age_review_cases').run(); });
afterEach(() => { vi.restoreAllMocks(); });

function env() {
  return { DB, ZENDESK_SUBDOMAIN: 'test', ZENDESK_EMAIL: 'agent@test.com', ZENDESK_API_TOKEN: 'token' };
}

function signed(url: string, method: string): string {
  return 'Nostr ' + btoa(JSON.stringify(finalizeEvent({
    kind: 27235, content: '', created_at: Math.floor(Date.now() / 1000), tags: [['u', url], ['method', method]],
  }, secret)));
}

async function restrictedCase(band: 'age_13_15' | 'age_16_plus_claimed', resolution: string, pubkey = owner): Promise<string> {
  const id = crypto.randomUUID();
  await DB.prepare(`INSERT INTO age_review_cases
    (id, pubkey, suspected_age_band, state, allowed_resolution, deadline_at, moderation_started_at, zendesk_ticket_id)
    VALUES (?, ?, ?, 'restricted_pending_user_response', ?, ?, datetime('now'), 42)`)
    .bind(id, pubkey, band, resolution, new Date(Date.now() + 5 * 864e5).toISOString()).run();
  return id;
}

function contact(caseId: string, email = 'me@example.com', overrides = {}) {
  const url = `${HOST}/v1/minor-review-cases/${caseId}/parent-contact`;
  return worker.fetch(new Request(url, {
    method: 'POST',
    headers: { Authorization: signed(url, 'POST'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  }), { ...env(), ...overrides } as never, ctx);
}

const row = (id: string) => DB.prepare('SELECT * FROM age_review_cases WHERE id = ?').bind(id).first<AgeReviewCase>();

describe('a 16+ claim through parent-contact on a claimed 16+ case', () => {
  it('pauses the clock, moves the case to restricted_pending_support_email, and updates the ticket', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');

    const res = await contact(id);

    expect(res.status).toBe(200);
    const after = await row(id);
    expect(after).toMatchObject({
      state: 'restricted_pending_support_email',
      clock_paused: 1,
      parent_contact_email: 'me@example.com',
    });
    expect(after?.remaining_days_when_paused).toBeGreaterThan(4);
    // The existing ticket (42) is updated with the contact address.
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('/tickets/42'))).toBe(true);
  });

  it.each([
    { ticket: 42, late: false }, { ticket: null, late: false },
    { ticket: 42, late: true }, { ticket: null, late: true },
  ])('omits the reply deadline during an appeal (ticket $ticket, late mark $late)', async ({ ticket, late }) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ticket: { id: 42 } }));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    await DB.prepare('UPDATE age_review_cases SET zendesk_ticket_id = ?').bind(ticket).run();
    const mark = () => DB.prepare(`UPDATE age_review_cases SET clock_paused = 1, version = version + 1,
      appeal_deadline_at = datetime('now', '+2 days') WHERE id = ?`).bind(id).run();
    if (!late) await mark();
    const token = { get: async () => {
      if (late) await mark();
      return 'token';
    } };
    expect((await contact(id, 'me@example.com', { ZENDESK_API_TOKEN: token })).status).toBe(200);
    const outreach = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init?.body ?? '{}')).ticket?.comment)
      .find(comment => comment?.public);
    expect(outreach.html_body).not.toContain('15 days');
    expect(outreach.html_body).toContain('A moderator will review the account');
    expect(outreach.html_body).not.toContain('appeal');
  });

  it('keeps the contact pause when a moderator undoes an earlier appeal', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    await DB.prepare(`UPDATE age_review_cases SET clock_paused = 1, appeal_pause_from = state,
      remaining_days_when_paused = 4, appeal_deadline_at = datetime('now', '+2 days')`).run();
    expect((await contact(id)).status).toBe(200);
    const undo = new Request('https://api.test/case', { method: 'PATCH',
      body: JSON.stringify({ undo_appeal: true, expected_version: (await row(id))!.version }) });
    expect((await handleUpdateAgeReviewCase(undo, id, partialEnv<AgeReviewEnv>({ DB }), {}, undefined)).status).toBe(200);
    expect(await row(id)).toMatchObject({ clock_paused: 1, appeal_deadline_at: null, remaining_days_when_paused: 4 });
  });

  it('is left alone by the deadline cron once paused, while an unpaused expired case goes to a moderator', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const claimed = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    expect((await contact(claimed)).status).toBe(200);
    const control = await restrictedCase('age_13_15', 'parent_video_or_email', 'c'.repeat(64));
    const past = new Date(Date.now() - 864e5).toISOString();
    await DB.prepare('UPDATE age_review_cases SET deadline_at = ?').bind(past).run();

    await checkAgeReviewDeadlines(partialEnv<AgeReviewEnv>({ DB }));

    expect((await row(control))?.state).toBe('needs_follow_up');
    expect((await row(claimed))?.state).toBe('restricted_pending_support_email');
  });

  // Restricting an account is the moderator's step: it suspends the account
  // on the relay and in Keycast and age-restricts its content. A contact on a
  // case still in review would mark it restricted with none of that done.
  it('is refused while the case is still in review, leaving the case and the ticket untouched', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    await DB.prepare("UPDATE age_review_cases SET state = 'under_moderator_review' WHERE id = ?").bind(id).run();
    const before = await row(id);

    const res = await contact(id);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      success: false,
      error: "Cannot submit parent contact from state 'under_moderator_review'",
    });
    expect(await row(id)).toEqual(before);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('a parent or guardian email through parent-contact', () => {
  it('answers 410 and leaves the case, its clock and the ticket untouched', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const id = await restrictedCase('age_13_15', 'parent_video_or_email');
    const before = await row(id);

    const res = await contact(id, 'parent@example.com');

    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ code: 'greenlight_retired' });
    expect(await row(id)).toEqual(before);
    expect(before?.clock_paused).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('answers 410 for a case that is not the signer’s, without revealing it', async () => {
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only', 'd'.repeat(64));
    const before = await row(id);
    expect((await contact(id)).status).toBe(410);
    expect(await row(id)).toEqual(before);
  });
});

describe('moderation status for restricted cases after retirement', () => {
  async function status(): Promise<ModerationStatusResponse> {
    const url = `${HOST}/v1/account/moderation-status`;
    const res = await worker.fetch(new Request(url, { headers: { Authorization: signed(url, 'GET') } }), env() as never, ctx);
    return await res.json() as ModerationStatusResponse;
  }

  it('offers a 13-15 case the support appeal, not the closed parent flows', async () => {
    await restrictedCase('age_13_15', 'parent_video_or_email');
    expect((await status()).minorReviewCase?.allowedResolution).toBe('support_review_only');
  });

  it('leaves a claimed 16+ case on the resolution it was given', async () => {
    await restrictedCase('age_16_plus_claimed', 'support_review_only');
    expect((await status()).minorReviewCase?.allowedResolution).toBe('support_review_only');
  });

  it('keeps an under-13 case on support email only', async () => {
    await restrictedCase('age_13_15', 'support_email_only');
    await DB.prepare("UPDATE age_review_cases SET suspected_age_band = 'under_13'").run();
    expect((await status()).minorReviewCase).toMatchObject({
      suspectedAgeBand: 'under_13',
      allowedResolution: 'support_email_only',
    });
  });
});

describe('a 16+ contact that lands while the deadline cron is mid-tick', () => {
  it('is not overwritten by the move to a moderator, which would leave the case paused and unalerted', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    await DB.prepare('UPDATE age_review_cases SET deadline_at = ? WHERE id = ?').bind(new Date(Date.now() - 864e5).toISOString(), id).run();
    // The contact lands after the cron read the case and before its move runs.
    // Its status is checked after the tick: an assertion thrown in here would
    // be swallowed by the cron's catch around the move.
    let contactStatus: number | undefined;
    const db = new Proxy(DB, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== 'prepare') return typeof value === 'function' ? value.bind(target) : value;
        return (sql: string) => (sql.includes("SET state = 'needs_follow_up'")
          ? { bind: (...args: unknown[]) => ({ run: async () => {
            contactStatus = (await contact(id)).status;
            return target.prepare(sql).bind(...args).run();
          } }) }
          : target.prepare(sql));
      },
    });

    await checkAgeReviewDeadlines(partialEnv<AgeReviewEnv>({ DB: db }));

    expect(contactStatus).toBe(200);
    expect(await row(id)).toMatchObject({ state: 'restricted_pending_support_email', clock_paused: 1 });
  });
});

describe('a 16+ contact whose case changes between the read and the write', () => {
  // Runs `between` just before each of the handler's first `times` contact
  // writes, as a concurrent writer committing after the handler read the case.
  // Records each write's bound version and whether it applied, and every use
  // of the database once a second contact write has been attempted: a new
  // statement, or a statement prepared earlier and executed only now.
  function racing(between: () => Promise<unknown>, { times = 1 } = {}) {
    let fired = 0;
    let attempts = 0;
    const writes: { version: unknown; changes: number | undefined }[] = [];
    const afterSecondWrite: string[] = [];
    const executions = new Set(['first', 'all', 'run', 'raw']);
    const tracked = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => new Proxy(statement, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== 'function') return value;
        if (prop === 'bind') return (...args: unknown[]) => tracked(target.bind(...args), sql);
        if (executions.has(String(prop))) {
          return (...args: unknown[]) => {
            if (attempts >= 2) afterSecondWrite.push(`${String(prop)}: ${sql}`);
            return value.apply(target, args);
          };
        }
        return value.bind(target);
      },
    });
    const db = new Proxy(DB, {
      get(target, prop) {
        if (attempts >= 2) afterSecondWrite.push(String(prop));
        const value = Reflect.get(target, prop);
        if (prop !== 'prepare') return typeof value === 'function' ? value.bind(target) : value;
        return (sql: string) => {
          if (attempts >= 2) afterSecondWrite.push(sql);
          if (sql.includes('SET parent_contact_email = ?')) {
            return { bind: (...args: unknown[]) => ({ run: async () => {
              attempts++;
              if (fired < times) { fired++; await between(); }
              const result = await target.prepare(sql).bind(...args).run();
              writes.push({ version: args[args.length - 1], changes: result.meta.changes });
              return result;
            } }) };
          }
          return tracked(target.prepare(sql), sql);
        };
      },
    });
    return { ...env(), DB: db, writes, afterSecondWrite };
  }

  // Runs `between` once, after the route's band check and before the
  // handler's own first read of the case.
  function racingFirstRead(between: () => Promise<unknown>) {
    let fired = false;
    const db = new Proxy(DB, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== 'prepare') return typeof value === 'function' ? value.bind(target) : value;
        return (sql: string) => (sql.startsWith('SELECT * FROM age_review_cases WHERE id = ? AND pubkey = ?')
          ? { bind: (...args: unknown[]) => ({ first: async () => {
            if (!fired) { fired = true; await between(); }
            return target.prepare(sql).bind(...args).first();
          } }) }
          : target.prepare(sql));
      },
    });
    return { ...env(), DB: db };
  }

  function contactWith(caseId: string, raceEnv: { DB: D1Database }) {
    const url = `${HOST}/v1/minor-review-cases/${caseId}/parent-contact`;
    return worker.fetch(new Request(url, {
      method: 'POST',
      headers: { Authorization: signed(url, 'POST'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'me@example.com' }),
    }), raceEnv as never, ctx);
  }

  const moderatorCloses = (id: string, state: 'cleared' | 'denied_closed') => () => DB.prepare(
    "UPDATE age_review_cases SET state = ?, updated_at = datetime('now'), version = version + 1 WHERE id = ?",
  ).bind(state, id).run();

  for (const paused of [false, true]) {
    for (const closed of ['cleared', 'denied_closed'] as const) {
      it(`leaves a case a moderator just ${closed === 'cleared' ? 'cleared' : 'denied'} closed and skips the ticket (clock ${paused ? 'already paused' : 'running'})`, async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
        const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
        if (paused) {
          await DB.prepare('UPDATE age_review_cases SET clock_paused = 1, remaining_days_when_paused = 3 WHERE id = ?').bind(id).run();
        }
        const before = await row(id);

        const res = await contactWith(id, racing(moderatorCloses(id, closed)));

        expect(res.status).toBe(409);
        // Not "; retry": the case can no longer take the contact at all.
        expect(await res.json()).toEqual({ success: false, error: 'Case changed during submission' });
        expect(await row(id)).toMatchObject({
          state: closed,
          parent_contact_email: null,
          clock_paused: before?.clock_paused,
          version: (before?.version ?? 0) + 1,
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    }
  }

  // The transition table lets a case in review move to waiting on a support
  // email, so only the restricted-state check refuses it. The retry must
  // apply that check to the state it re-read, not only the first read.
  it('refuses a case a moderator just moved back into review and skips the ticket', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    const backInReview = () => DB.prepare(
      "UPDATE age_review_cases SET state = 'under_moderator_review', updated_at = datetime('now'), version = version + 1 WHERE id = ?",
    ).bind(id).run();
    const before = await row(id);
    const race = racing(backInReview);

    const res = await contactWith(id, race);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: 'Case changed during submission' });
    expect(race.writes).toEqual([{ version: before?.version, changes: 0 }]);
    expect(await row(id)).toMatchObject({
      state: 'under_moderator_review',
      parent_contact_email: null,
      clock_paused: 0,
      version: (before?.version ?? 0) + 1,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('gives a case a moderator just moved to under-13 the route\'s 410', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    const rebanded = () => DB.prepare(
      "UPDATE age_review_cases SET suspected_age_band = 'under_13', version = version + 1 WHERE id = ?",
    ).bind(id).run();

    const res = await contactWith(id, racing(rebanded));

    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ code: 'greenlight_retired' });
    expect(await row(id)).toMatchObject({
      suspected_age_band: 'under_13',
      state: 'restricted_pending_user_response',
      parent_contact_email: null,
      clock_paused: 0,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // The route admits only a claimed 16+ case, on a read of its own. A
  // moderator moving the case to 13-15 after that check must not open the
  // retired parental-consent branch.
  const rebandedTo1315 = (id: string) => () => DB.prepare(
    "UPDATE age_review_cases SET suspected_age_band = 'age_13_15', version = version + 1 WHERE id = ?",
  ).bind(id).run();
  const untouchedBut1315 = {
    suspected_age_band: 'age_13_15',
    state: 'restricted_pending_user_response',
    parent_contact_email: null,
    clock_paused: 0,
  };

  it('refuses a case moved to 13-15 after the route checked its band', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');

    const res = await contactWith(id, racingFirstRead(rebandedTo1315(id)));

    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ code: 'greenlight_retired' });
    expect(await row(id)).toMatchObject(untouchedBut1315);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('gives a case moved to 13-15 between the read and the write the route\'s 410', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');

    const res = await contactWith(id, racing(rebandedTo1315(id)));

    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ code: 'greenlight_retired' });
    expect(await row(id)).toMatchObject(untouchedBut1315);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still lands when the concurrent write left the case open to the contact', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    // The concurrent write also links a different ticket, so the outreach
    // must follow the row the retry wrote, not the one first read.
    const bump = () => DB.prepare("UPDATE age_review_cases SET resolution_note = 'note', zendesk_ticket_id = 43, version = version + 1 WHERE id = ?").bind(id).run();
    const before = await row(id);
    const race = racing(bump);

    const res = await contactWith(id, race);

    expect(res.status).toBe(200);
    // The first write missed on the version it read; the retry used the fresh one.
    expect(race.writes).toEqual([
      { version: before?.version, changes: 0 },
      { version: (before?.version ?? 0) + 1, changes: 1 },
    ]);
    expect(await row(id)).toMatchObject({
      state: 'restricted_pending_support_email',
      parent_contact_email: 'me@example.com',
      clock_paused: 1,
      resolution_note: 'note',
      zendesk_ticket_id: 43,
    });
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('/tickets/43'))).toBe(true);
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('/tickets/42'))).toBe(false);
  });

  it('answers 409 after a second miss, without using the database again or touching the ticket', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    const bump = () => DB.prepare("UPDATE age_review_cases SET resolution_note = 'note', version = version + 1 WHERE id = ?").bind(id).run();
    const before = await row(id);
    const race = racing(bump, { times: 2 });

    const res = await contactWith(id, race);

    expect(res.status).toBe(409);
    // Still eligible, just changed twice: worth a retry.
    expect(await res.json()).toEqual({ success: false, error: 'Case changed during submission; retry' });
    expect(race.writes.map((w) => w.changes)).toEqual([0, 0]);
    expect(race.afterSecondWrite).toEqual([]);
    expect(await row(id)).toMatchObject({
      state: 'restricted_pending_user_response',
      parent_contact_email: null,
      clock_paused: 0,
      version: (before?.version ?? 0) + 2,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('gives a case deleted between the read and the write the route\'s 410', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    const deleted = () => DB.prepare('DELETE FROM age_review_cases WHERE id = ?').bind(id).run();

    const res = await contactWith(id, racing(deleted));

    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ code: 'greenlight_retired' });
    expect(await row(id)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('gives a case deleted after the route checked it the same 410 the route gives a missing case', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const id = await restrictedCase('age_16_plus_claimed', 'support_review_only');
    const deleted = () => DB.prepare('DELETE FROM age_review_cases WHERE id = ?').bind(id).run();

    const res = await contactWith(id, racingFirstRead(deleted));

    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ code: 'greenlight_retired' });
    expect(await row(id)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
