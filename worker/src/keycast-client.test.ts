import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { suspendUser, unsuspendUser, banUser, clearVerifiedMinor, setVerifiedMinor, getUserStatus, createMinorAccount, type KeycastEnv } from './keycast-client';

const VALID_PUBKEY = 'a'.repeat(64);
const ACTOR = 'b'.repeat(64);

function makeEnv(overrides: Partial<KeycastEnv> = {}): KeycastEnv {
  return {
    KEYCAST_URL: 'https://login.test.divine.video',
    KEYCAST_SERVICE_TOKEN: 'test-service-token',
    ...overrides,
  };
}

describe('keycast-client', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    // A failed assertion skips a mockRestore at the end of a test body and would
    // leave its spy (AbortSignal.timeout, console.warn) installed for later tests.
    vi.restoreAllMocks();
  });

  describe('suspendUser', () => {
    it('sends PUT with status suspended and reason', async () => {
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv());
      expect(result).toEqual({ success: true });
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(`https://login.test.divine.video/api/admin/users/${VALID_PUBKEY}/status`);
      expect(opts.method).toBe('PUT');
      expect(JSON.parse(opts.body)).toEqual({ status: 'suspended', reason: 'age_review' });
      expect(opts.headers['Authorization']).toBe('Bearer test-service-token');
      expect(opts.headers['Content-Type']).toBe('application/json');
    });

    it('sends reason "moderation" for general moderation suspends', async () => {
      const result = await suspendUser(VALID_PUBKEY, 'moderation', makeEnv());
      expect(result).toEqual({ success: true });
      const [, opts] = fetchMock.mock.calls[0];
      expect(JSON.parse(opts.body)).toEqual({ status: 'suspended', reason: 'moderation' });
    });

    it('returns success false with status on 4xx', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 404, text: () => Promise.resolve('Not found') });
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv());
      expect(result).toEqual({ success: false, status: 404, error: expect.stringContaining('404') });
    });

    it('returns success false on network error', async () => {
      fetchMock.mockRejectedValue(new Error('Connection refused'));
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv());
      expect(result).toEqual({ success: false, error: expect.stringContaining('Connection refused') });
    });
  });

  describe('clearVerifiedMinor', () => {
    it('classifies a 409 account_unclaimed on DELETE as unclaimed (shared helper behavior)', async () => {
      fetchMock.mockResolvedValue({
        ok: false, status: 409,
        text: () => Promise.resolve('{"error":"account_unclaimed: account has no login credentials"}'),
      });
      const result = await clearVerifiedMinor(VALID_PUBKEY, undefined, 'age_review_denied', makeEnv());
      expect(result).toMatchObject({ success: false, status: 409, unclaimed: true });
    });

    it('sends DELETE to the verified-minor endpoint with actor and reason', async () => {
      const actor = 'b'.repeat(64);
      const result = await clearVerifiedMinor(VALID_PUBKEY, actor, 'age_review_denied', makeEnv());
      expect(result).toEqual({ success: true });
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(
        `https://login.test.divine.video/api/admin/users/${VALID_PUBKEY}/verified-minor?actor=${actor}&reason=age_review_denied`,
      );
      expect(opts.method).toBe('DELETE');
      expect(opts.headers['Authorization']).toBe('Bearer test-service-token');
    });

    it('omits actor and reason when absent (keycast log-only fallback)', async () => {
      const result = await clearVerifiedMinor(VALID_PUBKEY, undefined, undefined, makeEnv());
      expect(result).toEqual({ success: true });
      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe(`https://login.test.divine.video/api/admin/users/${VALID_PUBKEY}/verified-minor`);
    });

    it('drops a malformed actor instead of failing the clear (keycast 400s on it)', async () => {
      const result = await clearVerifiedMinor(VALID_PUBKEY, 'not-a-pubkey', 'age_review_denied', makeEnv());
      expect(result).toEqual({ success: true });
      const [url] = fetchMock.mock.calls[0];
      expect(url).not.toContain('actor=');
      expect(url).toContain('reason=age_review_denied');
    });

    it('returns success false with status on 4xx', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 401, text: () => Promise.resolve('bad token') });
      const result = await clearVerifiedMinor(VALID_PUBKEY, undefined, undefined, makeEnv());
      expect(result).toEqual({ success: false, status: 401, error: expect.stringContaining('401') });
    });

    it('returns success false on network error without throwing', async () => {
      fetchMock.mockRejectedValue(new Error('Connection refused'));
      const result = await clearVerifiedMinor(VALID_PUBKEY, undefined, undefined, makeEnv());
      expect(result).toEqual({ success: false, error: expect.stringContaining('Connection refused') });
    });

    it('rejects an invalid target pubkey without calling keycast', async () => {
      const result = await clearVerifiedMinor('nope', undefined, undefined, makeEnv());
      expect(result.success).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reports not configured when env is missing', async () => {
      const result = await clearVerifiedMinor(VALID_PUBKEY, undefined, undefined, makeEnv({ KEYCAST_URL: undefined }));
      expect(result).toEqual({ success: false, error: 'not configured' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('setVerifiedMinor', () => {
    it('sends PUT to the verified-minor endpoint with actor and reason', async () => {
      const actor = 'b'.repeat(64);
      const result = await setVerifiedMinor(VALID_PUBKEY, actor, 'age_review_approved', makeEnv());
      expect(result).toEqual({ success: true });
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe(
        `https://login.test.divine.video/api/admin/users/${VALID_PUBKEY}/verified-minor?actor=${actor}&reason=age_review_approved`,
      );
      expect(opts.method).toBe('PUT');
      expect(opts.headers['Authorization']).toBe('Bearer test-service-token');
    });

    it("reports keycast's own user-not-found as notFound (self-custody)", async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 404, text: () => Promise.resolve('{"error":"user not found"}') });
      const result = await setVerifiedMinor(VALID_PUBKEY, undefined, 'age_review_approved', makeEnv());
      expect(result).toMatchObject({ success: false, status: 404, notFound: true });
    });

    it('treats a 404 without keycast\'s body (route not deployed) as a failure, not notFound', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 404, text: () => Promise.resolve('Not Found') });
      const result = await setVerifiedMinor(VALID_PUBKEY, undefined, 'age_review_approved', makeEnv());
      expect(result.success).toBe(false);
      expect(result.notFound).toBeUndefined();
      expect(result.unclaimed).toBeUndefined();
    });

    it('reports a 409 account_unclaimed refusal as unclaimed', async () => {
      fetchMock.mockResolvedValue({
        ok: false, status: 409,
        text: () => Promise.resolve('{"error":"account_unclaimed: account has no login credentials"}'),
      });
      const result = await setVerifiedMinor(VALID_PUBKEY, undefined, 'age_review_approved', makeEnv());
      expect(result).toMatchObject({ success: false, status: 409, unclaimed: true });
    });

    it('does not treat an unrelated 409 as unclaimed', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 409, text: () => Promise.resolve('{"error":"conflict"}') });
      const result = await setVerifiedMinor(VALID_PUBKEY, undefined, 'age_review_approved', makeEnv());
      expect(result.unclaimed).toBeUndefined();
    });

    it('does not treat an account_unclaimed body on a non-409 status as unclaimed', async () => {
      fetchMock.mockResolvedValue({
        ok: false, status: 500,
        text: () => Promise.resolve('{"error":"account_unclaimed: account has no login credentials"}'),
      });
      const result = await setVerifiedMinor(VALID_PUBKEY, undefined, 'age_review_approved', makeEnv());
      expect(result.success).toBe(false);
      expect(result.status).toBe(500);
      expect(result.unclaimed).toBeUndefined();
    });

    it('refuses a malformed pubkey without calling keycast', async () => {
      const result = await setVerifiedMinor('nope', undefined, 'age_review_approved', makeEnv());
      expect(result).toEqual({ success: false, error: 'invalid pubkey: must be 64 hex chars' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('unsuspendUser', () => {
    it('sends PUT with status active and no reason', async () => {
      const result = await unsuspendUser(VALID_PUBKEY, makeEnv());
      expect(result).toEqual({ success: true });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).toEqual({ status: 'active' });
      expect(body.reason).toBeUndefined();
    });
  });

  describe('expected_status (conditional status write)', () => {
    it('sends expected_status only when asked', async () => {
      await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, { expectedStatus: 'suspended' });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ status: 'active', expected_status: 'suspended' });
    });

    it('unsuspendUser without opts sends no expected_status', async () => {
      await unsuspendUser(VALID_PUBKEY, makeEnv(), ACTOR);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect('expected_status' in body).toBe(false);
      await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, {});
      expect('expected_status' in JSON.parse(fetchMock.mock.calls[1][1].body)).toBe(false);
    });

    it('a 409 status_mismatch is a conflict', async () => {
      const text = '{"error":"status_mismatch: account status is not the expected_status"}';
      fetchMock.mockResolvedValue({ ok: false, status: 409, text: () => Promise.resolve(text) });
      const result = await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, { expectedStatus: 'suspended' });
      expect(result).toEqual({ success: false, status: 409, conflict: true, error: `409: ${text}` });
    });

    it('a bare 409, or a 409 account_unclaimed, on the status write is not a conflict', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 409, text: () => Promise.resolve('Conflict') });
      const bare = await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, { expectedStatus: 'suspended' });
      expect(bare.conflict).toBeUndefined();
      expect(bare.success).toBe(false);
      fetchMock.mockResolvedValue({ ok: false, status: 409, text: () => Promise.resolve('{"error":"account_unclaimed: no credentials"}') });
      const unclaimed = await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, { expectedStatus: 'suspended' });
      expect(unclaimed.conflict).toBeUndefined();
      expect(unclaimed.success).toBe(false);
    });

    it('sends expected_status_version with expected_status when it has one', async () => {
      await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, { expectedStatus: 'suspended', expectedVersion: 7 });
      expect(fetchMock.mock.calls[0][1].body).toBe('{"status":"active","expected_status":"suspended","expected_status_version":7}');
    });

    it('sends expected_status_version 0 (a never-written account starts at 0)', async () => {
      await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, { expectedStatus: 'suspended', expectedVersion: 0 });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).expected_status_version).toBe(0);
    });

    it('sends no expected_status_version for a null version or no opts (old Keycast, moderator lifts)', async () => {
      await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, { expectedStatus: 'suspended', expectedVersion: null });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ status: 'active', expected_status: 'suspended' });
      await unsuspendUser(VALID_PUBKEY, makeEnv(), ACTOR);
      expect('expected_status_version' in JSON.parse(fetchMock.mock.calls[1][1].body)).toBe(false);
    });

    it('a 409 for a moved status version is a conflict', async () => {
      const text = '{"error":"status_mismatch: expected_status or expected_status_version does not match the account"}';
      fetchMock.mockResolvedValue({ ok: false, status: 409, text: () => Promise.resolve(text) });
      const result = await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, { expectedStatus: 'suspended', expectedVersion: 7 });
      expect(result).toEqual({ success: false, status: 409, conflict: true, error: `409: ${text}` });
    });

    it('a status_mismatch body on a non-409 answer is not a conflict', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 500, text: () => Promise.resolve('{"error":"status_mismatch: x"}') });
      const result = await unsuspendUser(VALID_PUBKEY, makeEnv(), undefined, { expectedStatus: 'suspended' });
      expect(result.conflict).toBeUndefined();
    });
  });

  describe('banUser', () => {
    it('sends PUT with status banned and reason', async () => {
      const result = await banUser(VALID_PUBKEY, 'age_review_expired', makeEnv());
      expect(result).toEqual({ success: true });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).toEqual({ status: 'banned', reason: 'age_review_expired' });
    });
  });

  // Contract for the durable status-change audit (keycast#295 / keycast#279):
  // keycast-client can attach a moderator actor so keycast writes an
  // admin_audit_events row. Mirrors clearVerifiedMinor's actor guard, but the
  // actor rides the JSON body. Wired to the interactive age-review path by #178.
  describe('actor attribution on status changes', () => {

    it('suspendUser includes a valid actor in the body', async () => {
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv(), ACTOR);
      expect(result).toEqual({ success: true });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).toEqual({ status: 'suspended', reason: 'age_review', actor: ACTOR });
    });

    it('banUser includes a valid actor in the body', async () => {
      await banUser(VALID_PUBKEY, 'age_review_denied', makeEnv(), ACTOR);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).toEqual({ status: 'banned', reason: 'age_review_denied', actor: ACTOR });
    });

    it('unsuspendUser includes a valid actor in the body', async () => {
      await unsuspendUser(VALID_PUBKEY, makeEnv(), ACTOR);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).toEqual({ status: 'active', actor: ACTOR });
    });

    it('drops a malformed actor instead of failing the status change (keycast 400s on it)', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv(), 'not-a-pubkey');
      expect(result).toEqual({ success: true });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).toEqual({ status: 'suspended', reason: 'age_review' });
      expect(body.actor).toBeUndefined();
      // The drop must leave an observability trail (the audit silently
      // degrading to log-only should be findable in the worker logs)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('dropping malformed actor'));
      warnSpy.mockRestore();
    });

    it('omits actor when none is supplied (keycast log-only fallback)', async () => {
      await banUser(VALID_PUBKEY, 'moderation', makeEnv());
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).toEqual({ status: 'banned', reason: 'moderation' });
      expect(body.actor).toBeUndefined();
    });

    it('drops an uppercase-hex actor (Nostr pubkeys are canonical lowercase; keycast log-only fallback)', async () => {
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv(), 'A'.repeat(64));
      expect(result).toEqual({ success: true });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).toEqual({ status: 'suspended', reason: 'age_review' });
      expect(body.actor).toBeUndefined();
    });

    it('drops a wrong-length actor on the ban leg (63 hex chars)', async () => {
      const result = await banUser(VALID_PUBKEY, 'age_review_denied', makeEnv(), 'a'.repeat(63));
      expect(result).toEqual({ success: true });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).toEqual({ status: 'banned', reason: 'age_review_denied' });
      expect(body.actor).toBeUndefined();
    });
  });

  describe('config validation', () => {
    it('returns not configured when KEYCAST_URL is missing', async () => {
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv({ KEYCAST_URL: undefined }));
      expect(result).toEqual({ success: false, error: 'not configured' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns not configured when KEYCAST_SERVICE_TOKEN is missing', async () => {
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv({ KEYCAST_SERVICE_TOKEN: undefined }));
      expect(result).toEqual({ success: false, error: 'not configured' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves SecretStoreSecret binding for token', async () => {
      const env = makeEnv({ KEYCAST_SERVICE_TOKEN: { get: () => Promise.resolve('secret-from-store') } });
      await suspendUser(VALID_PUBKEY, 'age_review', env);
      expect(fetchMock.mock.calls[0][1].headers['Authorization']).toBe('Bearer secret-from-store');
    });

    it('returns not configured when SecretStoreSecret resolves to empty string', async () => {
      const env = makeEnv({ KEYCAST_SERVICE_TOKEN: { get: () => Promise.resolve('') } });
      const result = await suspendUser(VALID_PUBKEY, 'age_review', env);
      expect(result).toEqual({ success: false, error: 'not configured' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('pubkey validation', () => {
    it('rejects pubkey shorter than 64 hex chars', async () => {
      const result = await suspendUser('abc123', 'age_review', makeEnv());
      expect(result).toEqual({ success: false, error: expect.stringContaining('pubkey') });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects pubkey with non-hex characters', async () => {
      const result = await suspendUser('g'.repeat(64), 'age_review', makeEnv());
      expect(result).toEqual({ success: false, error: expect.stringContaining('pubkey') });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // A pubkey with no keycast record is a self-custody account: there is no
  // Keycast account to suspend, which is not the same as a failed suspend. The
  // status legs must report that distinctly so age-review enforcement does not
  // read "nothing to do here" as "enforcement broke" (issue #191).
  describe('status legs on an account keycast does not know', () => {
    const NOT_FOUND_BODY = JSON.stringify({ error: 'user not found' });

    function mockNotFound(body = NOT_FOUND_BODY) {
      fetchMock.mockResolvedValue({ ok: false, status: 404, text: () => Promise.resolve(body) });
    }

    it('flags suspendUser not-found rather than a bare failure', async () => {
      mockNotFound();
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv());
      expect(result.success).toBe(false);
      expect(result.notFound).toBe(true);
      expect(result.status).toBe(404);
    });

    it('flags banUser not-found', async () => {
      mockNotFound();
      const result = await banUser(VALID_PUBKEY, 'age_review_denied', makeEnv());
      expect(result.notFound).toBe(true);
    });

    it('flags unsuspendUser not-found', async () => {
      mockNotFound();
      const result = await unsuspendUser(VALID_PUBKEY, makeEnv());
      expect(result.notFound).toBe(true);
    });

    it('accepts keycast\'s capitalised and bare-text not-found bodies', async () => {
      for (const body of [JSON.stringify({ error: 'User not found' }), 'user not found']) {
        mockNotFound(body);
        const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv());
        expect(result.notFound, `body: ${body}`).toBe(true);
      }
    });

    // The discriminator that keeps this from swallowing real breakage: a 404
    // from a bad route or a misconfigured gateway is an outage, not a
    // self-custody account, and must stay a plain failure.
    it('leaves an unrecognised 404 a plain failure', async () => {
      mockNotFound('<html>404 Not Found</html>');
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv());
      expect(result.success).toBe(false);
      expect(result.notFound).toBeUndefined();
    });

    // Callers outside the enforcement legs only log `error`. Dropping it here
    // turned their log lines into "failed: undefined" -- a worse diagnostic than
    // before this change existed.
    it('keeps error populated alongside the flag', async () => {
      mockNotFound();
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv());
      expect(result.notFound).toBe(true);
      expect(result.error).toContain('404');
    });

    it('flags the verified_minor clear not-found (the deny path hits the same 404)', async () => {
      mockNotFound();
      const result = await clearVerifiedMinor(VALID_PUBKEY, undefined, 'age_review_denied', makeEnv());
      expect(result.success).toBe(false);
      expect(result.notFound).toBe(true);
    });

    it('leaves an unrecognised 404 on the verified_minor clear a plain failure', async () => {
      mockNotFound('<html>404 Not Found</html>');
      const result = await clearVerifiedMinor(VALID_PUBKEY, undefined, 'age_review_denied', makeEnv());
      expect(result.notFound).toBeUndefined();
    });

    it('leaves a 500 carrying not-found text a plain failure', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 500, text: () => Promise.resolve(NOT_FOUND_BODY) });
      const result = await suspendUser(VALID_PUBKEY, 'age_review', makeEnv());
      expect(result.notFound).toBeUndefined();
    });
  });

  describe('getUserStatus', () => {
    it('bounds the lookup with the timeout its caller asks for', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active' }),
      });
      await getUserStatus(VALID_PUBKEY, makeEnv(), { timeoutMs: 5000 });
      expect(timeout).toHaveBeenCalledWith(5000);
      expect(fetchMock.mock.calls[0][1].signal).toBe(timeout.mock.results[0].value);
    });

    it('sets no timeout unless asked, so callers that must wait for an answer still do', async () => {
      // ReportWatcher's approved-minor fallback reads a lookup failure as "not an
      // approved minor"; a timeout there could open a deadline case on a protected minor.
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active' }),
      });
      await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(fetchMock.mock.calls[0][1].signal).toBeUndefined();
    });

    it('returns unavailable, and logs it, when the lookup times out', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchMock.mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      const result = await getUserStatus(VALID_PUBKEY, makeEnv(), { timeoutMs: 5000 });
      expect(result.success).toBe(false);
      expect(result.notFound).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    });

    it('returns verified_minor true only for boolean true', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active', verified_minor: true }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.success).toBe(true);
      expect(result.verified_minor).toBe(true);
    });

    // Keycast's email_unconfirmed field may not be deployed yet: only an explicit
    // boolean passes through; anything else reads as unknown (undefined).
    it('passes email_unconfirmed true through', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active', email_unconfirmed: true }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.email_unconfirmed).toBe(true);
    });

    it('passes email_unconfirmed false through', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active', email_unconfirmed: false }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.email_unconfirmed).toBe(false);
    });

    // Keycast's status_version may not be deployed yet: only a safe integer is
    // carried; anything else reads as absent so the timer falls back to the
    // status-only precondition.
    it('carries an integer status_version', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'suspended', status_version: 7 }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.status_version).toBe(7);
    });

    it.each([
      ['absent', undefined],
      ['a string', '7'],
      ['a float', 7.5],
      ['beyond a safe integer', 2 ** 53],
      ['null', null],
    ])('treats a status_version that is %s as absent', async (_label, value) => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'suspended', ...(value !== undefined ? { status_version: value } : {}) }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.success).toBe(true);
      expect('status_version' in result).toBe(false);
    });

    it('leaves email_unconfirmed undefined when Keycast does not send it', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active' }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.success).toBe(true);
      expect(result.email_unconfirmed).toBeUndefined();
    });

    it.each([['string "true"', 'true'], ['number 1', 1], ['null', null]])(
      'does not read %s as email_unconfirmed', async (_label, value) => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active', email_unconfirmed: value }),
        });
        const result = await getUserStatus(VALID_PUBKEY, makeEnv());
        expect(result.email_unconfirmed).toBeUndefined();
      },
    );

    it('returns verified_minor false for string "true"', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active', verified_minor: 'true' }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.verified_minor).toBe(false);
    });

    it('returns verified_minor false for string "false"', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active', verified_minor: 'false' }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.verified_minor).toBe(false);
    });

    it('returns verified_minor false for numeric 1', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active', verified_minor: 1 }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.verified_minor).toBe(false);
    });

    it('returns verified_minor false when field is missing', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active' }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.verified_minor).toBe(false);
    });

    it('returns verified_minor false for null', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, status: 'active', verified_minor: null }),
      });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.verified_minor).toBe(false);
    });

    it('returns error on non-OK response', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 500, text: () => Promise.resolve('Server error') });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.success).toBe(false);
      expect(result.error).toContain('500');
      // A generic failure is NOT not-found.
      expect(result.notFound).toBeFalsy();
    });

    it('returns notFound on a keycast 404 (self-custody), not a generic error', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 404, text: () => Promise.resolve('User not found') });
      const result = await getUserStatus(VALID_PUBKEY, makeEnv());
      expect(result.success).toBe(false);
      expect(result.notFound).toBe(true);
    });

    it('does not return notFound for an unrecognized 404 body', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchMock.mockResolvedValue({ ok: false, status: 404, text: () => Promise.resolve('<h1>Not Found</h1>') });

      const result = await getUserStatus(VALID_PUBKEY, makeEnv());

      expect(result.success).toBe(false);
      expect(result.notFound).toBeFalsy();
      expect(result.error).toContain('404');
      expect(warnSpy).toHaveBeenCalledWith(
        'Keycast status endpoint returned an unrecognized 404 body',
        { body: '<h1>Not Found</h1>' },
      );
      warnSpy.mockRestore();
    });
  });

  describe('createMinorAccount', () => {
    it('sends POST with username and returns pubkey and claim_url', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          pubkey: VALID_PUBKEY,
          claim_url: 'https://login.test/claim/abc',
          expires_at: '2026-06-15T00:00:00Z',
        }),
      });
      const result = await createMinorAccount('testuser', undefined, makeEnv());
      expect(result.success).toBe(true);
      expect(result.pubkey).toBe(VALID_PUBKEY);
      expect(result.claim_url).toBe('https://login.test/claim/abc');
      expect(result.expires_at).toBe('2026-06-15T00:00:00Z');

      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toBe('https://login.test.divine.video/api/admin/create-minor-account');
      expect(opts.method).toBe('POST');
      expect(JSON.parse(opts.body)).toEqual({ username: 'testuser' });
    });

    it('includes display_name when provided', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ pubkey: VALID_PUBKEY, claim_url: 'https://x' }),
      });
      await createMinorAccount('testuser', 'Test User', makeEnv());
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        username: 'testuser',
        display_name: 'Test User',
      });
    });

    // PR #430. Keycast's operation path answers 201 with replayed:false only
    // when it just created the account; every other success is an account
    // that already existed. Both signals must agree, so anything else (a
    // contradiction, a missing field) reads as "already existed".
    describe('created', () => {
      const body = (replayed?: boolean) => ({
        pubkey: VALID_PUBKEY, claim_url: 'https://login.test/claim/abc', expires_at: '2026-06-15T00:00:00Z',
        account_state: 'unclaimed', ...(replayed === undefined ? {} : { replayed }),
      });
      it.each([
        ['201 with replayed false is a fresh create', 201, false, true],
        ['200 with replayed true already existed', 200, true, false],
        ['201 contradicted by replayed true already existed', 201, true, false],
        ['200 contradicted by replayed false already existed', 200, false, false],
        ['201 without a replayed field already existed', 201, undefined, false],
      ])('%s', async (_label, status, replayed, created) => {
        fetchMock.mockResolvedValue({ ok: true, status, json: () => Promise.resolve(body(replayed as boolean | undefined)) });
        const result = await createMinorAccount('testuser', undefined, makeEnv(), '11111111-1111-4111-8111-111111111111');
        expect(result.success).toBe(true);
        expect(result.created).toBe(created);
      });
    });

    it('returns error on non-OK response', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 409, text: () => Promise.resolve('Username taken') });
      const result = await createMinorAccount('taken', undefined, makeEnv());
      expect(result.success).toBe(false);
      expect(result.error).toContain('409');
    });

    it('returns error on network failure', async () => {
      fetchMock.mockRejectedValue(new Error('DNS lookup failed'));
      const result = await createMinorAccount('testuser', undefined, makeEnv());
      expect(result.success).toBe(false);
      expect(result.error).toContain('DNS lookup failed');
    });

    it('returns not configured when env is missing', async () => {
      const result = await createMinorAccount('testuser', undefined, makeEnv({ KEYCAST_URL: undefined }));
      expect(result.success).toBe(false);
      expect(result.error).toBe('not configured');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
