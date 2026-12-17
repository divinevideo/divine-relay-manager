import { Miniflare } from 'miniflare';
import { DEADLINE_DAYS, type AgeReviewCase, type ModerationStatusResponse } from '../../shared/age-review';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import { handleGetModerationStatus, handleUpdateAgeReviewCase, type AgeReviewEnv } from '../src/age-review';
import { partialEnv } from '../src/test-helpers/partial-env';
import { seedGreenlightApplication } from '../src/test-helpers/greenlight-case';

// Greenlight intake is retired (2026-12-15): the app can no longer start an
// application or submit consent. Applications opened before then stay in D1 and
// are decided by a moderator like any other age-review case.

let mf: Miniflare;
let DB: D1Database;
let env: AgeReviewEnv;
const owner = 'a'.repeat(64);
const other = 'b'.repeat(64);
beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };', compatibilityDate: '2024-12-01', d1Databases: ['DB'] });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  env = partialEnv<AgeReviewEnv>({ DB });
  await ensureSchema(DB);
});
afterAll(async () => { await mf.dispose(); });
beforeEach(async () => { await DB.prepare('DELETE FROM age_review_cases').run(); });
afterEach(() => { vi.restoreAllMocks(); });

async function status(pubkey = owner): Promise<ModerationStatusResponse> {
  return await (await handleGetModerationStatus(pubkey, env, {})).json() as ModerationStatusResponse;
}

function patch(id: string, body: Record<string, unknown>, moderator?: string) {
  return handleUpdateAgeReviewCase(new Request('https://api.test/case', {
    method: 'PATCH', body: JSON.stringify(body),
  }), id, env, {}, moderator);
}

describe('moderation status for a Greenlight application opened before retirement', () => {
  it('does not send an unreviewed application back into the consent flow', async () => {
    await seedGreenlightApplication(DB, owner);
    const body = await status();
    // Active and no case: the app shows nothing to submit. The case stays in
    // the moderator queue as an unreviewed open case.
    expect(body).toEqual({ restriction: { status: 'active' } });
    const row = await DB.prepare('SELECT state FROM age_review_cases WHERE pubkey = ?').bind(owner).first<AgeReviewCase>();
    expect(row?.state).toBe('open_reported');
  });

  it('treats a report that a family application attached to like any unreviewed report', async () => {
    await DB.prepare(`INSERT INTO age_review_cases
      (id, pubkey, state, suspected_age_band, allowed_resolution, created_via, report_id, greenlight_requested_at)
      VALUES ('reported', ?, 'open_reported', 'age_13_15', 'parent_video_or_email', 'report', 'report-1', datetime('now'))`)
      .bind(owner).run();
    expect(await status()).toEqual({ restriction: { status: 'active' } });
  });

  it('keeps showing an application whose consent was already submitted, with nothing left to submit', async () => {
    const id = await seedGreenlightApplication(DB, owner);
    await DB.prepare("UPDATE age_review_cases SET state = 'submitted_for_review' WHERE id = ?").bind(id).run();
    const body = await status();
    expect(body.restriction.status).toBe('active');
    expect(body.minorReviewCase?.id).toBe(id);
    expect(body.minorReviewCase?.state).toBe('submitted_for_review');
  });

  it('does not show another account’s application', async () => {
    await seedGreenlightApplication(DB, other);
    expect(await status()).toEqual({ restriction: { status: 'active' } });
  });

  it.each(['restricted_pending_user_response', 'restricted_pending_parental_consent'] as const)(
    'offers the support appeal for %s while keeping the stored case',
    async (state) => {
      const id = await seedGreenlightApplication(DB, owner);
      const deadline = new Date(Date.now() + 864e5).toISOString();
      await DB.prepare('UPDATE age_review_cases SET state = ?, deadline_at = ? WHERE id = ?')
        .bind(state, deadline, id).run();

      expect(await status()).toMatchObject({
        restriction: { status: 'restricted_minor_review' },
        minorReviewCase: {
          id,
          state,
          allowedResolution: 'support_review_only',
          responseDeadline: { clock: 'running', deadlineAt: deadline },
        },
      });
      expect(await DB.prepare('SELECT state, allowed_resolution, deadline_at FROM age_review_cases WHERE id = ?')
        .bind(id).first()).toEqual({ state, allowed_resolution: 'parent_video_or_email', deadline_at: deadline });
    },
  );
});

describe('moderating a Greenlight application opened before retirement', () => {
  it('records moderator intervention without attribution and starts the existing response clock on restriction', async () => {
    const id = await seedGreenlightApplication(DB, owner);
    await patch(id, { state: 'under_moderator_review' });
    const reviewed = await DB.prepare('SELECT * FROM age_review_cases WHERE id = ?').bind(id).first<AgeReviewCase>();
    expect(reviewed?.moderation_started_at).toBeTruthy();
    expect(reviewed?.moderator_pubkey).toBeNull();
    expect(reviewed?.deadline_at).toBeNull();
    const before = Date.now();
    await patch(id, { state: 'restricted_pending_user_response' });
    const restricted = await DB.prepare('SELECT * FROM age_review_cases WHERE id = ?').bind(id).first<AgeReviewCase>();
    expect(Date.parse(restricted!.deadline_at!)).toBeGreaterThanOrEqual(before + DEADLINE_DAYS * 864e5);
    expect(Date.parse(restricted!.deadline_at!)).toBeLessThanOrEqual(Date.now() + DEADLINE_DAYS * 864e5);
    expect(restricted?.moderation_started_at).toBe(reviewed?.moderation_started_at);
    const body = await status();
    expect(body.restriction.status).toBe('restricted_minor_review');
    expect(body.minorReviewCase?.responseDeadline.clock).toBe('running');
  });

  it('can pause the response clock in the same moderator action that first restricts a family case', async () => {
    const id = await seedGreenlightApplication(DB, owner);
    await patch(id, { state: 'under_moderator_review' });
    await patch(id, { state: 'restricted_pending_user_response', clock_paused: true });
    expect((await status()).minorReviewCase?.responseDeadline.clock).toBe('paused');
  });

  // #178 phase 2: the PATCH no longer writes moderator_pubkey from its body, and
  // does not write the verified moderator there either.
  it('leaves moderator_pubkey unset after a PATCH that names a moderator in the body', async () => {
    const id = await seedGreenlightApplication(DB, owner);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await patch(id, { resolution_note: 'family called', moderator_pubkey: other }, 'e'.repeat(64));
    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`claimed moderator ${other} differs`));
    const row = await DB.prepare('SELECT * FROM age_review_cases WHERE id = ?').bind(id).first<AgeReviewCase>();
    expect(row?.moderator_pubkey).toBeNull();
  });

  it('can be closed by a moderator as a 16+ account', async () => {
    const id = await seedGreenlightApplication(DB, owner);
    // No relay is bound here, so the clear's enforcement leg reports a failure
    // (207); the transition itself persists, which is what this pins.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await patch(id, { state: 'cleared', resolution: 'not_minor' });
    expect([200, 207]).toContain(res.status);
    const row = await DB.prepare('SELECT state, clear_resolution FROM age_review_cases WHERE id = ?')
      .bind(id).first<{ state: string; clear_resolution: string }>();
    expect(row).toEqual({ state: 'cleared', clear_resolution: 'not_minor' });
  });
});
