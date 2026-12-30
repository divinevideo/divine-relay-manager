// Real-D1 (Miniflare SQLite) validation for the age-review handler fixes:
//   optimistic concurrency: a compare-and-swap on a version column so two
//         racing writers can't clobber each other / double-fire enforcement.
//   enforcement failures are surfaced (success:false / HTTP 207), not
//         masked as success, while the state transition still persists.
import { Miniflare } from 'miniflare';
import type { ModerationStatusResponse } from '../../shared/age-review';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { disposeDueConsentVideos, trackConsentObject } from '../src/consent-video';
import { ensureSchema } from '../src/db';
import { handleUpdateAgeReviewCase, handleAgeReviewReplyWebhook, checkAgeReviewDeadlines, handleGetModerationStatus } from '../src/age-review';
import { createSubjectWithBinding, approvalRegistryStatements, resolveByPubkey, clearSubject, markProjectionComplete } from '../src/protected-minors';
import { submitSignedConsent, consentPayloadHash } from '../src/test-helpers/signed-consent';
import worker from '../src/index';
import { __clearModeratorLoginCache } from '../src/moderator-identity';
import { partialEnv } from '../src/test-helpers/partial-env';
import { emptyManagementState, managementFake, suspension } from '../src/test-helpers/management-fake';
import { generateSecretKey, nip19 } from 'nostr-tools';

let mf: Miniflare;
let DB: D1Database;
let env: Parameters<typeof handleUpdateAgeReviewCase>[2];
const cors: Record<string, string> = {};

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
  });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  // No KEYCAST_URL / RELAY_URL / MODERATION bindings: enforcement legs fail,
  // which is what we want for the surfacing test.
  env = partialEnv<typeof env>({ DB });
});
afterAll(async () => { await mf?.dispose(); });

async function reset() {
  await ensureSchema(DB);
  await DB.prepare('DELETE FROM age_review_parent_consent_submissions').run();
  await DB.prepare('DELETE FROM age_review_consent_objects').run();
  await DB.prepare('DELETE FROM age_review_cases').run();
  await DB.prepare(
    "INSERT OR REPLACE INTO age_review_config (key, value) VALUES ('auto_delete_on_deny', 'false')",
  ).run();
}

async function insertCase(id: string, state: string) {
  await DB.prepare(
    `INSERT INTO age_review_cases (id, pubkey, state, deadline_at, clock_paused, version)
     VALUES (?, ?, ?, ?, 0, 0)`,
  ).bind(id, `pk_${id}`, state, new Date(Date.now() + 9 * 864e5).toISOString()).run();
}

function patch(id: string, patchBody: Record<string, unknown>) {
  const req = new Request(`https://api.test/api/age-review/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patchBody),
  });
  return handleUpdateAgeReviewCase(req, id, env, cors, undefined);
}

async function rowOf(id: string) {
  const row = await DB.prepare('SELECT state, version FROM age_review_cases WHERE id = ?')
    .bind(id).first<{ state: string; version: number }>();
  if (!row) throw new Error(`row not found: ${id}`);
  return row;
}

describe('age-review handler on real D1', () => {
  beforeEach(reset);

  it.each([
    ['moderator restriction', 'restricted_pending_parental_consent', 'report', 'restricted_minor_review', null],
    ['voluntary application', 'open_reported', 'greenlight_application', 'active', null],
    ['reported voluntary application', 'open_reported', 'report', 'active', '2026-10-01T00:00:00Z'],
    ['moderated family application', 'open_reported', 'greenlight_application', 'restricted_minor_review', null],
    ['moderated attached report', 'open_reported', 'report', 'restricted_minor_review', '2026-10-01T00:00:00Z'],
  ])('stores one consent submission for a %s and advances only after the reviewer link exists', async (label, initialState, createdVia, restriction, requestedAt) => {
    const owner = 'a'.repeat(64);
    await DB.prepare(`INSERT INTO age_review_cases
      (id, pubkey, state, suspected_age_band, zendesk_ticket_id, deadline_at, clock_paused, version, created_via, greenlight_requested_at)
      VALUES ('consent-case', ?, ?, 'age_13_15', 42, ?, 0, 2, ?, ?)`)
      .bind(owner, initialState, new Date(Date.now() + 9 * 864e5).toISOString(), createdVia, requestedAt).run();
    const moderated = label.startsWith('moderated');
    if (moderated) {
      await patch('consent-case', { state: 'under_moderator_review' });
      await patch('consent-case', { state: 'restricted_pending_user_response' });
    }
    const calls: string[] = [];
    let commentBody = '';
    const objects = new Map<string, Uint8Array>();
    const bucket = {
      head: async (key: string) => (objects.has(key) ? { size: objects.get(key)!.length } : null),
      createMultipartUpload: async (key: string) => {
        const chunks: Uint8Array[] = [];
        return {
          uploadPart: async (n: number, v: Uint8Array) => { chunks.push(new Uint8Array(v)); return { partNumber: n, etag: `e${n}` }; },
          complete: async () => { objects.set(key, new Uint8Array(chunks.flatMap((c) => [...c]))); return {}; },
          abort: async () => {},
        };
      },
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/tickets/42')) {
        commentBody = (JSON.parse(String(init?.body)) as { ticket: { comment: { body: string } } }).ticket.comment.body;
        return new Response('{}', { status: 200 });
      }
      if (url.includes('/tickets/42/comments?')) return new Response(JSON.stringify({ comments: commentBody ? [{ body: commentBody }] : [] }), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    const form = new FormData();
    form.set('email', 'parent@example.com');
    form.set('video', new File(['clip'], 'clip.mp4', { type: 'video/mp4' }));
    const original = new Request('https://api.test/v1/minor-review-cases/consent-case/parent-consent', {
      method: 'POST', body: form,
    });
    const request = () => original.clone();
    try {
      const consentEnv = { ...env, ZENDESK_SUBDOMAIN: 'test', ZENDESK_EMAIL: 'agent@test.com', ZENDESK_API_TOKEN: 'token', CONSENT_VIDEO_BUCKET: bucket as unknown as R2Bucket };
      expect((await submitSignedConsent(request(), 'consent-case', owner, consentEnv, cors)).status).toBe(200);
      const status = await (await handleGetModerationStatus(owner, consentEnv, cors)).json() as ModerationStatusResponse;
      expect(status.restriction.status).toBe(restriction);
      const caseRow = await DB.prepare('SELECT state, version, clock_paused, parent_contact_email FROM age_review_cases WHERE id = ?')
        .bind('consent-case').first<{ state: string; version: number; clock_paused: number; parent_contact_email: string }>();
      expect(caseRow).toMatchObject({ state: 'submitted_for_review', version: moderated ? 5 : 3, clock_paused: 1, parent_contact_email: 'parent@example.com' });
      const submission = await DB.prepare('SELECT status, lease_until, receipt_id, object_key, size_bytes FROM age_review_parent_consent_submissions WHERE case_id = ?')
        .bind('consent-case').first<{ status: string; lease_until: number; receipt_id: string; object_key: string; size_bytes: number }>();
      expect(submission).toMatchObject({ status: 'commented', lease_until: 0, size_bytes: 4 });
      expect(submission!.receipt_id).toBeTruthy();
      expect(objects.get(submission!.object_key)).toEqual(new TextEncoder().encode('clip'));
      expect(commentBody).toContain(`/api/age-review/consent-video/${submission!.receipt_id}`);
      expect(calls).toHaveLength(3);
      expect((await submitSignedConsent(request(), 'consent-case', owner, consentEnv, cors)).status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns 404 for a different pubkey and never touches storage or Zendesk', async () => {
    const owner = 'a'.repeat(64);
    await DB.prepare(`INSERT INTO age_review_cases
      (id, pubkey, state, suspected_age_band, zendesk_ticket_id, deadline_at, clock_paused, version)
      VALUES ('consent-case-404', ?, 'restricted_pending_parental_consent', 'age_13_15', 42, ?, 0, 2)`)
      .bind(owner, new Date(Date.now() + 9 * 864e5).toISOString()).run();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('must not be called'));
    const form = new FormData();
    form.set('email', 'parent@example.com');
    form.set('video', new File(['clip'], 'clip.mp4', { type: 'video/mp4' }));
    const request = new Request('https://api.test/v1/minor-review-cases/consent-case-404/parent-consent', { method: 'POST', body: form });
    try {
      const res = await submitSignedConsent(request, 'consent-case-404', 'b'.repeat(64), { ...env }, cors);
      expect(res.status).toBe(404);
      expect(fetchSpy).not.toHaveBeenCalled();
      const row = await DB.prepare('SELECT 1 FROM age_review_parent_consent_submissions WHERE case_id = ?').bind('consent-case-404').first();
      expect(row).toBeNull();
    } finally { fetchSpy.mockRestore(); }
  });

  it('a stale expected_version is rejected with 409 and the state is unchanged', async () => {
    await insertCase('c7-stale', 'open_reported');
    const res = await patch('c7-stale', { state: 'under_moderator_review', expected_version: 999 });
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string };
    expect(body.code).toBe('version_conflict');
    const row = await rowOf('c7-stale');
    expect(row.state).toBe('open_reported'); // unchanged
    expect(row.version).toBe(0);
  });

  it('the parent-reply webhook bumps version, so a stale moderator write 409s', async () => {
    // restricted case linked to a Zendesk ticket; a moderator has it open at version 0.
    await DB.prepare(
      `INSERT INTO age_review_cases (id, pubkey, state, zendesk_ticket_id, deadline_at, clock_paused, version)
       VALUES (?, ?, 'restricted_pending_user_response', ?, ?, 0, 0)`,
    ).bind('wh-case', 'pk_wh', 99001, new Date(Date.now() + 9 * 864e5).toISOString()).run();

    // Parent replies -> webhook advances the case AND bumps version.
    const webhookReq = new Request('https://api.test/api/age-review/reply-webhook', {
      method: 'POST',
      body: JSON.stringify({ ticket_id: 99001 }),
    });
    const webhookRes = await handleAgeReviewReplyWebhook(webhookReq, env, cors);
    expect(webhookRes.status).toBe(200);
    const after = await rowOf('wh-case');
    expect(after.state).toBe('submitted_for_review');
    expect(after.version).toBe(1); // version bumped by the webhook

    // The moderator who loaded the case before the reply (version 0) must now 409,
    // not silently overwrite the parent-reply transition.
    const stale = await patch('wh-case', { state: 'under_moderator_review', expected_version: 0 });
    expect(stale.status).toBe(409);
    const body = await stale.json() as { code: string; current_version: number };
    expect(body.code).toBe('version_conflict');
    expect(body.current_version).toBe(1);
    expect((await rowOf('wh-case')).state).toBe('submitted_for_review'); // unchanged by the stale write
  });

  it('a matching version succeeds and increments version', async () => {
    await insertCase('c7-ok', 'open_reported');
    const res = await patch('c7-ok', { state: 'under_moderator_review', expected_version: 0 });
    expect(res.status).toBe(200);
    const row = await rowOf('c7-ok');
    expect(row.state).toBe('under_moderator_review');
    expect(row.version).toBe(1);
  });

  it('a non-number expected_version is a 400, not a 409 version_conflict', async () => {
    await insertCase('ev-type', 'open_reported');
    const res = await patch('ev-type', { state: 'under_moderator_review', expected_version: '0' });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/expected_version must be a number/);
    // bad input must not transition the case
    expect((await rowOf('ev-type')).state).toBe('open_reported');
  });

  it('re-using a now-stale version (CAS) is rejected', async () => {
    await insertCase('c7-cas', 'open_reported');
    const first = await patch('c7-cas', { state: 'under_moderator_review', expected_version: 0 });
    expect(first.status).toBe(200);
    // version is now 1; a second writer still holding version 0 must lose.
    const second = await patch('c7-cas', { state: 'needs_follow_up', expected_version: 0 });
    expect(second.status).toBe(409);
    expect((await rowOf('c7-cas')).state).toBe('under_moderator_review');
  });

  it('server-read CAS path (no client expected_version) applies and bumps version', async () => {
    // When the client omits expected_version, the handler still compares-and-swaps
    // on the version it read (WHERE version = <read>). The lost-update REJECTION
    // for that same WHERE clause is proven deterministically by the
    // "re-using a now-stale version" test above; a true read-read-write-write
    // interleave can't be reproduced here because Miniflare D1 serializes ops.
    await insertCase('c7-serverread', 'open_reported');
    const res = await patch('c7-serverread', { state: 'under_moderator_review' });
    expect(res.status).toBe(200);
    expect((await rowOf('c7-serverread')).version).toBe(1);
  });

  it('a failed enforcement leg is surfaced (success:false / 207) but the transition persists', async () => {
    await insertCase('c5', 'under_moderator_review');
    const res = await patch('c5', { state: 'restricted_pending_user_response' });
    // No relay/keycast configured -> both legs fail; the API must NOT claim success.
    expect(res.status).toBe(207);
    const body = await res.json() as {
      success: boolean; enforcementComplete: boolean;
      enforcement: { relay: string; bulk: string; keycast: string }; case: { state: string };
    };
    expect(body.success).toBe(false);
    expect(body.enforcementComplete).toBe(false);
    expect(body.enforcement.relay).toBe('failed'); // relay suspend attempted, no relay configured
    expect(body.enforcement.bulk).toBe('failed');
    // ...but the DB state transition still applied (best-effort, retryable).
    expect(body.case.state).toBe('restricted_pending_user_response');
    expect((await rowOf('c5')).state).toBe('restricted_pending_user_response');
  });

  // The Reports queue reads this row as a person handling the account's under-16 reports.
  it('records the restrict as a moderator decision on the account in moderation_decisions', async () => {
    await DB.prepare('DELETE FROM moderation_decisions').run();
    await insertCase('c6', 'open_reported');
    const res = await patch('c6', { state: 'restricted_pending_user_response' });
    const body = await res.json() as { enforcement: { decision: string } };
    expect(body.enforcement.decision).toBe('ok');
    const row = await DB.prepare(
      "SELECT target_type, target_id, action, moderator_pubkey FROM moderation_decisions WHERE target_id = 'pk_c6'",
    ).first<{ target_type: string; target_id: string; action: string; moderator_pubkey: string | null }>();
    expect(row).toEqual({ target_type: 'pubkey', target_id: 'pk_c6', action: 'age_review_restricted', moderator_pubkey: null });
  });
});

describe('concurrent parent-consent submissions on real D1', () => {
  beforeEach(reset);
  afterEach(() => vi.restoreAllMocks());

  const owner = 'c'.repeat(64);
  const boundary = 'round-boundary';
  const url = 'https://api.test/v1/minor-review-cases/round-case/parent-consent';

  async function seedSentBackRound() {
    await DB.prepare(`INSERT INTO age_review_cases
      (id, pubkey, state, suspected_age_band, zendesk_ticket_id, deadline_at, clock_paused, version)
      VALUES ('round-case', ?, 'restricted_pending_parental_consent', 'age_13_15', 42, ?, 0, 9)`)
      .bind(owner, new Date(Date.now() + 9 * 864e5).toISOString()).run();
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions
      (case_id, status, ticket_id, lease_until, created_at, receipt_id, object_key, case_version)
      VALUES ('round-case', 'commented', 42, 0, 1, 'old-receipt', 'old-key', 7)`).run();
  }

  function upload(clip: string) {
    const raw = `--${boundary}\r\nContent-Disposition: form-data; name="email"\r\n\r\nparent@example.com\r\n--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="clip.mp4"\r\nContent-Type: video/mp4\r\n\r\n${clip}\r\n--${boundary}--\r\n`;
    return new Request(url, { method: 'POST', headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body: raw });
  }

  // Each request gets its own bucket view over one shared object store, so a
  // test can tell whose clip is whose and hold one request at a chosen step.
  function bucketView(objects: Map<string, string>, keys: string[], beforeComplete: () => Promise<void> = async () => {}) {
    return {
      head: async (key: string) => (objects.has(key) ? { size: objects.get(key)!.length } : null),
      createMultipartUpload: async (key: string) => {
        keys.push(key);
        const chunks: Uint8Array[] = [];
        return {
          uploadPart: async (n: number, v: Uint8Array) => { chunks.push(new Uint8Array(v)); return { partNumber: n, etag: `e${n}` }; },
          complete: async () => {
            await beforeComplete();
            objects.set(key, new TextDecoder().decode(new Uint8Array(chunks.flatMap((c) => [...c]))));
            return {};
          },
          abort: async () => {},
        };
      },
      delete: async (key: string) => { objects.delete(key); },
    } as unknown as R2Bucket;
  }

  function zendesk(onComment: (count: number) => Promise<void> = async () => {}) {
    const comments: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = String(input);
      if (target.endsWith('/tickets/42')) {
        comments.push((JSON.parse(String(init?.body)) as { ticket: { comment: { body: string } } }).ticket.comment.body);
        await onComment(comments.length);
        return new Response('{}', { status: 200 });
      }
      if (target.includes('/tickets/42/comments?')) {
        return new Response(JSON.stringify({ comments: comments.map((body) => ({ body })) }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${target}`);
    });
    return comments;
  }

  const zendeskEnv = { ZENDESK_SUBDOMAIN: 'test', ZENDESK_EMAIL: 'agent@test.com', ZENDESK_API_TOKEN: 'token' };

  async function submissionRow() {
    return DB.prepare('SELECT status, receipt_id, object_key, case_version FROM age_review_parent_consent_submissions WHERE case_id = ?')
      .bind('round-case').first<{ status: string; receipt_id: string; object_key: string; case_version: number }>();
  }

  it('a slower request for the same new round cannot replace the round another request recorded', async () => {
    await seedSentBackRound();
    const objects = new Map([['old-key', 'old']]);
    const comments = zendesk();
    const aKeys: string[] = [];
    const bKeys: string[] = [];
    let bReady!: () => void;
    const bAtComplete = new Promise<void>((resolve) => { bReady = resolve; });
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => { releaseB = resolve; });
    const bucketB = bucketView(objects, bKeys, async () => { bReady(); await bGate; });
    const slower = submitSignedConsent(upload('clipB'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketB }, cors);
    await bAtComplete;

    const first = await submitSignedConsent(upload('clipA'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, aKeys) }, cors);
    expect(first.status).toBe(200);
    releaseB();
    expect((await slower).status).toBe(409);

    const row = await submissionRow();
    expect(row).toMatchObject({ status: 'commented', object_key: aKeys[0], case_version: 9 });
    expect([...objects.entries()]).toEqual([[aKeys[0], 'clipA']]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(row!.receipt_id);
    expect(await rowOf('round-case')).toMatchObject({ state: 'submitted_for_review', version: 10 });
  });

  it('a request that reads a round another request just reset waits for its lease', async () => {
    await seedSentBackRound();
    const objects = new Map([['old-key', 'old']]);
    const comments = zendesk();
    let aReset!: () => void;
    const aAfterReset = new Promise<void>((resolve) => { aReset = resolve; });
    let releaseA!: () => void;
    const aGate = new Promise<void>((resolve) => { releaseA = resolve; });
    // Hold the first request between its round reset and its row claim.
    const heldDb = {
      prepare: (sql: string) => {
        const statement = DB.prepare(sql);
        if (!sql.includes('INSERT OR IGNORE INTO age_review_parent_consent_submissions')) return statement;
        return {
          bind: (...args: unknown[]) => {
            const bound = statement.bind(...args);
            return { run: async () => { aReset(); await aGate; return bound.run(); } };
          },
        };
      },
    } as unknown as D1Database;
    const aKeys: string[] = [];
    const first = submitSignedConsent(upload('clipA'), 'round-case', owner, { ...env, DB: heldDb, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, aKeys) }, cors);
    await aAfterReset;

    const second = await submitSignedConsent(upload('clipB'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) }, cors);
    expect(second.status).toBe(409);
    releaseA();
    expect((await first).status).toBe(200);

    expect(await submissionRow()).toMatchObject({ status: 'commented', object_key: aKeys[0], case_version: 9 });
    expect([...objects.entries()]).toEqual([[aKeys[0], 'clipA']]);
    expect(comments).toHaveLength(1);
  });

  it.each(['stored', 'commented', 'submitted'].flatMap(stage => ['email', 'video', 'boundary'].map(change => [stage, change])))('refuses a different signed body on a %s retry (%s) without changing its email or clip', async (stage, change) => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const comments = zendesk();
    const bucket = bucketView(objects, []);
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucket };
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(200);
    if (stage !== 'submitted') {
      await DB.prepare("UPDATE age_review_cases SET state = 'restricted_pending_parental_consent', version = 2 WHERE id = 'round-case'").run();
      await DB.prepare('UPDATE age_review_parent_consent_submissions SET status = ?, lease_until = 0 WHERE case_id = ?').bind(stage, 'round-case').run();
    }
    const before = await submissionRow();
    const changed = upload(change === 'video' ? 'second' : 'first');
    let raw = await changed.text();
    if (change === 'email') raw = raw.replace('parent@example.com', 'different@example.com');
    if (change === 'boundary') {
      raw = raw.replaceAll(boundary, 'new-boundary');
      changed.headers.set('Content-Type', 'multipart/form-data; boundary=new-boundary');
    }
    const response = await submitSignedConsent(new Request(url, { method: 'POST', headers: changed.headers, body: raw }), 'round-case', owner, consentEnv, cors);
    expect(response.status).toBe(409);
    expect(await submissionRow()).toEqual(before);
    expect([...objects.values()]).toEqual(['first']);
    expect(await DB.prepare("SELECT parent_contact_email FROM age_review_cases WHERE id = 'round-case'").first()).toEqual({ parent_contact_email: 'parent@example.com' });
    expect(comments).toHaveLength(1);
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(200);
    expect(comments).toHaveLength(1);
  });

  it.each(['email', 'video', 'boundary'])('replaces an unlinked stored upload when the %s changes', async (change) => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Zendesk unavailable'));
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(503);
    const before = await submissionRow();
    expect(before?.status).toBe('stored');
    vi.restoreAllMocks();
    const comments = zendesk();
    const changed = upload(change === 'video' ? 'second' : 'first');
    let raw = await changed.text();
    if (change === 'email') raw = raw.replace('parent@example.com', 'corrected@example.com');
    if (change === 'boundary') {
      raw = raw.replaceAll(boundary, 'new-boundary');
      changed.headers.set('Content-Type', 'multipart/form-data; boundary=new-boundary');
    }
    const retry = new Request(url, { method: 'POST', headers: changed.headers, body: raw });
    expect((await submitSignedConsent(retry.clone(), 'round-case', owner, consentEnv, cors)).status).toBe(200);
    const after = await submissionRow();
    expect(after?.status).toBe('commented');
    expect(after?.receipt_id).not.toBe(before?.receipt_id);
    expect(after?.object_key).not.toBe(before?.object_key);
    expect([...objects.values()]).toEqual([change === 'video' ? 'second' : 'first']);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(after!.receipt_id);
    expect(await DB.prepare("SELECT parent_contact_email FROM age_review_cases WHERE id = 'round-case'").first())
      .toEqual({ parent_contact_email: change === 'email' ? 'corrected@example.com' : 'parent@example.com' });
    expect((await submitSignedConsent(retry.clone(), 'round-case', owner, consentEnv, cors)).status).toBe(200);
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(409);
    expect(comments).toHaveLength(1);
  });

  it('allows only one of two concurrent replacements of an unlinked stored upload', async () => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Zendesk unavailable'));
    expect((await submitSignedConsent(upload('first'), 'round-case', owner,
      { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) }, cors)).status).toBe(503);
    vi.restoreAllMocks();
    const comments = zendesk();
    let ready!: () => void;
    let release!: () => void;
    const readyPromise = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slower = submitSignedConsent(upload('slower'), 'round-case', owner,
      { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, [], async () => { ready(); await gate; }) }, cors);
    await readyPromise;
    expect((await submitSignedConsent(upload('winner'), 'round-case', owner,
      { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) }, cors)).status).toBe(200);
    release();
    expect((await slower).status).toBe(409);
    expect([...objects.values()]).toEqual(['winner']);
    expect(comments).toHaveLength(1);
    expect(await submissionRow()).toMatchObject({ status: 'commented' });
  });

  it.each(['lookup failure', 'lookup error status', 'malformed lookup', 'unbounded lookup', 'older linked comment', 'unknown ticket creation'])('preserves a stored upload on replacement with %s', async (scenario) => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Zendesk unavailable'));
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(503);
    const before = await submissionRow();
    vi.restoreAllMocks();
    if (scenario === 'unknown ticket creation') {
      await DB.prepare("UPDATE age_review_cases SET zendesk_ticket_id = NULL WHERE id = 'round-case'").run();
      await DB.prepare("UPDATE age_review_parent_consent_submissions SET ticket_attempt_at = ? WHERE case_id = 'round-case'")
        .bind(Math.floor(Date.now() / 1000)).run();
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (scenario === 'lookup error status') return new Response('', { status: 500 });
      if (scenario === 'malformed lookup') return new Response(JSON.stringify({}));
      if (scenario === 'unbounded lookup') return new Response(JSON.stringify({ comments: [], next_page: 'more' }));
      if (scenario !== 'older linked comment') throw new Error('Zendesk unavailable');
      if (String(input).includes('&page=2')) return new Response(JSON.stringify({ comments: [{ body: before!.receipt_id }], next_page: null }));
      return new Response(JSON.stringify({ comments: [], next_page: 'page-two' }));
    });
    const res = await submitSignedConsent(upload('second'), 'round-case', owner, consentEnv, cors);
    expect(res.status).toBe(scenario === 'older linked comment' || scenario === 'unknown ticket creation' ? 409 : 503);
    expect(await submissionRow()).toEqual(before);
    expect([...objects.values()]).toEqual(['first']);
    expect(await DB.prepare("SELECT lease_until FROM age_review_parent_consent_submissions WHERE case_id = 'round-case'").first())
      .toEqual({ lease_until: 0 });
    if (scenario === 'unknown ticket creation') expect(fetchSpy).not.toHaveBeenCalled();
    if (scenario === 'older linked comment') expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it.each(['lease owner', 'email submission', 'ticket identity', 'ticket attempt', 'case version', 'case state'])('does not adopt a replacement after the %s changes during its lookup', async (scenario) => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Zendesk unavailable'));
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(503);
    const before = await submissionRow();
    vi.restoreAllMocks();
    const nextLease = Math.floor(Date.now() / 1000) + 1200;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      if (scenario === 'lease owner') {
        await DB.prepare("UPDATE age_review_parent_consent_submissions SET lease_until = ? WHERE case_id = 'round-case'").bind(nextLease).run();
      } else if (scenario === 'ticket identity') {
        await DB.prepare("UPDATE age_review_parent_consent_submissions SET ticket_id = 99 WHERE case_id = 'round-case'").run();
      } else if (scenario === 'ticket attempt') {
        await DB.prepare("UPDATE age_review_parent_consent_submissions SET ticket_attempt_at = 1 WHERE case_id = 'round-case'").run();
      } else if (scenario === 'case version') {
        await DB.prepare("UPDATE age_review_cases SET version = version + 1 WHERE id = 'round-case'").run();
      } else if (scenario === 'case state') {
        await DB.prepare("UPDATE age_review_cases SET state = 'submitted_for_review' WHERE id = 'round-case'").run();
      } else {
        await DB.prepare("UPDATE age_review_cases SET state = 'submitted_for_review', version = version + 1 WHERE id = 'round-case'").run();
      }
      return new Response(JSON.stringify({ comments: [] }));
    });
    expect((await submitSignedConsent(upload('second'), 'round-case', owner, consentEnv, cors)).status).toBe(409);
    expect(await submissionRow()).toEqual(before);
    expect([...objects.values()]).toEqual(['first']);
    expect(await DB.prepare("SELECT lease_until FROM age_review_parent_consent_submissions WHERE case_id = 'round-case'").first())
      .toEqual({ lease_until: scenario === 'lease owner' ? nextLease : 0 });
  });

  it('keeps a failed replacement cleanup tracked and renews the abandoned-upload clock', async () => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const bucket = bucketView(objects, []);
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucket };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Zendesk unavailable'));
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(503);
    const before = await submissionRow();
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET created_at = 1 WHERE case_id = 'round-case'").run();
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') throw new Error('Zendesk unavailable');
      return new Response(JSON.stringify({ comments: [] }));
    });
    const remove = bucket.delete.bind(bucket);
    bucket.delete = vi.fn().mockRejectedValue(new Error('storage unavailable'));
    expect((await submitSignedConsent(upload('second'), 'round-case', owner, consentEnv, cors)).status).toBe(503);
    const after = await submissionRow();
    expect(after?.object_key).not.toBe(before?.object_key);
    expect(await DB.prepare('SELECT object_key FROM age_review_consent_objects WHERE object_key = ?').bind(before!.object_key).first())
      .toEqual({ object_key: before!.object_key });
    bucket.delete = remove;
    await disposeDueConsentVideos(DB, bucket);
    expect(objects.get(after!.object_key)).toBe('second');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 864e5);
    await disposeDueConsentVideos(DB, bucket);
    expect(objects.has(before!.object_key)).toBe(false);
  });

  it('rejects an exact replay of the previous round after send-back', async () => {
    await seedSentBackRound();
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET payload_hash = ? WHERE case_id = 'round-case'")
      .bind(await consentPayloadHash(upload('old'))).run();
    const objects = new Map([['old-key', 'old']]);
    const comments = zendesk();
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) };
    const replay = await submitSignedConsent(upload('old'), 'round-case', owner, consentEnv, cors);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: 'A new consent upload is required after send-back' });
    expect(await rowOf('round-case')).toMatchObject({ state: 'restricted_pending_parental_consent', version: 9 });
    expect([...objects.entries()]).toEqual([['old-key', 'old']]);
    expect(comments).toHaveLength(0);
    expect((await submitSignedConsent(upload('new'), 'round-case', owner, consentEnv, cors)).status).toBe(200);
    expect([...objects.values()]).toEqual(['new']);
    expect(comments).toHaveLength(1);
  });

  it('finishes linking an exact stored retry after an email reply submits the case', async () => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const keys: string[] = [];
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, keys) };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Zendesk unavailable'));
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(503);
    expect(await submissionRow()).toMatchObject({ status: 'stored' });
    await DB.prepare("UPDATE age_review_cases SET state = 'submitted_for_review', version = 3, clock_paused = 1, parent_contact_email = 'email-parent@example.com' WHERE id = 'round-case'").run();
    vi.restoreAllMocks();
    const comments = zendesk();
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(200);
    expect(await submissionRow()).toMatchObject({ status: 'commented' });
    expect(comments).toHaveLength(1);
    expect(keys).toHaveLength(1);
    expect(await DB.prepare("SELECT state, version, parent_contact_email FROM age_review_cases WHERE id = 'round-case'").first())
      .toEqual({ state: 'submitted_for_review', version: 3, parent_contact_email: 'email-parent@example.com' });
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(200);
    expect(comments).toHaveLength(1);
    expect((await submitSignedConsent(upload('different'), 'round-case', owner, consentEnv, cors)).status).toBe(409);
  });

  it('opens a sent-back round with a new body while the previous round\'s link is on the ticket', async () => {
    await seedSentBackRound();
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET payload_hash = ? WHERE case_id = 'round-case'")
      .bind(await consentPayloadHash(upload('old'))).run();
    const objects = new Map([['old-key', 'old']]);
    const comments = zendesk();
    // After a real send-back the earlier round's reviewer link is on the ticket.
    comments.push('Parent consent video submitted for review. Review the private consent video: https://api.test/api/age-review/consent-video/old-receipt');
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) };
    expect((await submitSignedConsent(upload('new'), 'round-case', owner, consentEnv, cors)).status).toBe(200);
    expect([...objects.values()]).toEqual(['new']);
    expect(comments).toHaveLength(2);
    expect(await rowOf('round-case')).toMatchObject({ state: 'submitted_for_review' });
  });

  it('does not open a sent-back round once another request has submitted the case', async () => {
    await seedSentBackRound();
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET payload_hash = ? WHERE case_id = 'round-case'")
      .bind(await consentPayloadHash(upload('old'))).run();
    const objects = new Map([['old-key', 'old']]);
    const comments = zendesk();
    let newAtComplete!: () => void;
    const newReady = new Promise<void>((resolve) => { newAtComplete = resolve; });
    let releaseNew!: () => void;
    const newGate = new Promise<void>((resolve) => { releaseNew = resolve; });
    const opening = submitSignedConsent(upload('new'), 'round-case', owner,
      { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, [], async () => { newAtComplete(); await newGate; }) }, cors);
    await newReady;
    // An exact retry of the earlier round finishes its case advance meanwhile.
    await DB.prepare("UPDATE age_review_cases SET state = 'submitted_for_review', version = version + 1, parent_contact_email = 'earlier@example.com' WHERE id = 'round-case'").run();
    releaseNew();
    expect((await opening).status).toBe(409);

    expect(await submissionRow()).toMatchObject({ status: 'commented', receipt_id: 'old-receipt', object_key: 'old-key', case_version: 7 });
    expect([...objects.entries()]).toEqual([['old-key', 'old']]);
    expect(comments).toHaveLength(0);
  });

  it('opens a sent-back round when the old clip cannot be deleted, leaving it to retention', async () => {
    await seedSentBackRound();
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET payload_hash = ? WHERE case_id = 'round-case'")
      .bind(await consentPayloadHash(upload('old'))).run();
    const objects = new Map([['old-key', 'old']]);
    const comments = zendesk();
    const keys: string[] = [];
    const failingOldDelete = Object.assign(bucketView(objects, keys), {
      delete: async (key: string) => {
        if (key === 'old-key') throw new Error('r2 down');
        objects.delete(key);
      },
    });
    const res = await submitSignedConsent(upload('new'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: failingOldDelete }, cors);
    expect(res.status).toBe(200);
    expect(await submissionRow()).toMatchObject({ status: 'commented', object_key: keys[0], case_version: 9 });
    expect(comments).toHaveLength(1);
    expect(objects.get('old-key')).toBe('old');

    // The old key is inventoried and no row names it, so the sweep deletes it.
    await DB.prepare("UPDATE age_review_consent_objects SET created_at = 1 WHERE object_key = 'old-key'").run();
    await disposeDueConsentVideos(DB, bucketView(objects, []));
    expect([...objects.entries()]).toEqual([[keys[0], 'new']]);
    expect(await DB.prepare("SELECT 1 FROM age_review_consent_objects WHERE object_key = 'old-key'").first()).toBeNull();
  });

  it('lets a new body take over an upload that stopped before it was stored', async () => {
    await seedOpenCase();
    // A request inserted its row and then died before marking the clip stored,
    // so no reviewer link can exist for it.
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions (case_id, status, lease_until, created_at, receipt_id, object_key, payload_hash)
      VALUES ('round-case', 'processing', 1, 1, 'stalled-receipt', 'stalled-key', ?)`).bind(await consentPayloadHash(upload('first'))).run();
    await trackConsentObject(DB, 'round-case', 'stalled-key');
    const objects = new Map([['stalled-key', 'first']]);
    const comments = zendesk();
    const keys: string[] = [];
    const res = await submitSignedConsent(upload('second'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, keys) }, cors);
    expect(res.status).toBe(200);
    expect(await submissionRow()).toMatchObject({ status: 'commented', object_key: keys[0] });
    expect([...objects.entries()]).toEqual([[keys[0], 'second']]);
    expect(await DB.prepare("SELECT 1 FROM age_review_consent_objects WHERE object_key = 'stalled-key'").first()).toBeNull();
    expect(comments).toHaveLength(1);
    expect(await rowOf('round-case')).toMatchObject({ state: 'submitted_for_review' });
  });

  it('does not take over a processing upload that became stored before the lease claim', async () => {
    await seedOpenCase();
    const now = Math.floor(Date.now() / 1000);
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions
      (case_id, status, lease_until, created_at, receipt_id, object_key, payload_hash)
      VALUES ('round-case', 'processing', ?, ?, 'stalled-receipt', 'stalled-key', ?)`)
      .bind(now - 1, now - 601, await consentPayloadHash(upload('first'))).run();
    await trackConsentObject(DB, 'round-case', 'stalled-key');
    const objects = new Map([['stalled-key', 'first']]);
    const comments = zendesk();
    const bucket = bucketView(objects, [], async () => {
      // The expired holder finishes storing and posts its link after this
      // request read 'processing', but before this request claims the lease.
      await DB.prepare("UPDATE age_review_parent_consent_submissions SET status = 'stored' WHERE case_id = 'round-case'").run();
      comments.push('Review: https://api.test/api/age-review/consent-video/stalled-receipt');
    });
    const res = await submitSignedConsent(upload('second'), 'round-case', owner,
      { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucket }, cors);
    expect(res.status).toBe(409);
    expect(await submissionRow()).toMatchObject({ status: 'stored', receipt_id: 'stalled-receipt', object_key: 'stalled-key' });
    expect([...objects.entries()]).toEqual([['stalled-key', 'first']]);
    expect(comments).toHaveLength(1);
    expect(await rowOf('round-case')).toMatchObject({ state: 'restricted_pending_parental_consent', version: 2 });
  });

  it('retention retries a failed delete of a losing upload without deleting the accepted clip', async () => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const comments = zendesk();
    let ready!: () => void;
    const atComplete = new Promise<void>((resolve) => { ready = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const losingKeys: string[] = [];
    const losingBucket = bucketView(objects, losingKeys, async () => { ready(); await gate; });
    losingBucket.delete = vi.fn().mockRejectedValue(new Error('temporary storage failure'));
    const losing = submitSignedConsent(upload('loser'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: losingBucket }, cors);
    await atComplete;
    const winnerBucket = bucketView(objects, []);
    expect((await submitSignedConsent(upload('winner'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: winnerBucket }, cors)).status).toBe(200);
    release();
    expect((await losing).status).toBe(409);
    expect(objects.size).toBe(2);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 864e5);
    await disposeDueConsentVideos(DB, winnerBucket);
    expect([...objects.values()]).toEqual(['winner']);
    expect(comments).toHaveLength(1);
  });

  it.each(['stored', 'commented', 'submitted'])('refuses a legacy %s retry with no saved fingerprint', async (stage) => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    zendesk();
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) };
    expect((await submitSignedConsent(upload('original'), 'round-case', owner, consentEnv, cors)).status).toBe(200);
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET payload_hash = NULL WHERE case_id = 'round-case'").run();
    if (stage !== 'submitted') {
      await DB.prepare("UPDATE age_review_cases SET state = 'restricted_pending_parental_consent', version = 2 WHERE id = 'round-case'").run();
      await DB.prepare("UPDATE age_review_parent_consent_submissions SET status = ?, lease_until = 0 WHERE case_id = 'round-case'").bind(stage).run();
    }
    expect((await submitSignedConsent(upload('original'), 'round-case', owner, consentEnv, cors)).status).toBe(409);
    expect([...objects.values()]).toEqual(['original']);
  });

  // Change one identity column on the commented row just before the case
  // advances; the advance must submit the case only against a row that
  // still holds this request's clip and fingerprint.
  it.each([
    ['object_key', 'other-key'],
    ['payload_hash', 'f'.repeat(64)],
    ['status', 'stored'],
  ])('does not submit the case when the row\'s %s changes before the advance', async (column, value) => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    zendesk();
    let swapped = false;
    const racingDb = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (swapped || !sql.includes("state = 'submitted_for_review'") || !sql.includes('EXISTS')) return stmt;
            return { bind: (...args: unknown[]) => ({ run: async () => {
              swapped = true;
              await target.prepare(`UPDATE age_review_parent_consent_submissions SET ${column} = ? WHERE case_id = 'round-case'`).bind(value).run();
              return stmt.bind(...args).run();
            } }) };
          };
        }
        const member = Reflect.get(target, prop);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    const res = await submitSignedConsent(upload('clip'), 'round-case', owner, { ...env, DB: racingDb, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) }, cors);
    expect(swapped).toBe(true);
    expect(res.status).toBe(409);
    expect(await rowOf('round-case')).toMatchObject({ state: 'restricted_pending_parental_consent', version: 2 });
  });

  it('leaves an unreferenced upload in storage for its first day', async () => {
    await seedOpenCase();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    await trackConsentObject(DB, 'round-case', 'fresh-key');
    const objects = new Map([['fresh-key', 'fresh']]);
    const bucket = bucketView(objects, []);
    clock.mockReturnValue(start + 23 * 3600 * 1000);
    await disposeDueConsentVideos(DB, bucket);
    expect([...objects.keys()]).toEqual(['fresh-key']);
    clock.mockReturnValue(start + 25 * 3600 * 1000);
    await disposeDueConsentVideos(DB, bucket);
    expect(objects.size).toBe(0);
  });

  it('cannot adopt a stalled upload after retention has claimed its unreferenced key', async () => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const comments = zendesk();
    const bucket = bucketView(objects, [], async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 2 * 864e5);
      await disposeDueConsentVideos(DB, bucket);
      clock.mockRestore();
    });
    expect((await submitSignedConsent(upload('stalled'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucket }, cors)).status).toBe(409);
    expect(objects.size).toBe(0);
    expect(comments).toHaveLength(0);
    expect(await submissionRow()).toBeNull();
  });

  // A first claim checks the inventory when it inserts the row; a resumed
  // claim checks it when it marks the clip stored.
  it.each([
    ['a first', false],
    ['a resumed', true],
  ])('cannot adopt %s stalled upload that retention has marked for deletion', async (_label, resumed) => {
    await seedOpenCase();
    if (resumed) {
      await DB.prepare(`INSERT INTO age_review_parent_consent_submissions (case_id, status, lease_until, created_at, receipt_id, object_key)
        VALUES ('round-case', 'processing', 1, 1, 'old-receipt', 'old-key')`).run();
    }
    const objects = new Map<string, string>();
    const comments = zendesk();
    const failingDelete = vi.fn().mockRejectedValue(new Error('temporary deletion failure'));
    const bucket = bucketView(objects, [], async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 2 * 864e5);
      await disposeDueConsentVideos(DB, { ...bucket, delete: failingDelete } as unknown as R2Bucket);
      clock.mockRestore();
    });
    expect((await submitSignedConsent(upload('stalled'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucket }, cors)).status).toBe(409);
    expect(failingDelete).toHaveBeenCalled();
    expect(comments).toHaveLength(0);
    if (resumed) expect(await submissionRow()).toMatchObject({ status: 'processing', object_key: 'old-key' });
    else expect(await submissionRow()).toBeNull();
  });

  it('preserves a superseded clip when a case hold precedes healthy replacement cleanup', async () => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const bucket = bucketView(objects, []);
    const consentEnv = { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucket };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Zendesk unavailable'));
    expect((await submitSignedConsent(upload('first'), 'round-case', owner, consentEnv, cors)).status).toBe(503);
    const before = await submissionRow();
    vi.restoreAllMocks();
    zendesk();
    await DB.prepare(`INSERT INTO retention_legal_holds (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
      VALUES ('inline-hold', 'age_review_case', 'round-case', 'consent_video', 'privacy/legal', '2020-01-01', '2030-01-01')`).run();
    try {
      expect((await submitSignedConsent(upload('second'), 'round-case', owner, consentEnv, cors)).status).toBe(200);
      expect([...objects.values()]).toEqual(['first', 'second']);
      expect(await DB.prepare('SELECT object_key FROM age_review_consent_objects WHERE object_key = ?').bind(before!.object_key).first())
        .toEqual({ object_key: before!.object_key });
      await DB.prepare('UPDATE age_review_consent_objects SET created_at = 1 WHERE object_key = ?').bind(before!.object_key).run();
      await disposeDueConsentVideos(DB, bucket);
      expect([...objects.values()]).toEqual(['first', 'second']);
    } finally {
      await DB.prepare("DELETE FROM retention_legal_holds WHERE id = 'inline-hold'").run();
    }
    await disposeDueConsentVideos(DB, bucket);
    expect([...objects.values()]).toEqual(['second']);
    expect(await DB.prepare('SELECT 1 FROM age_review_consent_objects WHERE object_key = ?').bind(before!.object_key).first()).toBeNull();
  });

  it('preserves an abandoned clip under a global consent hold until release', async () => {
    await seedOpenCase();
    await DB.prepare("UPDATE age_review_cases SET state = 'denied_closed', closed_at = datetime('now') WHERE id = 'round-case'").run();
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions
      (case_id, status, lease_until, created_at, receipt_id, object_key)
      VALUES ('round-case', 'processing', 0, 1, 'abandoned-receipt', 'abandoned-key')`).run();
    const objects = new Map([['abandoned-key', 'clip']]);
    const bucket = bucketView(objects, []);
    await DB.prepare(`INSERT INTO retention_legal_holds (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
      VALUES ('abandoned-hold', 'age_review_case', NULL, 'all', 'privacy/legal', '2020-01-01', '2030-01-01')`).run();
    try {
      expect(await disposeDueConsentVideos(DB, bucket)).toBe(0);
      expect(objects.has('abandoned-key')).toBe(true);
      expect(await DB.prepare("SELECT status, disposed_at FROM age_review_parent_consent_submissions WHERE case_id = 'round-case'").first())
        .toEqual({ status: 'processing', disposed_at: null });
    } finally {
      await DB.prepare("DELETE FROM retention_legal_holds WHERE id = 'abandoned-hold'").run();
    }
    expect(await disposeDueConsentVideos(DB, bucket)).toBe(1);
    expect(objects.size).toBe(0);
  });

  async function holdConsentVideos() {
    await DB.prepare(`INSERT INTO retention_legal_holds (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
      VALUES ('request-hold', 'age_review_case', 'round-case', 'consent_video', 'privacy/legal', '2020-01-01', '2030-01-01')`).run();
  }

  // A held clip stays inventoried and unreferenced, survives the sweep while
  // the hold lasts, and goes on the first sweep after the hold is released.
  async function expectKeptUntilHoldReleased(objects: Map<string, string>, key: string) {
    expect(objects.has(key)).toBe(true);
    expect(await DB.prepare('SELECT state FROM age_review_consent_objects WHERE object_key = ?').bind(key).first()).toEqual({ state: 'pending' });
    expect(await DB.prepare('SELECT 1 FROM age_review_parent_consent_submissions WHERE object_key = ?').bind(key).first()).toBeNull();
    const sweepBucket = bucketView(objects, []);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 864e5);
    await disposeDueConsentVideos(DB, sweepBucket);
    expect(objects.has(key)).toBe(true);
    await DB.prepare("DELETE FROM retention_legal_holds WHERE id = 'request-hold'").run();
    await disposeDueConsentVideos(DB, sweepBucket);
    expect(objects.has(key)).toBe(false);
  }

  it('keeps a sent-back round\'s clip under a legal hold until the hold is released', async () => {
    await seedSentBackRound();
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET payload_hash = ? WHERE case_id = 'round-case'")
      .bind(await consentPayloadHash(upload('old'))).run();
    await holdConsentVideos();
    const objects = new Map([['old-key', 'old']]);
    zendesk();
    const res = await submitSignedConsent(upload('new'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) }, cors);
    expect(res.status).toBe(200);
    await expectKeptUntilHoldReleased(objects, 'old-key');
  });

  it('keeps a losing request\'s own clip under a legal hold until the hold is released', async () => {
    await seedOpenCase();
    await holdConsentVideos();
    const objects = new Map<string, string>();
    zendesk();
    const keys: string[] = [];
    const claimFirst = async () => {
      await DB.prepare(`INSERT INTO age_review_parent_consent_submissions (case_id, lease_until, created_at, receipt_id, object_key)
        VALUES ('round-case', ?, 1, 'other-receipt', 'other-key')`).bind(Math.floor(Date.now() / 1000) + 600).run();
    };
    const res = await submitSignedConsent(upload('lost'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, keys, claimFirst) }, cors);
    expect(res.status).toBe(409);
    await expectKeptUntilHoldReleased(objects, keys[0]);
  });

  it('keeps a replaced clip when the legal-hold lookup fails', async () => {
    await seedOpenCase();
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions (case_id, status, lease_until, created_at, receipt_id, object_key, payload_hash)
      VALUES ('round-case', 'stored', 1, 1, 'old-receipt', 'old-key', ?)`).bind(await consentPayloadHash(upload('old'))).run();
    await trackConsentObject(DB, 'round-case', 'old-key');
    const objects = new Map([['old-key', 'old']]);
    zendesk();
    // Only the hold lookup fails; an unknown hold state must not permit the delete.
    const failingHoldLookup = {
      prepare: (sql: string) => (sql.includes(' AS held')
        ? { bind: () => ({ first: async () => { throw new Error('D1 unavailable'); } }) }
        : DB.prepare(sql)),
    } as unknown as D1Database;
    const res = await submitSignedConsent(upload('new'), 'round-case', owner,
      { ...env, DB: failingHoldLookup, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, []) }, cors);
    expect(res.status).toBe(200);
    expect(objects.get('old-key')).toBe('old');
    expect(await DB.prepare("SELECT state FROM age_review_consent_objects WHERE object_key = 'old-key'").first()).toEqual({ state: 'pending' });
  });

  it('keeps failed replacement cleanup retryable and honors legal holds', async () => {
    await seedOpenCase();
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions (case_id, status, lease_until, created_at, receipt_id, object_key)
      VALUES ('round-case', 'processing', 1, 1, 'old-receipt', 'old-key')`).run();
    const objects = new Map([['old-key', 'old']]);
    zendesk();
    const bucket = bucketView(objects, []);
    const remove = bucket.delete.bind(bucket);
    bucket.delete = vi.fn().mockRejectedValue(new Error('temporary deletion failure'));
    expect((await submitSignedConsent(upload('new'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucket }, cors)).status).toBe(200);
    expect(objects.size).toBe(2);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 864e5);
    await disposeDueConsentVideos(DB, bucket);
    expect(await DB.prepare("SELECT state FROM age_review_consent_objects WHERE object_key = 'old-key'").first()).toEqual({ state: 'deleting' });
    await DB.prepare(`INSERT INTO retention_legal_holds (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
      VALUES ('cleanup-hold', 'age_review_case', 'round-case', 'consent_video', 'privacy/legal', '2020-01-01', '2030-01-01')`).run();
    bucket.delete = vi.fn(remove);
    await disposeDueConsentVideos(DB, bucket);
    expect(bucket.delete).not.toHaveBeenCalled();
    await DB.prepare("DELETE FROM retention_legal_holds WHERE id = 'cleanup-hold'").run();
    await disposeDueConsentVideos(DB, bucket);
    expect([...objects.values()]).toEqual(['new']);
    expect(await DB.prepare("SELECT 1 FROM age_review_consent_objects WHERE object_key = 'old-key'").first()).toBeNull();
  });

  async function seedOpenCase() {
    await DB.prepare(`INSERT INTO age_review_cases
      (id, pubkey, state, suspected_age_band, zendesk_ticket_id, deadline_at, clock_paused, version)
      VALUES ('round-case', ?, 'restricted_pending_parental_consent', 'age_13_15', 42, ?, 0, 2)`)
      .bind(owner, new Date(Date.now() + 9 * 864e5).toISOString()).run();
  }

  it('deletes its own clip when another request claims the first submission', async () => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    const comments = zendesk();
    const claimFirst = async () => {
      await DB.prepare(`INSERT INTO age_review_parent_consent_submissions (case_id, lease_until, created_at, receipt_id, object_key)
        VALUES ('round-case', ?, 1, 'other-receipt', 'other-key')`).bind(Math.floor(Date.now() / 1000) + 600).run();
    };
    const res = await submitSignedConsent(upload('clipB'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, [], claimFirst) }, cors);
    expect(res.status).toBe(409);
    expect(objects.size).toBe(0);
    expect(await submissionRow()).toMatchObject({ receipt_id: 'other-receipt', object_key: 'other-key' });
    expect(comments).toHaveLength(0);
  });

  // The held row is what a concurrent winner leaves between its claim and
  // its mark ('processing', clip already at its key), or a stored row whose
  // object is missing. Either way the loser must not write into that key.
  it.each([
    ['processing', [['held-key', 'clipA']]],
    ['stored', []],
  ] as const)('leaves a %s submission another request holds untouched and keeps none of its own upload', async (status, held) => {
    await seedOpenCase();
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions (case_id, status, lease_until, created_at, receipt_id, object_key, content_type, size_bytes)
      VALUES ('round-case', ?, ?, 1, 'held-receipt', 'held-key', 'video/mp4', 5)`).bind(status, Math.floor(Date.now() / 1000) + 600).run();
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET payload_hash = ? WHERE case_id = 'round-case'").bind(await consentPayloadHash(upload('clipB'))).run();
    const objects = new Map<string, string>(held.map(([k, v]) => [k, v]));
    const comments = zendesk();
    const keys: string[] = [];
    const res = await submitSignedConsent(upload('clipB'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, keys) }, cors);
    expect(res.status).toBe(409);
    expect(keys).toHaveLength(1);
    expect([...objects.entries()]).toEqual(held);
    expect(await submissionRow()).toMatchObject({ status, receipt_id: 'held-receipt', object_key: 'held-key' });
    expect(comments).toHaveLength(0);
  });

  it.each([
    ['processing', [['crashed-key', 'clipA']]],
    ['stored', []],
  ] as const)('resumes a crashed %s submission with its own clip and deletes the crashed key', async (status, crashed) => {
    await seedOpenCase();
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions (case_id, status, lease_until, created_at, receipt_id, object_key, content_type, size_bytes)
      VALUES ('round-case', ?, 1, 1, 'crashed-receipt', 'crashed-key', 'video/mp4', 5)`).bind(status).run();
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET payload_hash = ? WHERE case_id = 'round-case'").bind(await consentPayloadHash(upload('clipB'))).run();
    const objects = new Map<string, string>(crashed.map(([k, v]) => [k, v]));
    const comments = zendesk();
    const keys: string[] = [];
    const res = await submitSignedConsent(upload('clipB'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, keys) }, cors);
    expect(res.status).toBe(200);
    const row = await submissionRow();
    expect(row).toMatchObject({ status: 'commented', receipt_id: 'crashed-receipt', object_key: keys[0] });
    expect([...objects.entries()]).toEqual([[keys[0], 'clipB']]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain('crashed-receipt');
    expect(await rowOf('round-case')).toMatchObject({ state: 'submitted_for_review' });
  });

  it('a resume that loses the row to a request that recorded its clip first keeps none of its own upload', async () => {
    await seedOpenCase();
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions (case_id, status, lease_until, created_at, receipt_id, object_key)
      VALUES ('round-case', 'processing', 1, 1, 'crashed-receipt', 'crashed-key')`).run();
    const objects = new Map([['crashed-key', 'clip0']]);
    // Zendesk is down, so the other request records its clip, releases the
    // lease and answers retry.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 500 }));
    let bReady!: () => void;
    const bAtComplete = new Promise<void>((resolve) => { bReady = resolve; });
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => { releaseB = resolve; });
    const bKeys: string[] = [];
    const slower = submitSignedConsent(upload('clipB'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, bKeys, async () => { bReady(); await bGate; }) }, cors);
    await bAtComplete;

    const cKeys: string[] = [];
    const other = await submitSignedConsent(upload('clipC'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, cKeys) }, cors);
    expect(other.status).toBe(503);
    releaseB();
    expect((await slower).status).toBe(409);

    expect(await submissionRow()).toMatchObject({ status: 'stored', receipt_id: 'crashed-receipt', object_key: cKeys[0] });
    expect([...objects.entries()]).toEqual([[cKeys[0], 'clipC']]);
  });

  it('a stalled request whose lease another request took over cannot repoint the submission or free the lease', async () => {
    await seedOpenCase();
    const objects = new Map<string, string>();
    // Hold the second request at its first Zendesk call, after it has
    // recorded its clip and while it still holds the lease.
    let bAtZendesk!: () => void;
    const bLinking = new Promise<void>((resolve) => { bAtZendesk = resolve; });
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => { releaseB = resolve; });
    let gated = false;
    const comments = zendesk();
    const zendeskFetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (!gated) { gated = true; bAtZendesk(); await bGate; }
      return zendeskFetch(input, init);
    });
    let aAtMark!: () => void;
    const aMarking = new Promise<void>((resolve) => { aAtMark = resolve; });
    let releaseA!: () => void;
    const aGate = new Promise<void>((resolve) => { releaseA = resolve; });
    // Hold the first request after its claim, just before it marks its clip stored.
    const heldDb = {
      prepare: (sql: string) => {
        const statement = DB.prepare(sql);
        if (!sql.includes("SET status = 'stored'")) return statement;
        return {
          bind: (...args: unknown[]) => {
            const bound = statement.bind(...args);
            return { run: async () => { aAtMark(); await aGate; return bound.run(); } };
          },
        };
      },
    } as unknown as D1Database;
    const aKeys: string[] = [];
    const first = submitSignedConsent(upload('clipA'), 'round-case', owner, { ...env, DB: heldDb, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, aKeys) }, cors);
    await aMarking;
    // The first request's lease runs out while it is stalled.
    await DB.prepare("UPDATE age_review_parent_consent_submissions SET lease_until = 1 WHERE case_id = 'round-case'").run();

    const bKeys: string[] = [];
    const second = submitSignedConsent(upload('clipA'), 'round-case', owner, { ...env, ...zendeskEnv, CONSENT_VIDEO_BUCKET: bucketView(objects, bKeys) }, cors);
    await bLinking;
    releaseA();
    expect((await first).status).toBe(409);
    const held = await DB.prepare("SELECT status, object_key, lease_until FROM age_review_parent_consent_submissions WHERE case_id = 'round-case'")
      .first<{ status: string; object_key: string; lease_until: number }>();
    expect(held).toMatchObject({ status: 'stored', object_key: bKeys[0] });
    expect(held!.lease_until).toBeGreaterThan(Math.floor(Date.now() / 1000));
    releaseB();
    expect((await second).status).toBe(200);

    expect(await submissionRow()).toMatchObject({ status: 'commented', object_key: bKeys[0] });
    expect([...objects.entries()]).toEqual([[bKeys[0], 'clipA']]);
    expect(comments).toHaveLength(1);
  });
});

describe('protected-minor projection on a self-custody deny', () => {
  beforeEach(async () => {
    await reset();
    await DB.prepare('DELETE FROM protected_minor_projection_jobs').run();
  });

  // A denied account keycast does not manage can never satisfy the projection
  // job the denial creates. Settling it inline keeps the cron from carrying a
  // job whose only possible answer is already known.
  it('settles the job rather than leaving it pending', async () => {
    // A real hex pubkey: protected_minor_account_bindings CHECKs the shape.
    const pubkey = 'c'.repeat(64);
    await DB.prepare(
      `INSERT INTO age_review_cases (id, pubkey, state, deadline_at, clock_paused, version)
       VALUES ('c8', ?, 'restricted_pending_user_response', ?, 0, 0)`,
    ).bind(pubkey, new Date(Date.now() + 9 * 864e5).toISOString()).run();
    // Without a protected-minor subject the denial creates no projection job at
    // all, and "no pending jobs" would be true whatever the code does.
    await createSubjectWithBinding(DB, 'c8', pubkey);
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      if (String(input).includes('/api/admin/users/')) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'user not found' }), { status: 404 }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    // Own request rather than the shared `patch` helper: this needs a keycast-
    // configured env, and widening the helper collides with the same widening on
    // the enforcement-leg branch for no benefit to either.
    const req = new Request('https://api.test/api/age-review/cases/c8', {
      method: 'PATCH',
      body: JSON.stringify({ state: 'denied_closed' }),
    });
    await handleUpdateAgeReviewCase(req, 'c8', {
      ...env,
      KEYCAST_URL: 'https://login.test.divine.video',
      KEYCAST_SERVICE_TOKEN: 'test-token',
    }, cors, undefined);

    // Positive assertion first: the denial really did create a job to settle.
    const total = await DB.prepare(
      'SELECT COUNT(*) AS c FROM protected_minor_projection_jobs',
    ).first<{ c: number }>();
    expect(total!.c).toBe(1);
    const pending = await DB.prepare(
      "SELECT COUNT(*) AS c FROM protected_minor_projection_jobs WHERE state = 'pending'",
    ).first<{ c: number }>();
    expect(pending!.c).toBe(0);
    // This file has no afterEach; restore here or the spy leaks into whatever
    // test is added after this one.
    vi.restoreAllMocks();
  });
});

describe('clear resolution on the PATCH', () => {
  beforeEach(async () => {
    await reset();
    for (const table of ['protected_minor_projection_jobs', 'protected_minor_account_bindings', 'protected_minor_subjects']) {
      await DB.prepare(`DELETE FROM ${table}`).run();
    }
  });

  // Hex pubkey: an approval binds it and the bindings table CHECKs the shape.
  async function insertBandCase(id: string, band: string) {
    await DB.prepare(
      `INSERT INTO age_review_cases (id, pubkey, state, suspected_age_band, deadline_at, clock_paused, version)
       VALUES (?, ?, 'under_moderator_review', ?, ?, 0, 0)`,
    ).bind(id, 'a'.repeat(64), band, new Date(Date.now() + 9 * 864e5).toISOString()).run();
  }
  const caseRow = (id: string) => DB.prepare('SELECT state, clear_resolution FROM age_review_cases WHERE id = ?')
    .bind(id).first<{ state: string; clear_resolution: string | null }>();

  it('rejects a Clear with no resolution and leaves the case open', async () => {
    await insertBandCase('r-none', 'age_13_15');
    const res = await patch('r-none', { state: 'cleared' });
    expect(res.status).toBe(400);
    expect(await caseRow('r-none')).toEqual({ state: 'under_moderator_review', clear_resolution: null });
  });

  it('rejects an unknown resolution', async () => {
    await insertBandCase('r-bad', 'age_13_15');
    const res = await patch('r-bad', { state: 'cleared', resolution: 'maybe' });
    expect(res.status).toBe(400);
    expect((await caseRow('r-bad'))!.state).toBe('under_moderator_review');
  });

  it('rejects a resolution sent without a Clear', async () => {
    await insertBandCase('r-orphan', 'age_13_15');
    const res = await patch('r-orphan', { state: 'needs_follow_up', resolution: 'not_minor' });
    expect(res.status).toBe(400);
    expect((await caseRow('r-orphan'))!.state).toBe('under_moderator_review');
  });

  it('rejects approved_minor outside the 13-15 band', async () => {
    await insertBandCase('r-adult', 'age_16_plus_claimed');
    const res = await patch('r-adult', { state: 'cleared', resolution: 'approved_minor' });
    expect(res.status).toBe(400);
    expect((await caseRow('r-adult'))!.state).toBe('under_moderator_review');
  });

  it('uses the post-update band when the same PATCH sets 13-15 and approves', async () => {
    await insertBandCase('r-reband', 'age_16_plus_claimed');
    const res = await patch('r-reband', {
      state: 'cleared', resolution: 'approved_minor', suspected_age_band: 'age_13_15',
    });
    expect(res.status).not.toBe(400);
    expect(await caseRow('r-reband')).toEqual({ state: 'cleared', clear_resolution: 'approved_minor' });
  });

  it('persists not_minor and writes no protected-minor subject', async () => {
    await insertBandCase('r-dismiss', 'age_13_15');
    const res = await patch('r-dismiss', { state: 'cleared', resolution: 'not_minor' });
    expect(res.status).not.toBe(400);
    expect(await caseRow('r-dismiss')).toEqual({ state: 'cleared', clear_resolution: 'not_minor' });
    const subjects = await DB.prepare(
      "SELECT COUNT(*) AS c FROM protected_minor_subjects WHERE source_case_id = 'r-dismiss'",
    ).first<{ c: number }>();
    expect(subjects!.c).toBe(0);
  });

  it('ensureSchema adds clear_resolution idempotently', async () => {
    await ensureSchema(DB);
    await ensureSchema(DB);
    const cols = await DB.prepare('PRAGMA table_info(age_review_cases)').all<{ name: string }>();
    expect(cols.results.map((c) => c.name)).toContain('clear_resolution');
  });

  it('ensureSchema surfaces an ALTER failure that is not a duplicate column', async () => {
    const failing = {
      prepare: (sql: string) => sql.includes('ADD COLUMN clear_resolution')
        ? { run: () => Promise.reject(new Error('D1_ERROR: database is locked')) }
        : DB.prepare(sql),
    } as unknown as D1Database;
    await expect(ensureSchema(failing)).rejects.toThrow('database is locked');
  });
});

describe('approving a 13-15 minor', () => {
  const pubkey = '7'.repeat(64);
  // Relay and bulk legs resolve ok against the stubbed fetch, so the keycast set leg
  // is the only one that can decide enforcementComplete / the 200-vs-207 status.
  const keycastEnv = () => ({
    ...env,
    KEYCAST_URL: 'https://keycast.invalid',
    KEYCAST_SERVICE_TOKEN: 'test-token',
    NOSTR_NSEC: 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5',
    RELAY_URL: 'wss://relay.invalid',
    BLOSSOM_WEBHOOK_SECRET: 'test-blossom',
  } as unknown as Parameters<typeof handleUpdateAgeReviewCase>[2]);
  let keycastPuts: string[];

  beforeEach(async () => {
    await reset();
    for (const table of ['protected_minor_projection_jobs', 'protected_minor_account_bindings', 'protected_minor_subjects']) {
      await DB.prepare(`DELETE FROM ${table}`).run();
    }
    await DB.prepare(
      `INSERT INTO age_review_cases (id, pubkey, state, suspected_age_band, deadline_at, clock_paused, version)
       VALUES ('ap', ?, 'submitted_for_review', 'age_13_15', ?, 0, 0)`,
    ).bind(pubkey, new Date(Date.now() + 9 * 864e5).toISOString()).run();
    keycastPuts = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input).includes('/verified-minor') && init?.method === 'PUT') keycastPuts.push(String(input));
      if (String(input).includes('/admin/api/user/')) return Promise.resolve(new Response('[]', { status: 200 }));
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
  });
  afterEach(() => vi.restoreAllMocks());

  function approve(body: Record<string, unknown> = {}) {
    const req = new Request('https://api.test/api/age-review/cases/ap', {
      method: 'PATCH',
      body: JSON.stringify({ state: 'cleared', resolution: 'approved_minor', ...body }),
    });
    return handleUpdateAgeReviewCase(req, 'ap', keycastEnv(), cors, undefined);
  }
  const rowCount = async (table: string) => (await DB.prepare(`SELECT COUNT(*) AS c FROM ${table}`)
    .first<{ c: number }>())!.c;
  const pendingJobs = async () => (await DB.prepare(
    "SELECT COUNT(*) AS c FROM protected_minor_projection_jobs WHERE state = 'pending'",
  ).first<{ c: number }>())!.c;

  it('records an active subject sourced from the case and projects verified_minor', async () => {
    const res = await approve();
    const body = await res.json() as {
      enforcementComplete: boolean;
      enforcement: { subjectActivate: string; keycastMinorSet: string };
    };
    expect(res.status).toBe(200);
    expect(body.enforcementComplete).toBe(true);
    expect(body.enforcement.subjectActivate).toBe('ok');
    expect(body.enforcement.keycastMinorSet).toBe('ok');
    expect(await resolveByPubkey(DB, pubkey)).not.toBeNull();
    const subject = await DB.prepare('SELECT source_case_id, classification_state FROM protected_minor_subjects')
      .first<{ source_case_id: string; classification_state: string }>();
    expect(subject).toEqual({ source_case_id: 'ap', classification_state: 'active' });
    expect(keycastPuts).toEqual([
      `https://keycast.invalid/api/admin/users/${pubkey}/verified-minor?reason=age_review_approved`,
    ]);
    expect(await pendingJobs()).toBe(0);
  });

  // The handler's up-front version check rejects a stale client before the batch
  // runs, so the batch's own CAS guard is only reachable under a true race. Drive
  // the statements directly to prove each write is gated on the CAS having landed.
  describe('approvalRegistryStatements guard', () => {
    async function runWith(landedVersion: number) {
      await DB.batch(approvalRegistryStatements(DB, {
        caseId: 'ap', pubkey, landedVersion, now: new Date().toISOString(),
      }));
    }

    it('writes subject, binding and job when the case landed at that version as approved_minor', async () => {
      await DB.prepare("UPDATE age_review_cases SET state = 'cleared', clear_resolution = 'approved_minor', version = 3 WHERE id = 'ap'").run();
      await runWith(3);
      expect(await resolveByPubkey(DB, pubkey)).not.toBeNull();
      expect(await pendingJobs()).toBe(1);
    });

    // Retention's overdue-projection alarm measures from created_at, so re-approving
    // must not make a still-failing projection look new.
    describe('created_at of the existing subject\'s job', () => {
      const old = '2026-01-01T00:00:00.000Z';
      async function existingJob(state: 'pending' | 'complete') {
        const { subjectId } = await createSubjectWithBinding(DB, 'onboarding-case', pubkey);
        await DB.prepare(`INSERT INTO protected_minor_projection_jobs
          (subject_id, pubkey, reason, state, created_at, updated_at)
          VALUES (?, ?, 'age_review_approved', ?, ?, ?)`).bind(subjectId, pubkey, state, old, old).run();
        await DB.prepare("UPDATE age_review_cases SET state = 'cleared', clear_resolution = 'approved_minor', version = 3 WHERE id = 'ap'").run();
        await runWith(3);
        return DB.prepare('SELECT state, created_at FROM protected_minor_projection_jobs WHERE subject_id = ?')
          .bind(subjectId).first<{ state: string; created_at: string }>();
      }

      it('is kept when the job is already pending', async () => {
        expect(await existingJob('pending')).toEqual({ state: 'pending', created_at: old });
      });

      it('is reset when a settled job is re-armed', async () => {
        const job = await existingJob('complete');
        expect(job!.state).toBe('pending');
        expect(job!.created_at).not.toBe(old);
      });
    });

    it('writes nothing when the CAS missed (case not at the landed version)', async () => {
      await DB.prepare("UPDATE age_review_cases SET state = 'cleared', clear_resolution = 'approved_minor', version = 3 WHERE id = 'ap'").run();
      await runWith(4);
      expect(await rowCount('protected_minor_subjects')).toBe(0);
      expect(await rowCount('protected_minor_account_bindings')).toBe(0);
      expect(await rowCount('protected_minor_projection_jobs')).toBe(0);
    });

    it('writes nothing for a case resolved as not_minor', async () => {
      await DB.prepare("UPDATE age_review_cases SET state = 'cleared', clear_resolution = 'not_minor', version = 3 WHERE id = 'ap'").run();
      await runWith(3);
      expect(await rowCount('protected_minor_subjects')).toBe(0);
      expect(await rowCount('protected_minor_account_bindings')).toBe(0);
      expect(await rowCount('protected_minor_projection_jobs')).toBe(0);
    });
  });

  // subjectActivate is observed from the batch, not assumed. A live binding to a
  // CLEARED subject (an invariant break) blocks a new subject and gives the job
  // upsert no active subject to arm: the case is approved but nothing is protected.
  it('reports subjectActivate failed (207) and skips the keycast set when the batch arms no job', async () => {
    const now = new Date().toISOString();
    await DB.prepare(`INSERT INTO protected_minor_subjects
      (subject_id, classification_state, classified_at, cleared_at, clear_reason, clear_reason_class)
      VALUES ('22222222-2222-4222-8222-222222222222', 'cleared', ?, ?, 'age_review_denied', 'valid_prior')`)
      .bind(now, now).run();
    await DB.prepare(`INSERT INTO protected_minor_account_bindings (id, subject_id, pubkey, bound_at)
      VALUES ('broken-binding', '22222222-2222-4222-8222-222222222222', ?, ?)`).bind(pubkey, now).run();

    const res = await approve();
    const body = await res.json() as {
      enforcementComplete: boolean;
      enforcement: { subjectActivate: string; subjectActivateError?: string; keycastMinorSet: string };
    };
    expect(res.status).toBe(207);
    expect(body.enforcementComplete).toBe(false);
    expect(body.enforcement.subjectActivate).toBe('failed');
    expect(body.enforcement.subjectActivateError).toMatch(/no protected-minor projection/i);
    expect(body.enforcement.keycastMinorSet).toBe('not_attempted');
    expect(keycastPuts).toEqual([]);
    expect(await rowCount('protected_minor_projection_jobs')).toBe(0);
  });

  it('reuses an existing active subject instead of creating a second one', async () => {
    await createSubjectWithBinding(DB, 'onboarding-case', pubkey);
    const res = await approve();
    expect(res.status).not.toBe(500);
    const count = await DB.prepare('SELECT COUNT(*) AS c FROM protected_minor_subjects').first<{ c: number }>();
    expect(count!.c).toBe(1);
    expect(keycastPuts).toHaveLength(1);
  });

  it('arms the EXISTING subject\'s job when reusing it (keycast down so it stays pending)', async () => {
    const { subjectId } = await createSubjectWithBinding(DB, 'onboarding-case', pubkey);
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => Promise.resolve(
      String(input).includes('/verified-minor') ? new Response('Not Found', { status: 404 }) : new Response('{}', { status: 200 }),
    ));
    await approve();
    const jobs = await DB.prepare("SELECT subject_id FROM protected_minor_projection_jobs WHERE state = 'pending'")
      .all<{ subject_id: string }>();
    expect(jobs.results).toEqual([{ subject_id: subjectId }]);
  });

  it('refuses approved_minor for a case whose pubkey cannot be bound (400, case untouched)', async () => {
    await DB.prepare("UPDATE age_review_cases SET pubkey = 'not-hex' WHERE id = 'ap'").run();
    const res = await approve();
    expect(res.status).toBe(400);
    const row = await DB.prepare("SELECT state FROM age_review_cases WHERE id = 'ap'").first<{ state: string }>();
    expect(row!.state).toBe('submitted_for_review');
    expect(await rowCount('protected_minor_subjects')).toBe(0);
  });

  it('keeps the job pending when keycast fails (route not yet deployed)', async () => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => Promise.resolve(
      String(input).includes('/verified-minor') ? new Response('Not Found', { status: 404 }) : new Response('{}', { status: 200 }),
    ));
    const res = await approve();
    expect(res.status).toBe(207);
    const body = await res.json() as { enforcementComplete: boolean; enforcement: { keycastMinorSet: string } };
    expect(body.enforcementComplete).toBe(false);
    expect(body.enforcement.keycastMinorSet).toBe('failed');
    expect(await pendingJobs()).toBe(1);
    expect(await resolveByPubkey(DB, pubkey)).not.toBeNull(); // the approval itself stands
  });

  it('settles the job for a self-custody account (keycast user not found)', async () => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => Promise.resolve(
      String(input).includes('/verified-minor')
        ? new Response('{"error":"user not found"}', { status: 404 })
        : new Response('{}', { status: 200 }),
    ));
    const body = await (await approve()).json() as { enforcement: { keycastMinorSet: string } };
    expect(body.enforcement.keycastMinorSet).toBe('not_applicable');
    expect(await pendingJobs()).toBe(0);
  });

  it('settles but reports a set keycast refuses as account_unclaimed', async () => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => Promise.resolve(
      String(input).includes('/verified-minor')
        ? new Response('{"error":"account_unclaimed: account has no login credentials"}', { status: 409 })
        : new Response('{}', { status: 200 }),
    ));
    const res = await approve();
    expect(res.status).toBe(207);
    const body = await res.json() as { enforcement: { keycastMinorSet: string; keycastMinorSetUnclaimed?: boolean } };
    expect(body.enforcement.keycastMinorSet).toBe('failed');
    // Permanent, so the UI must not promise a retry.
    expect(body.enforcement.keycastMinorSetUnclaimed).toBe(true);
    expect(await pendingJobs()).toBe(0);
  });

  it('the cron sets the flag an approval was refused, once the account is claimed (#304)', async () => {
    vi.restoreAllMocks();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date() });
    try {
      let claimed = false;
      const puts: number[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        if (!String(input).includes('/verified-minor') || init?.method !== 'PUT') {
          return Promise.resolve(new Response('{}', { status: 200 }));
        }
        const status = claimed ? 200 : 409;
        puts.push(status);
        return Promise.resolve(claimed
          ? new Response('{}', { status })
          : new Response('{"error":"account_unclaimed: account has no login credentials"}', { status }));
      });
      await approve();
      claimed = true;
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);

      await checkAgeReviewDeadlines(keycastEnv());

      expect(puts).toEqual([409, 200]);
      expect(await pendingJobs()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a second Approve on the closed case is refused and writes nothing', async () => {
    await approve();
    const again = await approve();
    expect(again.status).toBe(400);
    const count = await DB.prepare('SELECT COUNT(*) AS c FROM protected_minor_subjects').first<{ c: number }>();
    expect(count!.c).toBe(1);
  });

  it('not_minor makes no keycast set call', async () => {
    const req = new Request('https://api.test/api/age-review/cases/ap', {
      method: 'PATCH', body: JSON.stringify({ state: 'cleared', resolution: 'not_minor' }),
    });
    const body = await (await handleUpdateAgeReviewCase(req, 'ap', keycastEnv(), cors, undefined)).json() as {
      enforcement: { keycastMinorSet: string; subjectActivate: string };
    };
    expect(body.enforcement.keycastMinorSet).toBe('not_attempted');
    expect(body.enforcement.subjectActivate).toBe('not_attempted');
    expect(keycastPuts).toHaveLength(0);
  });
});

// keycast must end mirroring D1 whichever order racing projections land in (#192).
// `flagged` models keycast's verified_minor: PUT sets it, DELETE clears it. Each
// test drives the inline leg into the race, then one cron tick must converge it.
describe('inline projection convergence after racing writes', () => {
  const P = 'e3'.repeat(32);
  const raceEnv = () => ({
    ...env,
    KEYCAST_URL: 'https://keycast.invalid',
    KEYCAST_SERVICE_TOKEN: 'test-token',
    NOSTR_NSEC: 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5',
    RELAY_URL: 'wss://relay.invalid',
  } as unknown as Parameters<typeof handleUpdateAgeReviewCase>[2]);
  let flagged: boolean;
  let calls: string[];
  const pendingCount = async () => (await DB.prepare(
    "SELECT COUNT(*) AS c FROM protected_minor_projection_jobs WHERE state = 'pending'",
  ).first<{ c: number }>())!.c;

  beforeEach(async () => {
    await reset();
    for (const table of ['protected_minor_projection_jobs', 'protected_minor_account_bindings', 'protected_minor_subjects']) {
      await DB.prepare(`DELETE FROM ${table}`).run();
    }
    flagged = false;
    calls = [];
  });
  afterEach(() => vi.restoreAllMocks());

  function stubKeycast(onCall: (method: string) => Promise<void>) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (!String(input).includes('/verified-minor')) return new Response('{}', { status: 200 });
      const method = init?.method ?? 'GET';
      calls.push(method);
      await onCall(method); // the racing writer runs while this call is in flight
      flagged = method === 'PUT';
      return new Response('{}', { status: 200 });
    });
  }
  function patchCase(id: string, body: Record<string, unknown>) {
    return handleUpdateAgeReviewCase(new Request(`https://api.test/api/age-review/cases/${id}`, {
      method: 'PATCH', body: JSON.stringify(body),
    }), id, raceEnv(), cors, undefined);
  }

  it('X1: a deny clear landing after a racing approval set re-arms the live subject', async () => {
    await createSubjectWithBinding(DB, 'onboarding', P);
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, deadline_at, clock_paused, version)
      VALUES ('x1-deny', ?, 'restricted_pending_user_response', ?, 0, 0)`)
      .bind(P, new Date(Date.now() + 9 * 864e5).toISOString()).run();
    let s2 = '';
    stubKeycast(async (method) => {
      if (method !== 'DELETE' || s2) return;
      // A newer approval creates S2 and completes its PUT while the deny's DELETE is in flight.
      await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, clear_resolution, updated_at)
        VALUES ('x1-approve', ?, 'cleared', 'approved_minor', datetime('now', '+2 seconds'))`).bind(P).run();
      s2 = (await createSubjectWithBinding(DB, 'x1-approve', P)).subjectId;
      const now = new Date().toISOString();
      await DB.prepare(`INSERT INTO protected_minor_projection_jobs
        (subject_id, pubkey, reason, state, created_at, updated_at)
        VALUES (?, ?, 'age_review_approved', 'complete', ?, ?)`).bind(s2, P, now, now).run();
      flagged = true;
    });

    await patchCase('x1-deny', { state: 'denied_closed' });
    expect(calls).toEqual(['DELETE']);
    expect(flagged).toBe(false); // diverged: S2 is active and keycast is unflagged
    expect(await pendingCount()).toBe(1);

    await checkAgeReviewDeadlines(raceEnv());
    expect(calls).toEqual(['DELETE', 'PUT']);
    expect(flagged).toBe(true);
    expect(await pendingCount()).toBe(0);
  });

  it('X3: an approval landing while a deny runs its other legs keeps the subject and the keycast flag', async () => {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, deadline_at, clock_paused, version)
      VALUES ('x3-deny', ?, 'restricted_pending_user_response', ?, 0, 0)`)
      .bind(P, new Date(Date.now() + 9 * 864e5).toISOString()).run();
    let s2 = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/verified-minor')) calls.push(init?.method ?? 'GET');
      if (url.includes('keycast.invalid') && !url.includes('/verified-minor') && !s2) {
        // A newer approval creates S2 and completes its PUT while the deny's keycast ban is in flight.
        await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, clear_resolution, updated_at)
          VALUES ('x3-approve', ?, 'cleared', 'approved_minor', datetime('now', '+2 seconds'))`).bind(P).run();
        s2 = (await createSubjectWithBinding(DB, 'x3-approve', P)).subjectId;
        const now = new Date().toISOString();
        await DB.prepare(`INSERT INTO protected_minor_projection_jobs
          (subject_id, pubkey, reason, state, created_at, updated_at)
          VALUES (?, ?, 'age_review_approved', 'complete', ?, ?)`).bind(s2, P, now, now).run();
      }
      return new Response('{}', { status: 200 });
    });

    const res = await patchCase('x3-deny', { state: 'denied_closed' });
    const body = await res.json() as { enforcement: { subjectClear: string; keycastMinorClear: string } };

    expect(s2).not.toBe('');
    expect(calls).toEqual([]); // no keycast DELETE for the approved minor
    expect(body.enforcement.subjectClear).toBe('ok');
    expect(body.enforcement.keycastMinorClear).toBe('not_attempted');
    const subject = await DB.prepare('SELECT classification_state FROM protected_minor_subjects WHERE subject_id = ?')
      .bind(s2).first<{ classification_state: string }>();
    expect(subject!.classification_state).toBe('active');
    const binding = await DB.prepare('SELECT unbound_at FROM protected_minor_account_bindings WHERE subject_id = ?')
      .bind(s2).first<{ unbound_at: string | null }>();
    expect(binding!.unbound_at).toBeNull();
    expect(await pendingCount()).toBe(0);
  });

  it('X2: an approval set landing after a racing denial completed its clear re-arms the clear', async () => {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, suspected_age_band, deadline_at, clock_paused, version)
      VALUES ('x2-approve', ?, 'submitted_for_review', 'age_13_15', ?, 0, 0)`)
      .bind(P, new Date(Date.now() + 9 * 864e5).toISOString()).run();
    let denied = false;
    stubKeycast(async (method) => {
      if (method !== 'PUT' || denied) return;
      // A denial clears the subject and its own DELETE completes while this PUT is in flight.
      denied = true;
      await clearSubject(DB, P, undefined, 'age_review_denied');
      flagged = false;
      await markProjectionComplete(DB, P, 'cleared');
    });

    await patchCase('x2-approve', { state: 'cleared', resolution: 'approved_minor' });
    expect(calls).toEqual(['PUT']);
    expect(flagged).toBe(true); // diverged: the subject is cleared and keycast is flagged
    expect(await pendingCount()).toBe(1);

    await checkAgeReviewDeadlines(raceEnv());
    expect(calls).toEqual(['PUT', 'DELETE']);
    expect(flagged).toBe(false);
    expect(await pendingCount()).toBe(0);
  });
});

// #178 phase 2: the PATCH records nobody from its body. The Keycast audit actor
// on every leg is the moderator the fetch handler verified from the login
// token, and the case's moderator_pubkey column is neither written nor read as
// a stand-in. That column gates Greenlight attachment and voluntary-case
// detection (greenlight-start.d1.test.ts pins those gates).
describe('the verified moderator on the age-review PATCH', () => {
  const P = 'f1'.repeat(32);
  const P2 = 'f2'.repeat(32);
  const VERIFIED = 'e'.repeat(64);
  const keycastEnv = () => ({
    ...env,
    KEYCAST_URL: 'https://keycast.invalid',
    KEYCAST_SERVICE_TOKEN: 'test-token',
    NOSTR_NSEC: 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5',
    RELAY_URL: 'wss://relay.invalid',
    BLOSSOM_WEBHOOK_SECRET: 'test-blossom',
  } as unknown as Parameters<typeof handleUpdateAgeReviewCase>[2]);
  let statusBodies: Array<Record<string, unknown>>;
  let minorCalls: Array<{ method: string; url: string }>;

  beforeEach(async () => {
    await reset();
    for (const table of ['protected_minor_projection_jobs', 'protected_minor_account_bindings', 'protected_minor_subjects']) {
      await DB.prepare(`DELETE FROM ${table}`).run();
    }
    __clearModeratorLoginCache();
    statusBodies = [];
    minorCalls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/api/nostr')) return Response.json({ result: VERIFIED });
      if (url.includes('keycast.invalid') && url.endsWith('/status')) {
        statusBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      }
      if (url.includes('/verified-minor')) minorCalls.push({ method: init?.method ?? 'GET', url });
      if (url.includes('/admin/api/user/')) return new Response('[]', { status: 200 });
      return new Response('{}', { status: 200 });
    });
  });
  afterEach(() => vi.restoreAllMocks());

  async function seed(id: string, pubkey: string, state: string, moderatorPubkey: string | null = null) {
    await DB.prepare(`INSERT INTO age_review_cases
      (id, pubkey, state, suspected_age_band, deadline_at, clock_paused, version, moderator_pubkey)
      VALUES (?, ?, ?, 'age_13_15', ?, 0, 0, ?)`)
      .bind(id, pubkey, state, new Date(Date.now() + 9 * 864e5).toISOString(), moderatorPubkey).run();
  }
  function send(id: string, body: Record<string, unknown>, moderator: string | undefined) {
    return handleUpdateAgeReviewCase(new Request(`https://api.test/api/age-review/cases/${id}`, {
      method: 'PATCH', body: JSON.stringify(body),
    }), id, keycastEnv(), cors, moderator);
  }
  const storedModerator = async (id: string) => (await DB.prepare('SELECT moderator_pubkey FROM age_review_cases WHERE id = ?')
    .bind(id).first<{ moderator_pubkey: string | null }>())?.moderator_pubkey;

  it('ignores a body moderator_pubkey and leaves the column unchanged', async () => {
    await seed('ig', P, 'under_moderator_review');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const named = await send('ig', { resolution_note: 'first', moderator_pubkey: 'c'.repeat(64) }, VERIFIED);
    expect(named.status).toBe(200);
    expect(await storedModerator('ig')).toBeNull();
    // The differing claim is visible in the log, and only there.
    expect(warn).toHaveBeenCalledWith(
      `[moderator-identity] /api/age-review/cases: claimed moderator ${'c'.repeat(64)} differs from verified ${VERIFIED}`,
    );

    // The old type check is gone with the field: a non-string claim is ignored, not a 400.
    const malformed = await send('ig', { resolution_note: 'second', moderator_pubkey: 42 }, VERIFIED);
    expect(malformed.status).toBe(200);
    expect(await storedModerator('ig')).toBeNull();
    const note = await DB.prepare("SELECT resolution_note FROM age_review_cases WHERE id = 'ig'")
      .first<{ resolution_note: string }>();
    expect(note?.resolution_note).toBe('second');
  });

  it('passes the verified moderator to setVerifiedMinor, clearVerifiedMinor and clearSubject', async () => {
    await seed('ap', P, 'submitted_for_review');
    expect((await send('ap', { state: 'cleared', resolution: 'approved_minor' }, VERIFIED)).status).toBe(200);
    expect(minorCalls).toEqual([{
      method: 'PUT',
      url: `https://keycast.invalid/api/admin/users/${P}/verified-minor?actor=${VERIFIED}&reason=age_review_approved`,
    }]);

    await createSubjectWithBinding(DB, 'onboarding', P2);
    await seed('dn', P2, 'restricted_pending_user_response');
    minorCalls = [];
    await send('dn', { state: 'denied_closed' }, VERIFIED);
    expect(minorCalls).toEqual([{
      method: 'DELETE',
      url: `https://keycast.invalid/api/admin/users/${P2}/verified-minor?actor=${VERIFIED}&reason=age_review_denied`,
    }]);
    const subject = await DB.prepare(`SELECT s.classification_state, s.cleared_by FROM protected_minor_subjects s
      JOIN protected_minor_account_bindings b ON b.subject_id = s.subject_id WHERE b.pubkey = ?`)
      .bind(P2).first<{ classification_state: string; cleared_by: string | null }>();
    expect(subject).toEqual({ classification_state: 'cleared', cleared_by: VERIFIED });
    expect(statusBodies).toContainEqual({ status: 'banned', reason: 'age_review_denied', actor: VERIFIED });
  });

  it('sets verified_minor with no actor without a verified login, even when the case row has moderator_pubkey set', async () => {
    await seed('ap', P, 'submitted_for_review', 'd'.repeat(64));
    expect((await send('ap', { state: 'cleared', resolution: 'approved_minor' }, undefined)).status).toBe(200);
    expect(minorCalls).toEqual([{
      method: 'PUT',
      url: `https://keycast.invalid/api/admin/users/${P}/verified-minor?reason=age_review_approved`,
    }]);
    expect(statusBodies).toEqual([{ status: 'active' }]);
  });

  // Through the router: the fetch handler verifies the login and hands the
  // pubkey to the handler. A body claim is logged and ignored.
  it('attributes the Keycast suspension to the moderator verified from the login token, not the body', async () => {
    await seed('rt', P, 'under_moderator_review');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tasks: Promise<unknown>[] = [];
    const res = await worker.fetch(new Request('https://api.test/api/age-review/cases/rt', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'test-admin-key', 'X-Divine-Login-Token': 'tok' },
      body: JSON.stringify({ state: 'restricted_pending_user_response', moderator_pubkey: 'c'.repeat(64) }),
    }), {
      ...keycastEnv(),
      ADMIN_API_KEY: 'test-admin-key',
      ALLOWED_ORIGINS: 'https://app.divine.video',
      MODERATOR_LOGIN_URL: 'https://login.example.test',
    } as never, { waitUntil: (task: Promise<unknown>) => { tasks.push(task); } } as unknown as ExecutionContext);
    await Promise.allSettled(tasks);

    expect(res.status).toBe(200);
    expect(statusBodies).toEqual([{ status: 'suspended', reason: 'age_review', actor: VERIFIED }]);
    expect(await storedModerator('rt')).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      `[moderator-identity] /api/age-review/cases: claimed moderator ${'c'.repeat(64)} differs from verified ${VERIFIED}`,
    );
  });
});

describe('case messages through the relay fake', () => {
  const PK = 'e'.repeat(64);
  const NSEC = nip19.nsecEncode(generateSecretKey());

  beforeEach(reset);
  afterEach(() => vi.restoreAllMocks());

  async function seedCase(id: string, state: string) {
    await DB.prepare(
      `INSERT INTO age_review_cases (id, pubkey, state, suspected_age_band, allowed_resolution, deadline_at, clock_paused, version)
       VALUES (?, ?, ?, 'age_13_15', 'parent_video_or_email', ?, 0, 0)`,
    ).bind(id, PK, state, new Date(Date.now() + 9 * 864e5).toISOString()).run();
  }

  function clearEnv() {
    return partialEnv<Parameters<typeof handleUpdateAgeReviewCase>[2]>({
      DB,
      RELAY_URL: 'wss://relay.test',
      NOSTR_NSEC: NSEC,
      // The fake answers Keycast too: a pubkey with no Keycast status is a
      // self-custody account (not_applicable), one with a status has a login.
      KEYCAST_URL: 'https://keycast.test',
      KEYCAST_SERVICE_TOKEN: 'test-token',
    });
  }

  it.each(['open_reported', 'under_moderator_review'] as const)(
    'sends no restored message when clearing %s and the relay had not suspended the account',
    async (state) => {
      managementFake(emptyManagementState());
      await seedCase(`unsuspended-${state}`, state);
      const send = vi.fn().mockResolvedValue(true);

      const res = await handleUpdateAgeReviewCase(
        new Request(`https://api.test/api/age-review/cases/unsuspended-${state}`, {
          method: 'PATCH',
          body: JSON.stringify({ state: 'cleared', resolution: 'not_minor' }),
        }),
        `unsuspended-${state}`,
        clearEnv(),
        cors,
        undefined,
        undefined,
        async () => send,
      );
      const json = await res.json() as { enforcement: { relay: string; notice: string } };

      expect(json.enforcement.relay).toBe('ok');
      expect(json.enforcement.notice).toBe('not_attempted');
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('rechecks the relay after loading the restoration sender', async () => {
    const state = emptyManagementState();
    state.suspended.set(PK, suspension('age_review'));
    const fake = managementFake(state);
    await seedCase('resuspended', 'needs_follow_up');
    const get = vi.fn(async () => {
      // A moderator suspended the account again while credentials loaded.
      state.suspended.set(PK, suspension('other'));
      return 'test-token';
    });
    const response = await worker.fetch(new Request('https://api.test/api/age-review/cases/resuspended', {
      method: 'PATCH', headers: { 'X-Admin-Key': 'test-admin-key' },
      body: JSON.stringify({ state: 'cleared', resolution: 'not_minor' }),
    }), partialEnv<Parameters<typeof worker.fetch>[1]>({
      ...clearEnv(), ADMIN_API_KEY: 'test-admin-key', MODERATION_ADMIN_URL: 'https://moderation.test',
      SERVICE_API_TOKEN: { get },
    }), { waitUntil: vi.fn() } as unknown as ExecutionContext);
    expect(get).toHaveBeenCalledOnce();
    expect(fake.notifies).toEqual([]);
    expect(await response.json()).toMatchObject({ enforcement: { relay: 'ok', noticeOutcome: 'skipped' } });
  });

  it('sends ACCOUNT_RESTORED when the relay had suspended the account and it is not banned', async () => {
    const state = emptyManagementState();
    state.suspended.set(PK, suspension('age_review'));
    const fake = managementFake(state);
    await seedCase('suspended-clear', 'needs_follow_up');
    const send = vi.fn().mockResolvedValue(true);

    const res = await handleUpdateAgeReviewCase(
      new Request('https://api.test/api/age-review/cases/suspended-clear', {
        method: 'PATCH',
        body: JSON.stringify({ state: 'cleared', resolution: 'not_minor' }),
      }),
      'suspended-clear',
      clearEnv(),
      cors,
      undefined,
      undefined,
      async () => send,
    );
    const json = await res.json() as { enforcement: { relay: string; notice: string } };

    expect(json.enforcement.relay).toBe('ok');
    expect(json.enforcement.notice).toBe('ok');
    expect(send).toHaveBeenCalledExactlyOnceWith(PK, { action: 'ACCOUNT_RESTORED' });
    expect(state.suspended.has(PK)).toBe(false);
    const methods = fake.rpcCalls.map((c) => c.method);
    expect(methods.indexOf('listsuspendedpubkeys')).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf('listsuspendedpubkeys')).toBeLessThan(methods.indexOf('unsuspendpubkey'));
  });

  // The account's Divine login stays suspended, so it is not restored.
  it('sends no restored message when Keycast refuses to reactivate the account', async () => {
    const state = emptyManagementState();
    state.suspended.set(PK, suspension('age_review'));
    state.keycast.set(PK, 'suspended');
    state.fail = { keycast_put: true };
    managementFake(state);
    await seedCase('keycast-refused-clear', 'restricted_pending_user_response');
    const send = vi.fn().mockResolvedValue(true);

    const res = await handleUpdateAgeReviewCase(
      new Request('https://api.test/api/age-review/cases/keycast-refused-clear', {
        method: 'PATCH',
        body: JSON.stringify({ state: 'cleared', resolution: 'not_minor' }),
      }),
      'keycast-refused-clear',
      clearEnv(),
      cors,
      undefined,
      undefined,
      async () => send,
    );
    const json = await res.json() as { enforcement: { relay: string; keycast: string; notice: string } };

    expect(res.status).toBe(207);
    expect(json.enforcement.relay).toBe('ok');
    expect(json.enforcement.keycast).toBe('failed');
    expect(json.enforcement.notice).toBe('not_attempted');
    expect(send).not.toHaveBeenCalled();
    expect(state.keycast.get(PK)).toBe('suspended');
  });

  it('sends ACCOUNT_RESTORED when Keycast reactivated the account', async () => {
    const state = emptyManagementState();
    state.suspended.set(PK, suspension('age_review'));
    state.keycast.set(PK, 'suspended');
    managementFake(state);
    await seedCase('keycast-ok-clear', 'restricted_pending_user_response');
    const send = vi.fn().mockResolvedValue(true);

    const res = await handleUpdateAgeReviewCase(
      new Request('https://api.test/api/age-review/cases/keycast-ok-clear', {
        method: 'PATCH',
        body: JSON.stringify({ state: 'cleared', resolution: 'not_minor' }),
      }),
      'keycast-ok-clear',
      clearEnv(),
      cors,
      undefined,
      undefined,
      async () => send,
    );
    const json = await res.json() as { enforcement: { keycast: string; notice: string } };

    expect(json.enforcement.keycast).toBe('ok');
    expect(json.enforcement.notice).toBe('ok');
    expect(send).toHaveBeenCalledExactlyOnceWith(PK, { action: 'ACCOUNT_RESTORED' });
    expect(state.keycast.get(PK)).toBe('active');
  });

  it('sends no restored message when the account is both suspended and banned', async () => {
    const state = emptyManagementState();
    state.suspended.set(PK, suspension('age_review'));
    state.banned.add(PK);
    managementFake(state);
    await seedCase('banned-clear', 'restricted_pending_user_response');
    const send = vi.fn().mockResolvedValue(true);

    const res = await handleUpdateAgeReviewCase(
      new Request('https://api.test/api/age-review/cases/banned-clear', {
        method: 'PATCH',
        body: JSON.stringify({ state: 'cleared', resolution: 'not_minor' }),
      }),
      'banned-clear',
      clearEnv(),
      cors,
      undefined,
      undefined,
      async () => send,
    );
    const json = await res.json() as { enforcement: { relay: string; notice: string } };

    expect(json.enforcement.relay).toBe('ok');
    expect(json.enforcement.notice).toBe('not_attempted');
    expect(send).not.toHaveBeenCalled();
  });

  // Reports can ban an account, and send ACCOUNT_BANNED, while its age case is
  // open; the relay fake, like funnelcake, answers ok to banning it again.
  it('sends no second ban message when Reports had banned the account before the deny', async () => {
    const state = emptyManagementState();
    state.banned.add(PK);
    const fake = managementFake(state);
    await seedCase('prebanned-deny', 'under_moderator_review');
    const send = vi.fn().mockResolvedValue(true);

    const res = await handleUpdateAgeReviewCase(
      new Request('https://api.test/api/age-review/cases/prebanned-deny', {
        method: 'PATCH',
        body: JSON.stringify({ state: 'denied_closed' }),
      }),
      'prebanned-deny',
      clearEnv(),
      cors,
      undefined,
      undefined,
      async () => send,
      { skipBanNotices: false },
    );
    const json = await res.json() as { enforcement: { relay: string; noticeOutcome?: string } };

    expect(fake.rpcCalls.map((c) => c.method)).toContain('banpubkey');
    expect(json.enforcement.relay).toBe('ok');
    expect(json.enforcement.noticeOutcome).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
  });

  it('sends ACCOUNT_BANNED when the deny made the ban', async () => {
    managementFake(emptyManagementState());
    await seedCase('new-ban-deny', 'under_moderator_review');
    const send = vi.fn().mockResolvedValue(true);

    const res = await handleUpdateAgeReviewCase(
      new Request('https://api.test/api/age-review/cases/new-ban-deny', {
        method: 'PATCH',
        body: JSON.stringify({ state: 'denied_closed' }),
      }),
      'new-ban-deny',
      clearEnv(),
      cors,
      undefined,
      undefined,
      async () => send,
      { skipBanNotices: false },
    );
    const json = await res.json() as { enforcement: { noticeOutcome?: string } };

    expect(json.enforcement.noticeOutcome).toBe('sent');
    expect(send).toHaveBeenCalledExactlyOnceWith(PK, { action: 'ACCOUNT_BANNED' });
  });

  it('sends no second ban message when Reports had banned an under-13 account before its deadline close', async () => {
    const state = emptyManagementState();
    state.banned.add(PK);
    const fake = managementFake(state);
    await DB.prepare(
      `INSERT INTO age_review_cases (id, pubkey, state, suspected_age_band, allowed_resolution, deadline_at, clock_paused, version)
       VALUES ('prebanned-expiry', ?, 'restricted_pending_user_response', 'under_13', 'parent_video_or_email', ?, 0, 0)`,
    ).bind(PK, new Date(Date.now() - 60_000).toISOString()).run();
    const send = vi.fn().mockResolvedValue(true);

    await checkAgeReviewDeadlines(clearEnv(), send);

    const closed = await DB.prepare(`SELECT state FROM age_review_cases WHERE id = 'prebanned-expiry'`).first<{ state: string }>();
    expect(closed?.state).toBe('denied_closed');
    expect(fake.rpcCalls.map((c) => c.method)).toContain('banpubkey');
    expect(send).not.toHaveBeenCalled();
  });

  it('sends no restored message and reports notice failed when listsuspendedpubkeys fails', async () => {
    const state = emptyManagementState();
    state.suspended.set(PK, suspension('age_review'));
    state.fail = { listsuspendedpubkeys: true };
    managementFake(state);
    await seedCase('unreadable-clear', 'restricted_pending_user_response');
    const send = vi.fn().mockResolvedValue(true);

    const res = await handleUpdateAgeReviewCase(
      new Request('https://api.test/api/age-review/cases/unreadable-clear', {
        method: 'PATCH',
        body: JSON.stringify({ state: 'cleared', resolution: 'not_minor' }),
      }),
      'unreadable-clear',
      clearEnv(),
      cors,
      undefined,
      undefined,
      async () => send,
      { skipBanNotices: false },
    );
    const json = await res.json() as { enforcement: { relay: string; notice: string } };

    expect(json.enforcement.relay).toBe('ok');
    expect(json.enforcement.notice).toBe('failed');
    expect(send).not.toHaveBeenCalled();
  });
});
