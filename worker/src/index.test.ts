import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import worker, { buildModerationServiceHeaders, CASE_NOTICE_ANSWER_WITHIN_MS, caseNoticeSender, moderationNoticeOutcome, notifyAccountState, notifyModerationService } from './index';
import { LABEL_PAGE_SIZE } from './resolution-labels';
import { RELAY_WALK_PAGE_TIMEOUT_MS } from './relay-profile';
import * as ageReview from './age-review';
import * as accountStatus from './account-status';
import * as retention from './retention';
import * as timedSuspensions from './timed-suspensions';
import * as today from './today';
import * as reportCleanup from './report-cleanup';
import * as labelIndex from './resolution-label-index';
import { __clearModeratorLoginCache } from './moderator-identity';
import { relayFake } from './test-helpers/relay-fake';

const env = {
  ALLOWED_ORIGINS: 'https://app.divine.video,https://*.openvine-app.pages.dev',
  RELAY_URL: 'wss://relay.divine.video',
} as never;

const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
// The key resolution labels must be signed by (the worker's own).
const TEST_PUBKEY = getPublicKey(nip19.decode(TEST_NSEC).data as Uint8Array);

const ctx = {} as ExecutionContext;

describe('account-status route', () => {
  afterEach(() => vi.restoreAllMocks());

  // The handler only prepares the schema if the route hands it a preparer; its
  // own tests call it directly, so only this pins the wiring. Without it the first
  // read on a fresh database reports every account as status unavailable.
  it('hands the handler the schema bootstrap', async () => {
    const handler = vi.spyOn(accountStatus, 'handleAccountStatus')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const pubkey = 'a'.repeat(64);

    await worker.fetch(new Request(`https://worker.test/api/account-status/${pubkey}`, {
      headers: { 'X-Admin-Key': 'test-admin-key' },
    }), { ALLOWED_ORIGINS: 'https://app.divine.video', ADMIN_API_KEY: 'test-admin-key' } as never, ctx);

    expect(handler).toHaveBeenCalledWith(pubkey, expect.anything(), expect.anything(), expect.any(Function));
  });

  it('catches a rejected handler in the router and returns JSON 500 with CORS headers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(accountStatus, 'handleAccountStatus')
      .mockRejectedValue(new Error('unexpected failure'));
    const pubkey = 'a'.repeat(64);

    const response = await worker.fetch(new Request(`https://worker.test/api/account-status/${pubkey}`, {
      headers: {
        Origin: 'https://app.divine.video',
        'X-Admin-Key': 'test-admin-key',
      },
    }), { ALLOWED_ORIGINS: 'https://app.divine.video', ADMIN_API_KEY: 'test-admin-key' } as never, ctx);

    expect(response.status).toBe(500);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.divine.video');
    expect(await response.json()).toEqual({ success: false, error: 'Internal error' });
  });
});

describe('age-review search route', () => {
  afterEach(() => vi.restoreAllMocks());
  const adminEnv = { ALLOWED_ORIGINS: 'https://app.divine.video', ADMIN_API_KEY: 'test-admin-key' } as never;

  const searchRequest = (headers?: HeadersInit) => new Request('https://worker.test/api/age-review/search', {
    method: 'POST',
    body: JSON.stringify({ q: 'skater' }),
    headers,
  });

  it('dispatches POST /api/age-review/search to the search handler', async () => {
    const handler = vi.spyOn(ageReview, 'handleSearchAgeReviewCases')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const res = await worker.fetch(searchRequest({ 'X-Admin-Key': 'test-admin-key' }), adminEnv, ctx);
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await handler.mock.calls[0][0].json()).toEqual({ q: 'skater' });
  });

  it('sits behind the admin gate', async () => {
    const handler = vi.spyOn(ageReview, 'handleSearchAgeReviewCases');
    const res = await worker.fetch(searchRequest(), adminEnv, ctx);
    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('age-review update lifetime', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns the router JSON error with CORS when a case update rejects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(ageReview, 'handleUpdateAgeReviewCase').mockRejectedValue(new Error('unexpected failure'));
    const origin = 'https://app.divine.video';
    const response = await worker.fetch(new Request('https://worker.test/api/age-review/cases/test-case', {
      method: 'PATCH',
      headers: { Origin: origin, 'X-Admin-Key': 'test-admin-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'cleared' }),
    }), { ALLOWED_ORIGINS: origin, ADMIN_API_KEY: 'test-admin-key' } as never,
    { waitUntil: vi.fn() } as unknown as ExecutionContext);

    expect(response.status).toBe(500);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    expect(await response.json()).toEqual({ success: false, error: 'Internal error' });
  });

  it('keeps pending enforcement alive while still awaiting its response', async () => {
    let finish!: (response: Response) => void;
    const enforcement = new Promise<Response>(resolve => { finish = resolve; });
    vi.spyOn(ageReview, 'handleUpdateAgeReviewCase').mockReturnValue(enforcement);
    const waitUntil = vi.fn();
    const pending = worker.fetch(new Request('https://worker.test/api/age-review/cases/test-case', {
      method: 'PATCH',
      headers: { 'X-Admin-Key': 'test-admin-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'denied' }),
    }), { ALLOWED_ORIGINS: 'https://app.divine.video', ADMIN_API_KEY: 'test-admin-key' } as never,
    { waitUntil } as unknown as ExecutionContext);

    await vi.waitFor(() => expect(waitUntil).toHaveBeenCalledTimes(1));
    let keptAliveFinished = false;
    const keptAlive = waitUntil.mock.calls[0][0].then(() => { keptAliveFinished = true; });
    await Promise.resolve();
    expect(keptAliveFinished).toBe(false);

    const response = new Response(JSON.stringify({ success: true }), { status: 200 });
    finish(response);
    expect(await pending).toBe(response);
    await keptAlive;
    expect(keptAliveFinished).toBe(true);
  });

  it('hands the update a restriction-message sender that sends the suspension notice through moderation-service', async () => {
    const update = vi.spyOn(ageReview, 'handleUpdateAgeReviewCase')
      .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    const notify = vi.fn(async (_req: Request) => new Response(JSON.stringify({ success: true, dm_sent: true, suspension_message: true }), { status: 200 }));
    await worker.fetch(new Request('https://worker.test/api/age-review/cases/test-case', {
      method: 'PATCH',
      headers: { 'X-Admin-Key': 'test-admin-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'restricted_pending_user_response' }),
    }), {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
      SERVICE_API_TOKEN: 'test-token',
      MODERATION_API: { fetch: notify },
    } as never, { waitUntil: vi.fn() } as unknown as ExecutionContext);

    const prepare = update.mock.calls[0][5];
    expect(prepare).toBeTypeOf('function');
    const send = await prepare!();
    const suspension = { reason: 'other' as const, note: 'We got a report that you may be under 16.' };
    expect(await send('a'.repeat(64), suspension)).toBe(true);
    const req = notify.mock.calls[0][0];
    expect(req.url).toBe('https://moderation-api.divine.video/api/v1/notify');
    expect(await req.json()).toEqual({
      recipientPubkey: 'a'.repeat(64),
      action: 'ACCOUNT_SUSPENDED',
      reason: 'Account restricted for age review',
      suspension,
    });
  });

  // A send still going after the moderator's budget must not cost them the
  // decision's response: the sender answers 'pending' and keeps the send alive,
  // which records it in the account's message history when it ends.
  it("hands the update a sender that answers 'pending' for a send that stalls, and keeps it alive", async () => {
    const update = vi.spyOn(ageReview, 'handleUpdateAgeReviewCase')
      .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    const waitUntil = vi.fn();
    await worker.fetch(new Request('https://worker.test/api/age-review/cases/test-case', {
      method: 'PATCH',
      headers: { 'X-Admin-Key': 'test-admin-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'cleared' }),
    }), {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
      SERVICE_API_TOKEN: 'test-token',
      MODERATION_API: { fetch: () => new Promise<Response>(() => {}) },
    } as never, { waitUntil } as unknown as ExecutionContext);
    expect(update.mock.calls[0][7]).toMatchObject({ skipBanNotices: true });
    const send = await update.mock.calls[0][6]!();
    waitUntil.mockClear();
    vi.useFakeTimers();
    try {
      const answer = send('a'.repeat(64), { action: 'ACCOUNT_RESTORED' });
      await vi.advanceTimersByTimeAsync(CASE_NOTICE_ANSWER_WITHIN_MS);
      expect(await answer).toBe('pending');
      expect(waitUntil).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('caseNoticeSender', () => {
  const env = { MODERATION_ADMIN_URL: 'https://moderation-api.divine.video', SERVICE_API_TOKEN: 'test-token' };
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['ACCOUNT_RESTORED', 'Age review cleared'],
    ['ACCOUNT_BANNED', 'Age review denied'],
  ] as const)('sends %s with no note, and counts it as sent', async (action, reason) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: true, dm_sent: true }), { status: 200 }));
    const send = caseNoticeSender(env as never, 'moderator', () => {});
    expect(await send('a'.repeat(64), { action })).toBe(true);
    const req = fetchSpy.mock.calls[0][0] as Request;
    expect(await req.json()).toEqual({ recipientPubkey: 'a'.repeat(64), action, reason });
  });

  // The deadline job's sender: a message that hangs gives up after its limit, and
  // is recorded as the timer's, unconfirmed, since it may still have gone out.
  it('gives up on a hung message after its time limit and records it as the timer\'s, unconfirmed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
    const binds: unknown[][] = [];
    const DB = { prepare: () => ({ bind: (...b: unknown[]) => { binds.push(b); return { run: async () => ({}) }; } }) };
    const send = caseNoticeSender({ ...env, DB } as never, 'timer', () => {}, { timeoutMs: 20 });
    await expect(send('a'.repeat(64), { action: 'ACCOUNT_BANNED' })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(binds).toHaveLength(1);
    expect(binds[0]).toEqual(['a'.repeat(64), 'ACCOUNT_BANNED', 'timer', null, 'unconfirmed', expect.any(String), expect.any(String)]);
  });

  it('records a stalled moderator attempt before the background lifetime ends', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
      const binds: unknown[][] = [];
      const DB = { prepare: () => ({ bind: (...b: unknown[]) => { binds.push(b); return { run: async () => ({}) }; } }) };
      const send = caseNoticeSender({ ...env, DB } as never, 'moderator', () => {}, { answerWithinMs: 20 });
      const answer = send('a'.repeat(64), { action: 'ACCOUNT_RESTORED' });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(await answer).toBe('pending');
      expect(binds[0]?.[4]).toBe('unconfirmed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('records an unconfirmed restriction when the required note is absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: true, dm_sent: true }));
    const binds: unknown[][] = [];
    const DB = { prepare: () => ({ bind: (...b: unknown[]) => { binds.push(b); return { run: async () => ({}) }; } }) };
    const send = caseNoticeSender({ ...env, DB } as never, 'moderator', () => {});
    expect(await send('a'.repeat(64), { action: 'ACCOUNT_SUSPENDED', suspension: { reason: 'other', note: 'Instructions' } })).toBe(false);
    expect(binds[0]?.[4]).toBe('unconfirmed');
  });

  // The moderator's sender: a send still going after its budget is left to finish
  // on its own, kept alive, and recorded as it ends.
  it("answers 'pending' for a send still going after its budget, then records it when it ends", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let answer!: (r: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    const binds: unknown[][] = [];
    const DB = { prepare: () => ({ bind: (...b: unknown[]) => { binds.push(b); return { run: async () => ({}) }; } }) };
    const kept: Promise<unknown>[] = [];
    const send = caseNoticeSender({ ...env, DB } as never, 'moderator', (p) => { kept.push(p); }, { answerWithinMs: 20 });
    expect(await send('a'.repeat(64), { action: 'ACCOUNT_RESTORED' })).toBe('pending');
    expect(kept).toHaveLength(1);
    expect(binds).toHaveLength(0);
    answer(new Response(JSON.stringify({ success: true, dm_sent: true }), { status: 200 }));
    await kept[0];
    expect(binds).toHaveLength(1);
    expect(binds[0]).toEqual(['a'.repeat(64), 'ACCOUNT_RESTORED', 'moderator', null, 'sent', expect.any(String), expect.any(String)]);
  });
});

function makeModerateMediaEnv(serviceApiToken: string | { get: () => Promise<string> }) {
  return {
    ALLOWED_ORIGINS: 'https://app.divine.video',
    RELAY_URL: 'wss://relay.divine.video',
    ADMIN_API_KEY: 'test-admin-key',
    MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
    SERVICE_API_TOKEN: serviceApiToken,
    MODERATION_API: {
      fetch: vi.fn(async () => {
        return new Response(JSON.stringify({ success: true, sha256: 'abc123', action: 'AGE_RESTRICTED' }), { status: 200 });
      }),
    },
  } as never;
}

function makeRelayRpcEnv(serviceApiToken: string | { get: () => Promise<string> }) {
  return {
    ALLOWED_ORIGINS: 'https://app.divine.video',
    RELAY_URL: 'wss://relay.divine.video',
    ADMIN_API_KEY: 'test-admin-key',
    MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
    SERVICE_API_TOKEN: serviceApiToken,
    NOSTR_NSEC: TEST_NSEC,
  } as never;
}

describe('relay manager cors', () => {
  it('routes parent-consent through NIP-98 and answers its preflight', async () => {
    const url = 'https://api-relay-prod.divine.video/v1/minor-review-cases/synthetic-check/parent-consent';
    const preflight = await worker.fetch(new Request(url, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.divine.video', 'Access-Control-Request-Method': 'POST' },
    }), env, ctx);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('https://app.divine.video');

    const response = await worker.fetch(new Request(url, { method: 'POST' }), env, ctx);
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('expected: Nostr');
  });

  it('echoes app origin on preflight', async () => {
    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/info', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.divine.video',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Content-Type,Authorization,X-Requested-With',
        },
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.divine.video');
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, PUT, PATCH, DELETE, OPTIONS');
    expect(response.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, Authorization, X-Requested-With, Range, X-Admin-Key, CF-Access-Client-Id, CF-Access-Client-Secret, X-Divine-Login-Token');
    expect(response.headers.get('Access-Control-Max-Age')).toBe('86400');
    expect(response.headers.get('Vary')).toContain('Origin');
  });

  it('does not allow unknown origins', async () => {
    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/info', {
        headers: {
          Origin: 'https://evil.example',
        },
      }),
      env,
      ctx,
    );

    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('echoes preview origin on actual responses', async () => {
    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/info', {
        headers: {
          Origin: 'https://pr-123.openvine-app.pages.dev',
        },
      }),
      env,
      ctx,
    );

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://pr-123.openvine-app.pages.dev');
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, PUT, PATCH, DELETE, OPTIONS');
    expect(response.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, Authorization, X-Requested-With, Range, X-Admin-Key, CF-Access-Client-Id, CF-Access-Client-Secret, X-Divine-Login-Token');
    expect(response.headers.get('Access-Control-Max-Age')).toBe('86400');
    expect(response.headers.get('Vary')).toContain('Origin');
  });
});

// A QUARANTINE: it reaches the upstream call with nothing read first, so only
// the token resolution is under test. (A SAFE or AGE_RESTRICTED meets the
// age-review lift guard first, #335.)
describe('SERVICE_API_TOKEN secrets store resolution', () => {
  it('resolves plain string token', async () => {
    const testEnv = makeModerateMediaEnv('my-secret-token');
    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/moderate-media', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ sha256: 'abc123', action: 'QUARANTINE' }),
      }),
      testEnv,
      ctx,
    );

    expect(response.status).toBe(200);
    const mockFetch = (testEnv as unknown as { MODERATION_API: { fetch: ReturnType<typeof vi.fn> } }).MODERATION_API.fetch;
    const forwardedRequest = mockFetch.mock.calls[0][0] as Request;
    expect(forwardedRequest.headers.get('Authorization')).toBe('Bearer my-secret-token');
  });

  it('resolves Secrets Store binding via .get()', async () => {
    const secretsStoreBinding = { get: vi.fn(async () => 'resolved-secret') };
    const testEnv = makeModerateMediaEnv(secretsStoreBinding);
    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/moderate-media', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ sha256: 'abc123', action: 'QUARANTINE' }),
      }),
      testEnv,
      ctx,
    );

    expect(response.status).toBe(200);
    const mockFetch = (testEnv as unknown as { MODERATION_API: { fetch: ReturnType<typeof vi.fn> } }).MODERATION_API.fetch;
    const forwardedRequest = mockFetch.mock.calls[0][0] as Request;
    expect(forwardedRequest.headers.get('Authorization')).toBe('Bearer resolved-secret');
    expect(secretsStoreBinding.get).toHaveBeenCalledOnce();
  });

  it('returns 500 when Secrets Store binding resolves to null', async () => {
    const secretsStoreBinding = { get: vi.fn(async () => null) };
    const testEnv = makeModerateMediaEnv(secretsStoreBinding as never);
    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/moderate-media', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ sha256: 'abc123', action: 'QUARANTINE' }),
      }),
      testEnv,
      ctx,
    );

    expect(response.status).toBe(500);
    const body = await response.json() as { success: boolean; error: string };
    expect(body.success).toBe(false);
    // The route's own answer, not the top-level catch's.
    expect(body.error).toBe('SERVICE_API_TOKEN binding exists but resolved to empty');
  });
});

describe('buildModerationServiceHeaders', () => {
  it('uses the bearer token when SERVICE_API_TOKEN is a string', async () => {
    expect(await buildModerationServiceHeaders({ SERVICE_API_TOKEN: 'tok' } as never)).toEqual({
      'Content-Type': 'application/json', Authorization: 'Bearer tok',
    });
  });

  it('uses the bearer token when SERVICE_API_TOKEN is a Secrets Store binding', async () => {
    const binding = { get: vi.fn(async () => 'bound-tok') };
    expect(await buildModerationServiceHeaders({ SERVICE_API_TOKEN: binding, CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 's' } as never))
      .toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer bound-tok' });
  });

  it('throws naming SERVICE_API_TOKEN when the binding resolves empty', async () => {
    const binding = { get: vi.fn(async () => null) };
    await expect(buildModerationServiceHeaders({ SERVICE_API_TOKEN: binding } as never)).rejects.toThrow('SERVICE_API_TOKEN');
  });

  it('falls back to the CF Access pair', async () => {
    expect(await buildModerationServiceHeaders({ CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 'secret' } as never)).toEqual({
      'Content-Type': 'application/json', 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 'secret',
    });
  });

  it('answers null with no credentials', async () => {
    expect(await buildModerationServiceHeaders({} as never)).toBeNull();
  });
});

describe('notifyModerationService null token', () => {
  it('logs and swallows null token errors on the non-critical DM path', async () => {
    const nullBinding = { get: vi.fn(async () => null) };
    const testEnv = makeRelayRpcEnv(nullBinding as never);
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ result: true }), { status: 200 })
    );

    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/relay-rpc', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({
          method: 'banpubkey',
          // A real 64-hex pubkey: banpubkey rejects a non-canonical one outright,
          // and this test is about the DM path, not the pubkey format.
          params: ['abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234', 'test reason'],
        }),
      }),
      testEnv,
      testCtx,
    );

    expect(response.status).toBe(200);
    // The DM runs off the response path, so wait for every registered task.
    await Promise.all(waitUntil.mock.calls.map(c => c[0]));
    expect(errorSpy).toHaveBeenCalledWith(
      '[notifyAccountState] DM notification error:',
      expect.objectContaining({
        message: expect.stringContaining('SERVICE_API_TOKEN'),
      }),
    );

    fetchSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

describe('notifyModerationService sent report', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const PK = 'e5'.repeat(32);
  const env = {
    MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
    SERVICE_API_TOKEN: 'test-token',
  } as never;

  function answer(res: Response) {
    return vi.spyOn(globalThis, 'fetch').mockResolvedValue(res);
  }

  it.each([
    ['dm_sent true', new Response(JSON.stringify({ success: true, dm_sent: true }), { status: 200 }), true],
    ['dm_sent false', new Response(JSON.stringify({ success: true, dm_sent: false, reason: 'no relays' }), { status: 200 }), false],
    ['dm_sent missing', new Response(JSON.stringify({ success: true }), { status: 200 }), false],
    // A body that would read as sent, behind a failing status: only the status says no.
    // A real Response would also fail to re-read its consumed body, hiding a missing status check.
    ['a 400', { ok: false, status: 400, text: async () => 'bad', json: async () => ({ dm_sent: true }) } as unknown as Response, false],
    ['non-JSON 200', new Response('<html>ok</html>', { status: 200 }), false],
    // Valid JSON that is not an object: no dm_sent to read, so not a send (and no throw).
    ['JSON null 200', new Response('null', { status: 200 }), false],
  ])('resolves %s', async (_name, res, expected) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    answer(res);
    expect(await notifyModerationService(env, PK, 'ACCOUNT_SUSPENDED', 'r')).toBe(expected);
  });

  it('resolves false when no credentials are configured', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchSpy = answer(new Response('{}', { status: 200 }));
    expect(await notifyModerationService({ MODERATION_ADMIN_URL: 'https://m.example.test' } as never, PK, 'ACCOUNT_SUSPENDED', 'r')).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('with an abort signal', () => {
    it('passes it to the moderation-service binding', async () => {
      const controller = new AbortController();
      const binding = { fetch: vi.fn((_req: Request) => new Promise<Response>(() => {})) };
      void notifyModerationService({ ...(env as object), MODERATION_API: binding } as never, PK, 'ACCOUNT_RESTORED', 'r',
        undefined, undefined, undefined, controller.signal);
      await vi.waitFor(() => expect(binding.fetch).toHaveBeenCalledTimes(1));
      const req = binding.fetch.mock.calls[0][0];
      expect(req.signal.aborted).toBe(false);
      controller.abort();
      expect(req.signal.aborted).toBe(true);
    });

    // A message sent after the caller gave up could reach someone suspended again since.
    it('sends nothing once aborted, even through a binding that ignores the signal', async () => {
      const controller = new AbortController();
      const binding = { fetch: vi.fn(async () => Response.json({ dm_sent: true })) };
      let resolveToken!: (v: string) => void;
      const token = { get: () => new Promise<string>(r => { resolveToken = r; }) };
      const sent = notifyModerationService({ ...(env as object), SERVICE_API_TOKEN: token, MODERATION_API: binding } as never,
        PK, 'ACCOUNT_RESTORED', 'r', undefined, undefined, undefined, controller.signal);
      controller.abort();
      resolveToken('late-token');
      await expect(sent).rejects.toThrow();
      expect(binding.fetch).not.toHaveBeenCalled();
    });
  });

  async function sentBody(end: Parameters<typeof notifyModerationService>[6]) {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchSpy = answer(new Response(JSON.stringify({ dm_sent: true }), { status: 200 }));
    await notifyModerationService(env, PK, 'ACCOUNT_SUSPENSION_CHANGED', 'r', undefined, undefined, end);
    const req = fetchSpy.mock.calls[0][0] as Request;
    return JSON.parse(await req.text()) as Record<string, unknown>;
  }

  it('sends endDateWithdrawn true and no endsAt for END_WITHDRAWN', async () => {
    const body = await sentBody(timedSuspensions.END_WITHDRAWN);
    expect(body.endDateWithdrawn).toBe(true);
    expect(body).not.toHaveProperty('endsAt');
  });

  it('honours a literal withdrawn marker, not only the END_WITHDRAWN constant', async () => {
    const body = await sentBody({ withdrawn: true });
    expect(body.endDateWithdrawn).toBe(true);
    expect(body).not.toHaveProperty('endsAt');
  });

  it('sends endsAt and no endDateWithdrawn for an ISO end', async () => {
    const body = await sentBody('2030-01-01T00:00:00.000Z');
    expect(body.endsAt).toBe('2030-01-01T00:00:00.000Z');
    expect(body).not.toHaveProperty('endDateWithdrawn');
  });
});

// The timer's restored message records what became of it, so it needs more than a boolean:
// 'not_sent' (nothing went out), 'sent' (moderation-service confirmed it), or 'unknown' (it may
// have gone out). Never throws.
describe('moderationNoticeOutcome', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  const PK = 'e5'.repeat(32);
  const env = { MODERATION_ADMIN_URL: 'https://moderation-api.divine.video', SERVICE_API_TOKEN: 'test-token' };
  const answer = (res: Response) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(res);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it.each([
    ['dm_sent true', 'sent', () => json({ success: true, dm_sent: true })],
    // Returned by moderation-service before anything is published: certainly not sent.
    ['dm_sent false, not configured', 'not_sent', () => json({ success: true, dm_sent: false, reason: 'DM sending not configured' })],
    ['dm_sent false, invalid recipient', 'not_sent', () => json({ success: true, dm_sent: false, reason: 'Invalid recipient pubkey' })],
    ['dm_sent false, rate limited', 'not_sent', () => json({ success: true, dm_sent: false, reason: 'Rate limited' })],
    // A relay that stored the message but whose OK was lost counts as a failed publish there, so
    // this may have arrived.
    ['dm_sent false, all relay publishes failed', 'unknown',
      () => json({ success: true, dm_sent: false, reason: 'All relay publishes failed' })],
    ['dm_sent false, an unrecognised reason', 'unknown', () => json({ success: true, dm_sent: false, reason: 'socket hang up' })],
    ['dm_sent false, no reason', 'unknown', () => json({ success: true, dm_sent: false, reason: null })],
    ['a 400', 'not_sent', () => json({ error: 'bad' }, 400)],
    ['a 500', 'unknown', () => json({ error: 'down' }, 500)],
    ['a 502', 'unknown', () => new Response('bad gateway', { status: 502 })],
    ['a 200 without dm_sent', 'unknown', () => json({ success: true })],
    ['a 200 with a non-boolean dm_sent', 'unknown', () => json({ dm_sent: 'true' })],
    ['a non-JSON 200', 'unknown', () => new Response('<html>ok</html>', { status: 200 })],
    ['a JSON null 200', 'unknown', () => new Response('null', { status: 200 })],
  ] as const)('answers %s as %s', async (_name, expected, res) => {
    answer(res());
    expect(await moderationNoticeOutcome(env as never, PK, 'ACCOUNT_RESTORED', 'r')).toBe(expected);
  });

  it('sends the same request notifyModerationService does', async () => {
    const spy = answer(json({ dm_sent: true }));
    await moderationNoticeOutcome(env as never, PK, 'ACCOUNT_RESTORED', 'Timed suspension ended');
    const req = spy.mock.calls[0][0] as Request;
    expect(req.url).toBe('https://moderation-api.divine.video/api/v1/notify');
    expect(req.headers.get('Authorization')).toBe('Bearer test-token');
    expect(await req.json()).toEqual({ recipientPubkey: PK, action: 'ACCOUNT_RESTORED', reason: 'Timed suspension ended' });
  });

  it('a fetch that throws after dispatch is unknown', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network connection lost'));
    expect(await moderationNoticeOutcome(env as never, PK, 'ACCOUNT_RESTORED', 'r')).toBe('unknown');
  });

  it('a moderation-service binding whose fetch rejects is unknown', async () => {
    const binding = { fetch: vi.fn(async () => { throw new Error('binding reset'); }) };
    expect(await moderationNoticeOutcome({ ...env, MODERATION_API: binding } as never, PK, 'ACCOUNT_RESTORED', 'r')).toBe('unknown');
    expect(binding.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no credentials', { MODERATION_ADMIN_URL: 'https://m.example.test' }],
    ['an empty token', { ...env, SERVICE_API_TOKEN: { get: async () => '' } }],
    ['a token lookup that throws', { ...env, SERVICE_API_TOKEN: { get: async () => { throw new Error('store down'); } } }],
    ['no MODERATION_ADMIN_URL', { SERVICE_API_TOKEN: 'test-token' }],
  ])('nothing dispatched (%s) is not_sent', async (_name, e) => {
    const spy = answer(json({ dm_sent: true }));
    expect(await moderationNoticeOutcome(e as never, PK, 'ACCOUNT_RESTORED', 'r')).toBe('not_sent');
    expect(spy).not.toHaveBeenCalled();
  });

  it('aborted before dispatch is not_sent, and nothing is sent', async () => {
    const controller = new AbortController();
    const binding = { fetch: vi.fn(async () => Response.json({ dm_sent: true })) };
    let resolveToken!: (v: string) => void;
    const token = { get: () => new Promise<string>(r => { resolveToken = r; }) };
    const outcome = moderationNoticeOutcome({ ...env, SERVICE_API_TOKEN: token, MODERATION_API: binding } as never,
      PK, 'ACCOUNT_RESTORED', 'r', undefined, controller.signal);
    controller.abort();
    resolveToken('late-token');
    expect(await outcome).toBe('not_sent');
    expect(binding.fetch).not.toHaveBeenCalled();
  });
});

describe('notifyModerationService with a suspension reason and note', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const PK = 'e5'.repeat(32);
  const END = '2030-01-01T00:00:00.000Z';
  const NOTE = 'PRIVATE-NOTE';
  const env = { MODERATION_ADMIN_URL: 'https://moderation.example', SERVICE_API_TOKEN: 'test-token' };
  const message = { reason: 'other', note: NOTE } as const;
  type End = Parameters<typeof notifyModerationService>[6];

  async function send(answers: Response[], end?: End, suspension: Parameters<typeof notifyModerationService>[8] = message) {
    const logged: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logged.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { logged.push(a.join(' ')); errors.push(a.join(' ')); });
    const bodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      bodies.push(await (input as Request).json());
      return answers.shift() ?? Response.json({ dm_sent: true });
    });
    const sent = await notifyModerationService(env as never, PK, 'ACCOUNT_SUSPENDED', 'r', undefined, undefined, end, undefined, suspension);
    expect(logged.join()).not.toContain(NOTE);
    return { sent, bodies, errors, logged };
  }
  const confirmed = () => Response.json({ dm_sent: true, suspension_message: true });
  const refused = () => Response.json({ error: `bad note ${NOTE}` }, { status: 400 });

  it('sends it, and logs no error when moderation-service confirms it', async () => {
    const { sent, bodies, errors } = await send([confirmed()]);
    expect(sent).toBe(true);
    expect(bodies).toEqual([{ recipientPubkey: PK, action: 'ACCOUNT_SUSPENDED', reason: 'r', suspension: message }]);
    expect(errors).toEqual([]);
  });

  it.each([['missing', { dm_sent: true }], ['not true', { dm_sent: true, suspension_message: 'yes' }]])(
    'logs an error when the confirmation is %s, and still counts the send', async (_name, answer) => {
      const { sent, bodies, errors } = await send([Response.json(answer)]);
      expect(sent).toBe(true);
      expect(bodies).toHaveLength(1);
      expect(errors).toEqual([expect.stringContaining('did not confirm')]);
    });

  it('expects no confirmation when there was nothing to confirm', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ dm_sent: true }));
    await notifyModerationService(env as never, PK, 'ACCOUNT_SUSPENDED', 'r');
    expect(errors).not.toHaveBeenCalled();
  });

  it.each<[string, End, Record<string, unknown>]>([
    ['no end', undefined, { action: 'ACCOUNT_SUSPENDED', reason: 'r' }],
    ['an end', END, { action: 'ACCOUNT_SUSPENDED', reason: 'r', endsAt: END }],
    ['a withdrawn end', { withdrawn: true }, { action: 'ACCOUNT_SUSPENSION_CHANGED', reason: 'Suspension end date withdrawn', endDateWithdrawn: true }],
  ])('a 400 is followed by the notice without it, once: %s', async (_name, end, expected) => {
    const { sent, bodies, errors } = await send([refused()], end);
    expect(sent).toBe(true);
    expect(bodies.slice(1)).toEqual([{ recipientPubkey: PK, ...expected }]);
    expect(errors.join()).toContain('without the reason and note');
  });

  it('gives up when the notice without it is refused too', async () => {
    const { sent, bodies } = await send([refused(), Response.json({ error: 'no' }, { status: 400 })]);
    expect(sent).toBe(false);
    expect(bodies).toHaveLength(2);
  });

  // The message may have gone out already.
  it.each([500, 503])('does not send again after a %i, and does not log a body that repeats the note', async status => {
    const { sent, bodies, errors } = await send([new Response(`failed on ${NOTE}`, { status })]);
    expect(sent).toBe(false);
    expect(bodies).toHaveLength(1);
    expect(errors).toEqual([expect.stringContaining(String(status))]);
  });

  it('does not log a reason that repeats the note', async () => {
    await send([Response.json({ dm_sent: false, reason: `could not send ${NOTE}`, suspension_message: true })]);
  });

  it('logs a boolean delivery status even when the service sends an unexpected type', async () => {
    const { sent, logged } = await send([Response.json({ dm_sent: 'unknown', suspension_message: true })]);
    expect(sent).toBe(false);
    expect(logged).toEqual(['[notifyModerationService] DM sent=false']);
  });

  it('logs only the error name when a notification with a note throws', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const serviceFetch = vi.fn().mockRejectedValue(new Error('notification failed'));
    const waitUntil = vi.fn();
    notifyAccountState({ ...env, MODERATION_API: { fetch: serviceFetch } } as never,
      PK, 'ACCOUNT_SUSPENDED', 'r', { waitUntil } as unknown as ExecutionContext, undefined, undefined, message);
    await Promise.all(waitUntil.mock.calls.map(c => c[0]));
    expect(errors.mock.calls).toEqual([['[notifyAccountState] DM notification error:', 'Error']]);
  });

  it('still sends the notice without it when the 400 cannot be read', async () => {
    const unreadable = { ok: false, status: 400, text: async () => { throw new Error('cut off'); } } as unknown as Response;
    const { sent, bodies } = await send([unreadable], undefined, { reason: 'harassment_dms' });
    expect(sent).toBe(true);
    expect(bodies).toHaveLength(2);
  });

  it('still logs the error body when there is no note in the request', async () => {
    const { errors } = await send([new Response('no such relay', { status: 500 })], undefined, { reason: 'harassment_dms' });
    expect(errors.join()).toContain('no such relay');
  });
});

describe('notifyAccountState onSent', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const PK = 'e5'.repeat(32);
  const env = {
    MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
    SERVICE_API_TOKEN: 'test-token',
  } as never;

  async function run(dmSent: boolean, onSent: () => Promise<unknown>) {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ dm_sent: dmSent }), { status: 200 }));
    const waitUntil = vi.fn();
    notifyAccountState(env, PK, 'ACCOUNT_SUSPENDED', 'r', { waitUntil } as unknown as ExecutionContext, undefined, onSent);
    await Promise.all(waitUntil.mock.calls.map(c => c[0]));
  }

  it('runs onSent after an accepted send', async () => {
    const onSent = vi.fn(async () => {});
    await run(true, onSent);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('accepts a true send with no onSent, logging no error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ dm_sent: true }), { status: 200 }));
    const waitUntil = vi.fn();
    notifyAccountState(env, PK, 'ACCOUNT_SUSPENDED', 'r', { waitUntil } as unknown as ExecutionContext);
    await Promise.all(waitUntil.mock.calls.map(c => c[0]));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('does not run onSent when the DM was not sent', async () => {
    const onSent = vi.fn(async () => {});
    await run(false, onSent);
    expect(onSent).not.toHaveBeenCalled();
  });

  it('logs, and does not throw, when onSent fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onSent = vi.fn(async () => { throw new Error('d1 down'); });
    await run(true, onSent);
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith('[notifyAccountState] onSent failed:', expect.objectContaining({ message: 'd1 down' }));
  });
});

describe('relay-rpc account-state side effects', () => {
  // Restore the global fetch spy even if a test throws mid-assertion, so a
  // failure can't leak its spy and cascade into later tests.
  afterEach(() => { vi.restoreAllMocks(); });

  const VALID_PUBKEY = 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234';
  const MODERATOR_PUBKEY = 'b'.repeat(64);
  const LOGIN_ENV = { MODERATOR_LOGIN_URL: 'https://login.example.test' };
  beforeEach(() => { __clearModeratorLoginCache(); });

  function makeAccountStateEnv() {
    return {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
      SERVICE_API_TOKEN: 'test-token',
      NOSTR_NSEC: TEST_NSEC,
      KEYCAST_URL: 'https://login.divine.video',
      KEYCAST_SERVICE_TOKEN: 'keycast-token',
    } as never;
  }

  // Same env with a DB whose active-case lookup returns `caseRow` only when it
  // is non-terminal, mirroring the guard query's WHERE state NOT IN
  // (cleared, denied_closed). A terminal or null row resolves to null.
  function makeAccountStateEnvWithDb(caseRow: { id: string; state: string } | null, opts: { requireSchema?: boolean } = {}) {
    const active = caseRow && !['cleared', 'denied_closed'].includes(caseRow.state) ? caseRow : null;
    let ageReviewCasesExists = !opts.requireSchema;
    return {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
      SERVICE_API_TOKEN: 'test-token',
      NOSTR_NSEC: TEST_NSEC,
      KEYCAST_URL: 'https://login.divine.video',
      KEYCAST_SERVICE_TOKEN: 'keycast-token',
      DB: {
        prepare: (sql: string) => ({
          bind: () => ({
            first: async () => {
              if (sql.includes('FROM age_review_cases') && !ageReviewCasesExists) {
                throw new Error('no such table: age_review_cases');
              }
              // replaceSuspensionRecord reads its RETURNING row through first(): a row means recorded.
              if (sql.includes('INSERT INTO timed_suspensions')) return { end_told: 0, set_at: '2026-01-01T00:00:00.000Z' };
              return active;
            },
            run: async () => ({ success: true, meta: { changes: 1 } }),
          }),
          run: async () => {
            if (sql.includes('CREATE TABLE IF NOT EXISTS age_review_cases')) {
              ageReviewCasesExists = true;
            }
            return { success: true, meta: { changes: 0 } };
          },
        }),
      },
    } as never;
  }

  // D1 present but throwing, to exercise the guard's fail-open / fail-closed split.
  // A real outage fails the schema DDL too, not just the lookup: `.run()` is what
  // ensureSchemaOnce calls, and modelling only `.first()` hid the bootstrap
  // escaping as an unhandled rejection instead of reaching the guard's decision.
  function makeAccountStateEnvWithFailingCaseLookup() {
    return {
      ...(makeAccountStateEnvWithDb(null) as unknown as Record<string, unknown>),
      DB: {
        prepare: () => ({
          bind: () => ({
            first: async () => {
              throw new Error('D1 unavailable');
            },
            run: async () => {
              throw new Error('D1 unavailable');
            },
          }),
          run: async () => {
            throw new Error('D1 unavailable');
          },
        }),
      },
    } as never;
  }

  // Routes a mocked fetch by URL so each backend can be asserted independently.
  function makeFetchSpy() {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/api/v1/notify')) {
        return new Response(JSON.stringify({ dm_sent: true }), { status: 200 });
      }
      if (url.endsWith('/api/nostr')) {
        // Keycast get_public_key: the moderator login check.
        return new Response(JSON.stringify({ result: MODERATOR_PUBKEY }), { status: 200 });
      }
      if (url.includes('/api/admin/users/')) {
        return new Response('', { status: 200 });
      }
      // NIP-86 relay RPC management endpoint. The suspended and banned lists answer empty: an
      // unban reads the suspended list (B7) and a manual unsuspend reads the ban list, and a
      // bare {result:true} is not a list, which reads as 'unknown' and would stop the Keycast
      // restore these tests assert.
      const rpcBody = typeof init?.body === 'string' ? init.body : '';
      if (rpcBody.includes('"method":"listsuspendedpubkeys"') || rpcBody.includes('"method":"listbannedpubkeys"')) {
        return new Response(JSON.stringify({ result: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: true }), { status: 200 });
    });
  }

  async function callRelayRpc(
    method: string,
    params: string[],
    testEnv: never,
    testCtx: ExecutionContext,
  ): Promise<Response> {
    return worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/relay-rpc', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ method, params }),
      }),
      testEnv,
      testCtx,
    );
  }

  // Same request against a COLD isolate. `schemaReady` in index.ts is module-level,
  // so the first test to reach ensureSchemaOnce makes it a no-op for every test
  // after it -- which silently stops the bootstrap path from being exercised at
  // all. Re-importing under vi.resetModules() is the only way to test what a
  // freshly started worker does on its first request, which is the only time the
  // DDL actually runs.
  async function callRelayRpcColdIsolate(
    method: string,
    params: string[],
    testEnv: never,
    testCtx: ExecutionContext,
  ): Promise<Response> {
    vi.resetModules();
    const freshWorker = (await import('./index')).default;
    return freshWorker.fetch(
      new Request('https://api-relay-prod.divine.video/api/relay-rpc', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ method, params }),
      }),
      testEnv,
      testCtx,
    );
  }

  async function notifyBodies(fetchSpy: ReturnType<typeof makeFetchSpy>): Promise<Array<{ action: string; recipientPubkey: string }>> {
    const reqs = fetchSpy.mock.calls
      .map(([input]) => input)
      .filter((input): input is Request => input instanceof Request && input.url.includes('/api/v1/notify'));
    return Promise.all(reqs.map(async req => JSON.parse(await req.clone().text())));
  }

  function keycastCalls(fetchSpy: ReturnType<typeof makeFetchSpy>): Array<{ url: string; status: string; actor?: string }> {
    return fetchSpy.mock.calls
      .filter(([input]) => {
        const url = input instanceof Request ? input.url : String(input);
        return url.includes('/api/admin/users/');
      })
      .map(([input, init]) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = input instanceof Request ? undefined : (init as RequestInit | undefined)?.body;
        const parsed = JSON.parse(String(body)) as { status: string; actor?: string };
        return { url, status: parsed.status, actor: parsed.actor };
      });
  }

  async function drain(waitUntil: ReturnType<typeof vi.fn>): Promise<void> {
    await Promise.all(waitUntil.mock.calls.map(c => c[0]));
  }

  describe('names the verified moderator on Keycast status calls', () => {
    const envWithLogin = () => ({ ...(makeAccountStateEnv() as unknown as Record<string, unknown>), ...LOGIN_ENV }) as never;
    // makeAccountStateEnvWithDb's statements have no `.all`, which Zendesk sync's
    // ticket lookup needs. Wrap them so the lookup finds no linked tickets.
    const envWithLoginAndDb = () => {
      const base = makeAccountStateEnvWithDb(null) as unknown as { DB: { prepare: (sql: string) => { bind: (...a: unknown[]) => Record<string, unknown>; run: unknown } } };
      const prepare = (sql: string) => {
        const stmt = base.DB.prepare(sql);
        return { ...stmt, bind: (...args: unknown[]) => ({ ...stmt.bind(...args), all: async () => ({ results: [] }) }) };
      };
      return { ...(base as unknown as Record<string, unknown>), DB: { prepare }, ...LOGIN_ENV } as never;
    };

    function rpc(method: string, params: string[], headers: Record<string, string>, path = '/api/relay-rpc', body?: unknown) {
      return new Request(`https://api-relay-prod.divine.video${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'test-admin-key', Origin: 'https://app.divine.video', ...headers },
        body: JSON.stringify(body ?? { method, params }),
      });
    }

    it.each([
      ['banpubkey', 'banned'],
      ['unbanpubkey', 'active'],
      ['suspendpubkey', 'suspended'],
      ['unsuspendpubkey', 'active'],
    ])('passes the verified moderator as the Keycast actor on %s', async (method, status) => {
      const fetchSpy = makeFetchSpy();
      const waitUntil = vi.fn();
      const res = await worker.fetch(
        rpc(method, [VALID_PUBKEY, 'r'], { 'X-Divine-Login-Token': 'tok' }),
        envWithLoginAndDb(),
        { waitUntil } as unknown as ExecutionContext,
      );
      expect(res.status).toBe(200);
      await drain(waitUntil);
      const kc = keycastCalls(fetchSpy);
      expect(kc).toHaveLength(1);
      expect(kc[0].status).toBe(status);
      expect(kc[0].actor).toBe(MODERATOR_PUBKEY);
    });

    it('passes no actor without a verified login', async () => {
      const fetchSpy = makeFetchSpy();
      const waitUntil = vi.fn();
      await worker.fetch(rpc('banpubkey', [VALID_PUBKEY, 'r'], {}), envWithLogin(), { waitUntil } as unknown as ExecutionContext);
      await drain(waitUntil);
      const kc = keycastCalls(fetchSpy);
      expect(kc).toHaveLength(1);
      expect(kc[0].actor).toBeUndefined();
    });

    it("moderation-service's X-Admin-Key relay-rpc call passes no actor", async () => {
      const fetchSpy = makeFetchSpy();
      const waitUntil = vi.fn();
      // moderation-service authenticates with MOD_RELAY_ADMIN_KEY, not ADMIN_API_KEY,
      // so a 200 here proves the request went through that branch.
      const env = { ...(envWithLogin() as unknown as Record<string, unknown>), MOD_RELAY_ADMIN_KEY: 'mod-relay-key' } as never;
      const res = await worker.fetch(
        rpc('suspendpubkey', [VALID_PUBKEY, 'r'], { 'X-Admin-Key': 'mod-relay-key' }),
        env,
        { waitUntil } as unknown as ExecutionContext,
      );
      expect(res.status).toBe(200);
      await drain(waitUntil);
      expect(fetchSpy.mock.calls.some(([i]) => String(i instanceof Request ? i.url : i).endsWith('/api/nostr'))).toBe(false);
      const kc = keycastCalls(fetchSpy);
      expect(kc).toHaveLength(1);
      expect(kc[0].actor).toBeUndefined();
    });

    it('passes no actor when the login token is present but Keycast rejects it with 401', async () => {
      const fetchSpy = makeFetchSpy();
      const base = fetchSpy.getMockImplementation()!;
      fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith('/api/nostr')) return new Response('unauthorized', { status: 401 });
        return base(input, init);
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const waitUntil = vi.fn();
      const res = await worker.fetch(
        rpc('banpubkey', [VALID_PUBKEY, 'r'], { 'X-Divine-Login-Token': 'tok' }),
        envWithLogin(),
        { waitUntil } as unknown as ExecutionContext,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true });
      await drain(waitUntil);
      expect(fetchSpy.mock.calls.some(([i]) => String(i instanceof Request ? i.url : i).endsWith('/api/nostr'))).toBe(true);
      const kc = keycastCalls(fetchSpy);
      expect(kc).toHaveLength(1);
      expect(kc[0].actor).toBeUndefined();
    });

    it.each([
      ['ban_pubkey', 'banned', envWithLoginAndDb],
      ['allow_pubkey', 'active', envWithLoginAndDb],
    ])('carries the verified moderator through /api/moderate %s to Keycast', async (action, status, mkEnv) => {
      const fetchSpy = makeFetchSpy();
      const waitUntil = vi.fn();
      const res = await worker.fetch(
        rpc('', [], { 'X-Divine-Login-Token': 'tok' }, '/api/moderate', { action, pubkey: VALID_PUBKEY, reason: 'spam' }),
        mkEnv(),
        { waitUntil } as unknown as ExecutionContext,
      );
      expect(res.status).toBe(200);
      await drain(waitUntil);
      const kc = keycastCalls(fetchSpy);
      expect(kc).toHaveLength(1);
      expect(kc[0].status).toBe(status);
      expect(kc[0].actor).toBe(MODERATOR_PUBKEY);
    });
  });

  it('banpubkey triggers Keycast ban and DM action ACCOUNT_BANNED', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpc('banpubkey', [VALID_PUBKEY, 'spam'], makeAccountStateEnv(), testCtx);
    expect(response.status).toBe(200);
    await drain(waitUntil);

    const bodies = await notifyBodies(fetchSpy);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].action).toBe('ACCOUNT_BANNED');
    expect(bodies[0].recipientPubkey).toBe(VALID_PUBKEY);

    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].url).toContain(`/api/admin/users/${VALID_PUBKEY}/status`);
    expect(kc[0].status).toBe('banned');

    fetchSpy.mockRestore();
  });

  // A self-custody target has no keycast account to mirror to. Logging that as a
  // failure is the same false signal #269 removed from the moderator UI; here it
  // only reaches the logs, which is where anyone debugging an enforcement gap
  // looks (#269).
  it('logs a self-custody Keycast mirror as not applicable, not as a failure', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      if (String(input).includes('/api/admin/users/')) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'user not found' }), { status: 404 }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    await callRelayRpc('banpubkey', [VALID_PUBKEY, 'spam'], makeAccountStateEnv(), testCtx);
    await drain(waitUntil);

    const keycastErrors = errorSpy.mock.calls.filter((call) => String(call[0]).includes('Keycast'));
    expect(keycastErrors).toEqual([]);
    expect(logSpy.mock.calls.some((call) => String(call[0]).includes('not applicable'))).toBe(true);

    errorSpy.mockRestore();
    logSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  it('suspendpubkey triggers Keycast suspend and DM action ACCOUNT_SUSPENDED', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpc('suspendpubkey', [VALID_PUBKEY, 'policy'], makeAccountStateEnv(), testCtx);
    expect(response.status).toBe(200);
    await drain(waitUntil);

    const bodies = await notifyBodies(fetchSpy);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].action).toBe('ACCOUNT_SUSPENDED');

    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].url).toContain(`/api/admin/users/${VALID_PUBKEY}/status`);
    expect(kc[0].status).toBe('suspended');

    fetchSpy.mockRestore();
  });

  it('bootstraps age-review schema before guarding a relay-rpc reversal', async () => {
    // /api/relay-rpc can be the first request to touch a freshly provisioned D1.
    // The guard must create age_review_cases before querying it, otherwise
    // fail-closed turns a missing table into a permanent reversal outage.
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const env = makeAccountStateEnvWithDb(null, { requireSchema: true });

    // Cold isolate, or this asserts nothing: `schemaReady` is module-level, so
    // once any earlier test has reached ensureSchemaOnce the bootstrap is a
    // no-op here and the test passes without exercising it. That also made it
    // the file's last order-dependent test.
    const response = await callRelayRpcColdIsolate('unbanpubkey', [VALID_PUBKEY], env, testCtx);
    expect(response.status).toBe(200);

    await drain(waitUntil);
    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].status).toBe('active');

    fetchSpy.mockRestore();
  });

  it('unsuspendpubkey triggers Keycast unsuspend and DM action ACCOUNT_RESTORED', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpc('unsuspendpubkey', [VALID_PUBKEY], makeAccountStateEnvWithDb(null), testCtx);
    expect(response.status).toBe(200);
    await drain(waitUntil);

    const bodies = await notifyBodies(fetchSpy);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].action).toBe('ACCOUNT_RESTORED');

    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].status).toBe('active');

    fetchSpy.mockRestore();
  });

  it('unbanpubkey triggers Keycast restore (active) and sends no DM', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpc('unbanpubkey', [VALID_PUBKEY], makeAccountStateEnvWithDb(null), testCtx);
    expect(response.status).toBe(200);
    await drain(waitUntil);

    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].url).toContain(`/api/admin/users/${VALID_PUBKEY}/status`);
    expect(kc[0].status).toBe('active');
    // unban lifts the Keycast ban but sends no DM (restore-on-unban DM tracked in #96)
    expect(await notifyBodies(fetchSpy)).toHaveLength(0);

    fetchSpy.mockRestore();
  });

  it('unbanpubkey is refused when the target has an active age-review case', async () => {
    // unbanpubkey calls unsuspendUser, which sets Keycast status to active and so
    // lifts an age-review suspension as well as a ban. Without the guard, a Coop
    // Unban-User lifts the Keycast restriction (encryption, decryption,
    // sign_canonical, ActivityPub keys) on an account still under review.
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const env = makeAccountStateEnvWithDb({ id: 'case-unban', state: 'restricted_pending_user_response' });

    const response = await callRelayRpc('unbanpubkey', [VALID_PUBKEY], env, testCtx);
    expect(response.status).toBe(409);
    const body = await response.json() as { code: string; caseId: string };
    expect(body.code).toBe('age_review_active');
    expect(body.caseId).toBe('case-unban');

    // No Keycast status change: the hold must survive the refused unban.
    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);
    // And nothing went out at all -- the relay un-ban is the action being
    // guarded, so the refusal has to land BEFORE it, not merely report 409
    // afterwards. Asserting only on Keycast would miss a guard that ran late,
    // since Keycast is a waitUntil side effect skipped on any early return.
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
  });

  it('allow_pubkey via /api/moderate forwards the guard 409 instead of flattening it to 500', async () => {
    // allow_pubkey re-enters handleRelayRpc with unbanpubkey, so it inherits the
    // guard. Re-wrapping at 500 would drop code/caseId/state that callers route
    // on, and would label a permanent refusal as transient, which retrying
    // clients treat as "try again".
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const env = makeAccountStateEnvWithDb({ id: 'case-allow', state: 'restricted_pending_user_response' });

    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/moderate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ action: 'allow_pubkey', pubkey: VALID_PUBKEY }),
      }),
      env,
      testCtx,
    );

    expect(response.status).toBe(409);
    const body = await response.json() as { code: string; caseId: string };
    expect(body.code).toBe('age_review_active');
    expect(body.caseId).toBe('case-allow');

    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);

    fetchSpy.mockRestore();
  });

  it('allow_pubkey via /api/moderate forwards the 503 too, not just the 409', async () => {
    // The other half of the same contract, and the half a caller most needs: a
    // permanent refusal and an unrunnable check must stay distinguishable across
    // the hop. Flattening this one to 500 strips `code`, so the caller cannot tell
    // "there is a case" from "we could not look" from "the relay broke".
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/moderate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ action: 'allow_pubkey', pubkey: VALID_PUBKEY }),
      }),
      makeAccountStateEnvWithFailingCaseLookup(),
      testCtx,
    );

    expect(response.status).toBe(503);
    const body = await response.json() as { code: string };
    expect(body.code).toBe('age_review_check_failed');

    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);

    fetchSpy.mockRestore();
  });

  // An env that records every SQL statement, so a test can assert the human-review
  // marking actually ran rather than inferring it from a 200.
  function makeSqlRecordingEnv(order?: string[]) {
    const sql: string[] = [];
    const bound: { statement: string; args: unknown[] }[] = [];
    const visibilityOperations: unknown[] = [];
    const db = {
      prepare: (statement: string) => {
        sql.push(statement);
        return {
          // Record the statement WITH its args as one tuple. Keeping two arrays and
          // aligning them by index desynced the moment a statement ran without bind():
          // ensureSchema issues ~20 such calls, so `marked()` silently returned
          // undefined and three tests passed only because an earlier test in the file
          // had already flipped the module-level schemaReady flag. Running them in
          // isolation went red on correct code, and dropping the ensureSchemaOnce call
          // survived the whole mutation battery.
          bind: (...args: unknown[]) => {
            bound.push({ statement, args });
            return {
              first: async () => null,
              run: async () => {
                // Into the SHARED log, so ordering against the relay call is a real
                // index comparison rather than two unrelated arrays.
                if (order && statement.includes('INSERT INTO moderation_targets')) {
                  order.push('db:mark');
                }
                return { success: true, meta: { changes: 1 } };
              },
            };
          },
          run: async () => ({ success: true, meta: { changes: 0 } }),
        };
      },
    };
    const env = {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
      SERVICE_API_TOKEN: 'test-token',
      NOSTR_NSEC: TEST_NSEC,
      DB: db,
      REPORT_WATCHER: {
        idFromName: () => 'singleton',
        get: () => ({
          fetch: async (request: Request) => {
            const operation = await request.json() as {
              eventId: string;
              relayAction: 'hide' | 'allow' | 'review' | 'confirm';
              reason?: string;
              humanAction?: string;
            };
            visibilityOperations.push(operation);
            if (operation.relayAction === 'confirm') {
              return Response.json({ success: true, recorded: true });
            }
            if (operation.relayAction === 'review') {
              const recorded = await db.prepare(`
                INSERT INTO moderation_targets (target_id, target_type, ever_human_reviewed)
                VALUES (?, ?, 1)
              `).bind(operation.eventId, 'event').run().then(() => true);
              return Response.json({ success: true, recorded });
            }
            const relayResponse = await fetch('https://relay.divine.video/management', {
              method: 'POST',
              body: JSON.stringify({
                method: operation.relayAction === 'hide' ? 'banevent' : 'allowevent',
                params: operation.relayAction === 'hide'
                  ? [operation.eventId, operation.reason]
                  : [operation.eventId],
              }),
            });
            if (!relayResponse.ok) {
              return Response.json({ success: false, error: 'relay exploded' }, { status: 502 });
            }
            const recorded = operation.humanAction
              ? await db.prepare(`
                INSERT INTO moderation_targets (target_id, target_type, ever_human_reviewed, last_human_action)
                VALUES (?, ?, 1, ?)
              `).bind(operation.eventId, 'event', operation.humanAction).run().then(() => true)
              : undefined;
            return Response.json({ success: true, recorded });
          },
        }),
      },
    } as never;
    // `marked` reads the bound id off the moderation_targets upsert specifically.
    // Asserting only that some SQL mentioned the table lets an implementation mark a
    // DIFFERENT id and still pass, which is the exact failure a case-mangled id causes.
    const markedRow = () => {
      const row = bound.find(b => b.statement.includes('INSERT INTO moderation_targets'));
      return row?.args ?? null;
    };
    return {
      env,
      sql,
      bound,
      visibilityOperations,
      marked: () => markedRow()?.[0] ?? null,
      markedAction: () => markedRow()?.[2] ?? null,
    };
  }

  const VALID_EVENT_ID = 'a'.repeat(64);

  // Coop routes Hide-Content and Restore-Content through the adapter. Sending them
  // over raw /api/relay-rpc bans/allows the event but never marks it human-reviewed,
  // so ReportWatcher.hasHumanResolution stays false and the next immediate-tier
  // report re-hides content a moderator deliberately restored. These two tests pin
  // that a moderator decision is recorded, which is the whole point of routing them
  // through /api/moderate instead.
  // Records the NIP-86 method AND interleaves relay/DB calls into one ordered log, so a
  // test can pin which relay call was issued and that the human-review mark happened
  // AFTER it. Without this, an implementation that marks first, or that hides when asked
  // to restore, passes a "some SQL mentioned moderation_targets" assertion.
  function makeOrderedRelaySpy(
    order: string[],
    opts: { relayFails?: boolean; failRelayCall?: number } = {},
  ) {
    let relayCalls = 0;
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/api/v1/notify')) {
        order.push('dm');
        return new Response(JSON.stringify({ dm_sent: true }), { status: 200 });
      }
      if (url.includes('/api/admin/users/')) return new Response('', { status: 200 });
      const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
      let method = 'unknown';
      try { method = (JSON.parse(raw) as { method?: string }).method ?? 'unknown'; } catch { /* not NIP-86 */ }
      order.push(`relay:${method}`);
      relayCalls++;
      if (opts.relayFails || opts.failRelayCall === relayCalls) {
        return new Response(JSON.stringify({ error: 'relay exploded' }), { status: 502 });
      }
      return new Response(JSON.stringify({ result: true }), { status: 200 });
    });
  }

  async function postModerate(body: unknown, env: never, testCtx: ExecutionContext) {
    return worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/moderate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify(body),
      }),
      env,
      testCtx,
    );
  }

  it('hide_event bans the event, then marks THAT id human-reviewed, and sends no DM', async () => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order);
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const { env, marked, markedAction } = makeSqlRecordingEnv(order);

    const response = await postModerate(
      { action: 'hide_event', eventId: VALID_EVENT_ID, reason: 'COOP hide' }, env, testCtx);

    expect(response.status).toBe(200);
    // Which relay call: a hide must ban, never allow. Pins an inverted implementation.
    expect(order.filter(o => o.startsWith('relay:'))).toEqual(['relay:banevent']);
    // Which id got marked: not merely "some SQL touched the table".
    expect(marked()).toBe(VALID_EVENT_ID);
    expect(markedAction()).toBe('hide_event');
    // Ordering: the mark must follow the relay confirming, or we suppress ReportWatcher
    // on content that is still live. Both entries are in the same log, so this compares
    // real positions. The previous version compared 0 to order.length and asserted 0 < 1.
    expect(order).toEqual(['relay:banevent', 'db:mark']);
    expect(await response.json()).toMatchObject({ success: true, recorded: true });

    // Hiding is not a permanent ban. delete_event DMs the creator PERMANENT_BAN, so
    // reusing it here would tell someone their content was removed for good.
    await drain(waitUntil);
    expect(order).not.toContain('dm');

    fetchSpy.mockRestore();
  });

  it.each([
    ['banevent', 'hide'],
    ['allowevent', 'allow'],
  ] as const)('raw %s coordinates visibility without asserting human review', async (method, relayAction) => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order);
    const { env, visibilityOperations, markedAction } = makeSqlRecordingEnv(order);

    const response = await worker.fetch(new Request('https://api-relay-prod.divine.video/api/relay-rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': 'test-admin-key',
        Origin: 'https://app.divine.video',
      },
      body: JSON.stringify({ method, params: [VALID_EVENT_ID, 'manual action'] }),
    }), env, { waitUntil: vi.fn() } as unknown as ExecutionContext);

    expect(response.status).toBe(200);
    expect(visibilityOperations).toEqual([{
      eventId: VALID_EVENT_ID,
      relayAction,
      reason: 'manual action',
    }]);
    expect(markedAction()).toBeNull();
    fetchSpy.mockRestore();
  });

  it('forwards a legacy non-canonical allowevent without making cleanup stricter', async () => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order);
    const { env, visibilityOperations } = makeSqlRecordingEnv(order);

    const response = await worker.fetch(new Request('https://api-relay-prod.divine.video/api/relay-rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': 'test-admin-key',
        Origin: 'https://app.divine.video',
      },
      body: JSON.stringify({ method: 'allowevent', params: ['legacy-event-id'] }),
    }), env, { waitUntil: vi.fn() } as unknown as ExecutionContext);

    expect(response.status).toBe(200);
    expect(order).toContain('relay:allowevent');
    expect(visibilityOperations).toEqual([]);
    fetchSpy.mockRestore();
  });

  it('allow_event allows and marks THAT id inside one coordinated operation', async () => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order);
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const { env, marked, markedAction, visibilityOperations } = makeSqlRecordingEnv(order);

    const response = await postModerate({
      action: 'allow_event',
      eventId: VALID_EVENT_ID,
      reason: 'False positive',
    }, env, testCtx);

    expect(response.status).toBe(200);
    expect(order).toEqual(['relay:allowevent', 'db:mark']);
    expect(marked()).toBe(VALID_EVENT_ID);
    expect(markedAction()).toBe('allow_event');
    expect(visibilityOperations).toEqual([{
      eventId: VALID_EVENT_ID,
      relayAction: 'allow',
      reason: 'False positive',
      humanAction: 'allow_event',
    }]);
    expect(await response.json()).toMatchObject({ success: true, recorded: true, reconciled: true });

    fetchSpy.mockRestore();
  });

  // moderation_targets.target_id is BINARY-collated and ReportWatcher reads the lowercase
  // id off the report's `e` tag. An uppercase id marked verbatim writes a row nobody can
  // read: success is reported and the suppression never engages.
  it('hide_event canonicalises the event id, so the mark is readable by ReportWatcher', async () => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order);
    const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const { env, marked } = makeSqlRecordingEnv();

    const response = await postModerate(
      { action: 'hide_event', eventId: VALID_EVENT_ID.toUpperCase() }, env, testCtx);

    expect(response.status).toBe(200);
    expect(marked()).toBe(VALID_EVENT_ID);
    fetchSpy.mockRestore();
  });

  it('rejects an event id that is not 64 hex, instead of banning whatever it was given', async () => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order);
    const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const { env, sql } = makeSqlRecordingEnv();

    for (const bad of ['not-hex', '', 'a'.repeat(63), { $ne: 1 }]) {
      const response = await postModerate({ action: 'allow_event', eventId: bad }, env, testCtx);
      expect(response.status).toBe(400);
    }
    // Nothing may reach the relay or the ledger on a malformed id.
    expect(order.filter(o => o.startsWith('relay:'))).toEqual([]);
    expect(sql.some(s => s.includes('INSERT INTO moderation_targets'))).toBe(false);

    fetchSpy.mockRestore();
  });

  it('ignores a malformed body moderator on allow_event instead of refusing the action', async () => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order);
    const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const { env, visibilityOperations } = makeSqlRecordingEnv();

    const response = await postModerate({
      action: 'allow_event',
      eventId: VALID_EVENT_ID,
      moderatorPubkey: { forged: true },
    }, env, testCtx);

    expect(response.status).toBe(200);
    expect(visibilityOperations).toHaveLength(1);
    expect(visibilityOperations[0]).not.toHaveProperty('moderatorPubkey');
    fetchSpy.mockRestore();
  });

  it('validates and canonicalises auto-hide confirmation provenance', async () => {
    const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const { env, visibilityOperations } = makeSqlRecordingEnv();
    const request = (body: Record<string, unknown>) => worker.fetch(new Request(
      'https://api-relay-prod.divine.video/api/confirm-auto-hide',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ eventId: VALID_EVENT_ID, ...body }),
      },
    ), env, testCtx);

    // An array holding a valid id would pass a bare RegExp.test, which coerces it.
    for (const body of [
      { reportId: 'forged' },
      { reporterPubkey: 'forged' },
      { reportId: ['b'.repeat(64)] },
      { reporterPubkey: ['c'.repeat(64)] },
    ]) {
      expect((await request(body)).status).toBe(400);
    }
    const response = await request({
      reportId: 'B'.repeat(64),
      reporterPubkey: 'C'.repeat(64),
    });

    expect(response.status).toBe(200);
    expect(visibilityOperations).toEqual([{
      eventId: VALID_EVENT_ID,
      relayAction: 'confirm',
      reportId: 'b'.repeat(64),
      reporterPubkey: 'c'.repeat(64),
    }]);
  });

  // The relay change is the recoverable half; the RECORD is why these actions exist. A
  // caller told plain success would believe the decision is protected from ReportWatcher
  // when it is not.
  it('reports recorded:false when the relay change lands but the mark does not', async () => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order);
    const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const env = {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      SERVICE_API_TOKEN: 'test-token',
      NOSTR_NSEC: TEST_NSEC,
      DB: {
        prepare: (statement: string) => ({
          bind: () => ({
            first: async () => null,
            run: async () => {
              if (statement.includes('moderation_targets')) throw new Error('no such table');
              return { success: true, meta: { changes: 1 } };
            },
          }),
          run: async () => ({ success: true, meta: { changes: 0 } }),
        }),
      },
      REPORT_WATCHER: {
        idFromName: () => 'singleton',
        get: () => ({
          fetch: async () => {
            await fetch('https://relay.divine.video/management', {
              method: 'POST',
              body: JSON.stringify({ method: 'allowevent' }),
            });
            return Response.json({ success: true, recorded: false });
          },
        }),
      },
    } as never;

    const response = await postModerate({ action: 'allow_event', eventId: VALID_EVENT_ID }, env, testCtx);

    expect(response.status).toBe(200);
    expect(order.filter(o => o.startsWith('relay:'))).toEqual(['relay:allowevent']);
    expect(await response.json()).toMatchObject({ success: true, recorded: false, reconciled: false });

    fetchSpy.mockRestore();
  });

  it('does not issue a stale second allow and still syncs Zendesk', async () => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order);
    const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const { env, sql } = makeSqlRecordingEnv(order);

    const response = await postModerate({ action: 'allow_event', eventId: VALID_EVENT_ID }, env, testCtx);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, recorded: true, reconciled: true });
    expect(order).toEqual(['relay:allowevent', 'db:mark']);
    expect(sql.some(statement => statement.includes('FROM zendesk_tickets'))).toBe(true);

    fetchSpy.mockRestore();
  });

  // A transient relay fault must stay retryable. Forwarding the relay's 400 would tell an
  // automated caller "do not retry" for what is an upstream outage.
  it('a relay failure flattens to 500, not a terminal 400', async () => {
    const order: string[] = [];
    const fetchSpy = makeOrderedRelaySpy(order, { relayFails: true });
    const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const { env, sql } = makeSqlRecordingEnv();

    const response = await postModerate({ action: 'hide_event', eventId: VALID_EVENT_ID }, env, testCtx);

    expect(response.status).toBe(500);
    // And nothing may be recorded for an enforcement that did not happen.
    expect(sql.some(s => s.includes('INSERT INTO moderation_targets'))).toBe(false);

    fetchSpy.mockRestore();
  });

  it('refuses a reversal when the case lookup itself fails, rather than lifting the hold', async () => {
    // Fail closed on the reversal direction: an unchecked unban silently lifts a
    // minor-safety hold and reports success, so nobody learns the check never
    // ran. 503, not 409 -- "could not check", not "there is a case".
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const env = makeAccountStateEnvWithFailingCaseLookup();

    const response = await callRelayRpc('unbanpubkey', [VALID_PUBKEY], env, testCtx);
    expect(response.status).toBe(503);
    const body = await response.json() as { code: string };
    expect(body.code).toBe('age_review_check_failed');

    // Nothing lifted: no Keycast status change on a refused reversal.
    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);

    fetchSpy.mockRestore();
  });

  it('refuses a reversal when there is no DB binding at all', async () => {
    // The persistent version of "the check cannot happen". Handling only the
    // thrown lookup would leave this case lifting holds while the transient one
    // refused, which is the wrong way round.
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpc('unbanpubkey', [VALID_PUBKEY], makeAccountStateEnv(), testCtx);
    expect(response.status).toBe(503);
    const body = await response.json() as { code: string };
    expect(body.code).toBe('age_review_check_failed');

    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);

    fetchSpy.mockRestore();
  });

  it('still lets a suspend through with no DB binding', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpc('suspendpubkey', [VALID_PUBKEY, 'policy'], makeAccountStateEnv(), testCtx);
    expect(response.status).toBe(200);
    await drain(waitUntil);
    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].status).toBe('suspended');

    fetchSpy.mockRestore();
  });

  it('refuses unsuspendpubkey the same way when the lookup fails', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpc(
      'unsuspendpubkey', [VALID_PUBKEY], makeAccountStateEnvWithFailingCaseLookup(), testCtx,
    );
    expect(response.status).toBe(503);
    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);

    fetchSpy.mockRestore();
  });

  it('still lets a suspend through when the lookup fails (over-enforcing is the safe side)', async () => {
    // The enforce direction keeps failing open: a suspend applied without the
    // check is visible and reversible, and blocking it would stop moderation
    // during an outage.
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpc(
      'suspendpubkey', [VALID_PUBKEY, 'policy'], makeAccountStateEnvWithFailingCaseLookup(), testCtx,
    );
    expect(response.status).toBe(200);

    // Failing open must actually let the enforcement through, not just return 200.
    await drain(waitUntil);
    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].status).toBe('suspended');

    fetchSpy.mockRestore();
  });

  // The three below run against a cold isolate, so the schema bootstrap actually
  // executes rather than being skipped by a flag an earlier test already set.
  // Bootstrapping is part of the check, not a precondition for it: when D1 is
  // down the DDL fails too, and that failure must reach the same fail-open /
  // fail-closed decision as a failed lookup instead of escaping the handler.
  it('still lets a suspend through on a cold isolate when D1 is down entirely', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpcColdIsolate(
      'suspendpubkey', [VALID_PUBKEY, 'policy'], makeAccountStateEnvWithFailingCaseLookup(), testCtx,
    );
    expect(response.status).toBe(200);
    // CORS must survive: a bare rejection loses the headers and the UI sees a
    // network error instead of the documented body.
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.divine.video');

    await drain(waitUntil);
    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].status).toBe('suspended');

    fetchSpy.mockRestore();
  });

  it('refuses an unban on a cold isolate when D1 is down entirely', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpcColdIsolate(
      'unbanpubkey', [VALID_PUBKEY], makeAccountStateEnvWithFailingCaseLookup(), testCtx,
    );
    expect(response.status).toBe(503);
    const body = await response.json() as { code: string };
    expect(body.code).toBe('age_review_check_failed');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.divine.video');

    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);

    fetchSpy.mockRestore();
  });

  it('rejects a non-canonical pubkey on the ENFORCE direction', async () => {
    // A value the relay stores byte-exactly enforces on nobody, so a ban or suspend
    // carrying one is a no-op that reports success. 400 rather than the guard's 503:
    // this is the same answer handleGetActiveAgeReviewCase gives for the same regex,
    // and unlike a D1 outage a malformed pubkey never becomes valid on a retry.
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    for (const method of ['banpubkey', 'suspendpubkey']) {
      const response = await callRelayRpc(
        method, [VALID_PUBKEY.toUpperCase(), 'policy'], makeAccountStateEnvWithDb(null), testCtx,
      );
      expect(response.status, `${method} must reject a non-canonical pubkey`).toBe(400);
      const body = await response.json() as { error: string };
      expect(body.error).toBe('Invalid pubkey');
    }

    await drain(waitUntil);
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
  });

  it('lets the REVERSE direction carry a non-canonical pubkey, so a bad row stays removable', async () => {
    // Deliberately asymmetric. banpubkey does not go through this check on main and
    // rows written before it did still exist, stored byte-exactly. If the un-ban
    // refused what the ban accepted, those rows could never be cleared from the UI --
    // cleanup would be stricter than the thing that created the mess. Nothing is
    // risked by allowing it: an age-review case is keyed to a real lowercase pubkey,
    // so a non-canonical value cannot have one to skip.
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpc(
      'unbanpubkey', [VALID_PUBKEY.toUpperCase()], makeAccountStateEnvWithDb(null), testCtx,
    );
    expect(response.status).toBe(200);

    fetchSpy.mockRestore();
  });

  it('refuses an unsuspend on a cold isolate when D1 is down entirely', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await callRelayRpcColdIsolate(
      'unsuspendpubkey', [VALID_PUBKEY], makeAccountStateEnvWithFailingCaseLookup(), testCtx,
    );
    expect(response.status).toBe(503);
    const body = await response.json() as { code: string };
    expect(body.code).toBe('age_review_check_failed');

    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);

    fetchSpy.mockRestore();
  });

  it('suspendpubkey is refused when the target has an active age-review case', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const env = makeAccountStateEnvWithDb({ id: 'case-1', state: 'restricted_pending_user_response' });

    const response = await callRelayRpc('suspendpubkey', [VALID_PUBKEY, 'policy'], env, testCtx);
    expect(response.status).toBe(409);
    const body = await response.json() as { code: string; caseId: string; state: string };
    expect(body.code).toBe('age_review_active');
    expect(body.caseId).toBe('case-1');

    // The guard short-circuits before any enforcement side effect. Keycast and
    // the DM are waitUntil work skipped on any early return, so they cannot show
    // that the refusal beat the relay call -- assert nothing went out at all.
    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);
    expect(await notifyBodies(fetchSpy)).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
  });

  it('unsuspendpubkey is refused when the target has an active age-review case', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const env = makeAccountStateEnvWithDb({ id: 'case-2', state: 'restricted_pending_parental_consent' });

    const response = await callRelayRpc('unsuspendpubkey', [VALID_PUBKEY], env, testCtx);
    expect(response.status).toBe(409);
    const body = await response.json() as { code: string };
    expect(body.code).toBe('age_review_active');
    expect(keycastCalls(fetchSpy)).toHaveLength(0);
    // As above: the refusal has to land before the relay call, not after it.
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
  });

  it('suspendpubkey proceeds normally when the target has no active age-review case', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const env = makeAccountStateEnvWithDb(null);

    const response = await callRelayRpc('suspendpubkey', [VALID_PUBKEY, 'policy'], env, testCtx);
    expect(response.status).toBe(200);
    await drain(waitUntil);
    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].status).toBe('suspended');

    fetchSpy.mockRestore();
  });

  it('suspendpubkey proceeds when the only age-review case is terminal (cleared)', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const env = makeAccountStateEnvWithDb({ id: 'case-x', state: 'cleared' });

    const response = await callRelayRpc('suspendpubkey', [VALID_PUBKEY, 'policy'], env, testCtx);
    expect(response.status).toBe(200);
    await drain(waitUntil);
    expect(keycastCalls(fetchSpy)).toHaveLength(1);

    fetchSpy.mockRestore();
  });

  it('banpubkey is not gated by an active age-review case (severe-action escape hatch)', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;
    const env = makeAccountStateEnvWithDb({ id: 'case-3', state: 'restricted_pending_user_response' });

    const response = await callRelayRpc('banpubkey', [VALID_PUBKEY, 'csam'], env, testCtx);
    expect(response.status).toBe(200);
    await drain(waitUntil);
    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].status).toBe('banned');

    fetchSpy.mockRestore();
  });

  it('ban_pubkey via /api/moderate sends exactly one ACCOUNT_BANNED DM (no double)', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/moderate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ action: 'ban_pubkey', pubkey: VALID_PUBKEY, reason: 'spam' }),
      }),
      makeAccountStateEnv(),
      testCtx,
    );
    expect(response.status).toBe(200);
    // No DB in this env, so the human-review mark cannot have been recorded.
    expect((await response.json() as { recorded: boolean }).recorded).toBe(false);
    await drain(waitUntil);

    // handleModerate's ban_pubkey routes through handleRelayRpc; only the helper
    // DMs, so there must be exactly one ACCOUNT_BANNED, never a duplicate.
    const bodies = await notifyBodies(fetchSpy);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].action).toBe('ACCOUNT_BANNED');
    // ...and the same path reaches Keycast (status banned).
    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].status).toBe('banned');

    fetchSpy.mockRestore();
  });

  describe('banpubkey that errors at the relay', () => {
    const PURGE_ERROR = 'Failed to ban pubkey: ban inserted but content purge failed';

    // Relay double for a banpubkey that errors, followed by the ban-list read
    // banPubkey makes before it reports a failure.
    function makeBanErrorFetchSpy(banList: string[], opts: { timeout?: boolean } = {}) {
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes('/api/v1/notify')) {
          return new Response(JSON.stringify({ dm_sent: true }), { status: 200 });
        }
        if (url.includes('/api/admin/users/')) {
          return new Response('', { status: 200 });
        }
        const { method } = JSON.parse(String(init?.body)) as { method: string };
        if (method === 'banpubkey') {
          if (opts.timeout) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          return new Response(JSON.stringify({ error: PURGE_ERROR }), { status: 200 });
        }
        if (method === 'listbannedpubkeys') {
          return new Response(JSON.stringify({ result: banList.map(pubkey => ({ pubkey })) }), { status: 200 });
        }
        throw new Error(`unexpected relay method ${method}`);
      });
    }

    // D1 double recording each statement run, so the human-review mark is observable.
    function makeModerateEnv(opts: { failMark?: boolean; holdMark?: Promise<void>; onMark?: () => void } = {}) {
      const runs: string[] = [];
      const env = {
        ...(makeAccountStateEnv() as unknown as Record<string, unknown>),
        DB: {
          prepare: (sql: string) => {
            const run = async () => {
              if (sql.includes('moderation_targets')) opts.onMark?.();
              if (opts.holdMark && sql.includes('moderation_targets')) await opts.holdMark;
              if (opts.failMark && sql.includes('moderation_targets')) throw new Error('D1 write failed');
              runs.push(sql);
              return { success: true, meta: { changes: 1 } };
            };
            return {
              run,
              bind: () => ({ run, first: async () => null, all: async () => ({ results: [] }) }),
            };
          },
        },
      } as never;
      return { env, runs };
    }

    async function postModerate(testEnv: never, testCtx: ExecutionContext, pubkey = VALID_PUBKEY): Promise<Response> {
      return worker.fetch(
        new Request('https://api-relay-prod.divine.video/api/moderate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Admin-Key': 'test-admin-key',
            Origin: 'https://app.divine.video',
          },
          body: JSON.stringify({ action: 'ban_pubkey', pubkey, reason: 'spam' }),
        }),
        testEnv,
        testCtx,
      );
    }

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    // A slow ban now usually succeeds, so its follow-ups start late. If the
    // client gives up or the tab closes, Cloudflare may cancel unregistered
    // work, so the whole ban (relay call, list read, follow-ups) is registered
    // with waitUntil before it waits on the relay, and still awaited.
    it.each(['relay-rpc', 'moderate'] as const)(
      '%s keeps a ban alive past a client disconnect while the relay is still answering',
      async (route) => {
        let releaseRelay!: () => void;
        const relayAnswered = new Promise<void>(resolve => { releaseRelay = resolve; });
        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
          await relayAnswered;
          return new Response(JSON.stringify({ result: true }), { status: 200 });
        });
        const waitUntil = vi.fn();
        const testCtx = { waitUntil } as unknown as ExecutionContext;

        const pending = route === 'relay-rpc'
          ? callRelayRpc('banpubkey', [VALID_PUBKEY, 'spam'], makeAccountStateEnv(), testCtx)
          : postModerate(makeModerateEnv().env, testCtx);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(waitUntil).toHaveBeenCalled();
        releaseRelay();
        expect((await pending).status).toBe(200);
      },
    );

    // Suspend and unban now await D1 writes, list reads (and, for unban end_now,
    // a second relay call) before their Keycast and notice legs are registered.
    // A client that gives up in that window must not cancel the rest: a relay
    // unsuspend that landed with no Keycast step or notice is a silent half-restore.
    it.each([
      ['suspendpubkey', () => makeAccountStateEnv()],
      ['unbanpubkey', () => makeAccountStateEnvWithDb(null)],
    ] as const)('relay-rpc keeps a %s alive past a client disconnect while the relay is still answering', async (method, makeEnv) => {
      let releaseRelay!: () => void;
      const relayAnswered = new Promise<void>(resolve => { releaseRelay = resolve; });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        await relayAnswered;
        return new Response(JSON.stringify({ result: true }), { status: 200 });
      });
      const waitUntil = vi.fn();
      const testCtx = { waitUntil } as unknown as ExecutionContext;

      const pending = callRelayRpc(method, [VALID_PUBKEY, 'policy'], makeEnv(), testCtx);
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(waitUntil).toHaveBeenCalled();
      releaseRelay();
      expect((await pending).status).toBe(200);
    });

    // The relay call's own keep-alive settles once the relay answers, so the
    // moderate route must keep its later follow-ups (here the human-review
    // mark) alive too.
    it('moderate keeps its own follow-ups alive past a disconnect, not just the relay call', async () => {
      makeFetchSpy();
      let releaseMark!: () => void;
      const holdMark = new Promise<void>(resolve => { releaseMark = resolve; });
      let markReached!: () => void;
      const reachedMark = new Promise<void>(resolve => { markReached = resolve; });
      const { env: testEnv, runs } = makeModerateEnv({ holdMark, onMark: () => markReached() });
      const waitUntil = vi.fn();
      const testCtx = { waitUntil } as unknown as ExecutionContext;

      const pending = postModerate(testEnv, testCtx);
      // By now the relay call and its own keep-alive are done; only the held
      // human-review mark (and anything waiting on it) can still be pending.
      await reachedMark;

      const registered = Promise.all(waitUntil.mock.calls.map(c => c[0]));
      const allSettledWithMarkHeld = await Promise.race([
        registered.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 20)),
      ]);
      expect(allSettledWithMarkHeld).toBe(false);
      releaseMark();
      expect((await pending).status).toBe(200);
      expect(runs.some(sql => sql.includes('moderation_targets'))).toBe(true);
    });

    it('relay-rpc reports a ban the ban list confirms as applied, and mirrors it', async () => {
      const fetchSpy = makeBanErrorFetchSpy([VALID_PUBKEY]);
      const waitUntil = vi.fn();
      const testCtx = { waitUntil } as unknown as ExecutionContext;

      const response = await callRelayRpc('banpubkey', [VALID_PUBKEY, 'spam'], makeAccountStateEnv(), testCtx);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        result: true,
        contentRemovalUnconfirmed: true,
        relayError: PURGE_ERROR,
      });
      await drain(waitUntil);
      expect((await notifyBodies(fetchSpy)).map(b => b.action)).toEqual(['ACCOUNT_BANNED']);
      expect(keycastCalls(fetchSpy).map(c => c.status)).toEqual(['banned']);
    });

    it('relay-rpc fails as ban_unconfirmed, with no mirror or DM, when the ban list lacks the pubkey', async () => {
      const fetchSpy = makeBanErrorFetchSpy([]);
      const waitUntil = vi.fn();
      const testCtx = { waitUntil } as unknown as ExecutionContext;

      const response = await callRelayRpc('banpubkey', [VALID_PUBKEY, 'spam'], makeAccountStateEnv(), testCtx);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        success: false,
        code: 'ban_unconfirmed',
        error: `Ban not confirmed: ${PURGE_ERROR}`,
      });
      await drain(waitUntil);
      expect(await notifyBodies(fetchSpy)).toEqual([]);
      expect(keycastCalls(fetchSpy)).toEqual([]);
    });

    it('moderate reports a confirmed ban as success and records the human decision', async () => {
      makeBanErrorFetchSpy([VALID_PUBKEY]);
      const { env: testEnv, runs } = makeModerateEnv();
      const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

      const response = await postModerate(testEnv, testCtx);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        pubkey: VALID_PUBKEY,
        recorded: true,
        contentRemovalUnconfirmed: true,
        relayError: PURGE_ERROR,
      });
      expect(runs.some(sql => sql.includes('INSERT INTO moderation_targets'))).toBe(true);
    });

    // The UI tells "still running when we stopped waiting" apart from "the relay
    // reported an error", so the timeout flag must survive both hops.
    it('moderate reports a relay timeout on a confirmed ban as relayTimedOut', async () => {
      makeBanErrorFetchSpy([VALID_PUBKEY], { timeout: true });
      const { env: testEnv } = makeModerateEnv();
      const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

      const response = await postModerate(testEnv, testCtx);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        pubkey: VALID_PUBKEY,
        recorded: true,
        contentRemovalUnconfirmed: true,
        relayTimedOut: true,
        relayError: 'The operation was aborted due to timeout',
      });
    });

    it('moderate forwards ban_unconfirmed and records nothing when the ban is not confirmed', async () => {
      makeBanErrorFetchSpy([]);
      const { env: testEnv, runs } = makeModerateEnv();
      const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

      const response = await postModerate(testEnv, testCtx);

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        success: false,
        code: 'ban_unconfirmed',
        error: `Ban not confirmed: ${PURGE_ERROR}`,
      });
      expect(runs.some(sql => sql.includes('moderation_targets'))).toBe(false);
    });

    // A malformed pubkey never reached the relay. As a 400 the UI reports a plain
    // failure; flattened to 500 it would read as "may have applied" and wait on
    // a ban-list re-check for nothing.
    it('moderate passes a relay 4xx refusal through as 400, without a code', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 403, statusText: 'Forbidden' }));
      const { env: testEnv, runs } = makeModerateEnv();
      const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

      const response = await postModerate(testEnv, testCtx);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ success: false, error: 'Relay error: 403 Forbidden' });
      expect(runs.some(sql => sql.includes('moderation_targets'))).toBe(false);
    });

    it('moderate refuses a malformed pubkey with 400, without touching the relay', async () => {
      const fetchSpy = makeFetchSpy();
      const { env: testEnv, runs } = makeModerateEnv();
      const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

      const response = await postModerate(testEnv, testCtx, 'npub1notahexpubkey');

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ success: false, error: 'Invalid pubkey' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(runs.some(sql => sql.includes('moderation_targets'))).toBe(false);
    });

    // Matches hide_event/allow_event: the ban landed, so a failed mark is
    // surfaced and logged rather than reported as a failure that invites a retry.
    it('moderate reports recorded:false, still 200, when the human-review mark fails', async () => {
      makeFetchSpy();
      const { env: testEnv } = makeModerateEnv({ failMark: true });
      const testCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

      const response = await postModerate(testEnv, testCtx);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, pubkey: VALID_PUBKEY, recorded: false });
      expect(vi.mocked(console.error).mock.calls.some(call =>
        String(call[0]).includes('ALERT') && String(call[0]).includes(VALID_PUBKEY),
      )).toBe(true);
    });
  });

  it('allow_pubkey via /api/moderate restores the Keycast account (active)', async () => {
    const fetchSpy = makeFetchSpy();
    const waitUntil = vi.fn();
    const testCtx = { waitUntil } as unknown as ExecutionContext;

    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/moderate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'test-admin-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ action: 'allow_pubkey', pubkey: VALID_PUBKEY }),
      }),
      makeAccountStateEnvWithDb(null),
      testCtx,
    );
    expect(response.status).toBe(200);
    await drain(waitUntil);

    // allow_pubkey -> unbanpubkey -> Keycast active. Requires ctx to be passed
    // through handleModerate's allow_pubkey case.
    const kc = keycastCalls(fetchSpy);
    expect(kc).toHaveLength(1);
    expect(kc[0].status).toBe('active');

    fetchSpy.mockRestore();
  });

  it('skips account-state side effects with a warning when no ExecutionContext is available', async () => {
    const fetchSpy = makeFetchSpy();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await callRelayRpc(
      'suspendpubkey',
      [VALID_PUBKEY, 'policy'],
      makeAccountStateEnv(),
      undefined as unknown as ExecutionContext,
    );
    expect(response.status).toBe(200);

    // Without a ctx to keep them alive, neither the DM nor the Keycast call is
    // dispatched, and BOTH skips are logged rather than silently dropped.
    expect(await notifyBodies(fetchSpy)).toHaveLength(0);
    expect(keycastCalls(fetchSpy)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipping Keycast suspend'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[notifyAccountState] No ExecutionContext'));

    warnSpy.mockRestore();
    fetchSpy.mockRestore();
  });
});

describe('relay-rpc admin access via MOD_RELAY_ADMIN_KEY (Secrets Store shared key)', () => {
  function makeEnvWithModKey(modKeyValue: string) {
    return {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      MOD_RELAY_ADMIN_KEY: { get: vi.fn(async () => modKeyValue) },
      MODERATION_ADMIN_URL: 'https://moderation-api.divine.video',
      SERVICE_API_TOKEN: 'svc-token',
      MODERATION_API: {
        fetch: vi.fn(async () => new Response(JSON.stringify({ success: true, sha256: 'abc123', action: 'AGE_RESTRICTED' }), { status: 200 })),
      },
    } as never;
  }

  it('authorizes relay-rpc when X-Admin-Key matches the resolved MOD_RELAY_ADMIN_KEY (not ADMIN_API_KEY)', async () => {
    const testEnv = makeEnvWithModKey('mod-shared-key');
    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/relay-rpc', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'mod-shared-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({}),
      }),
      testEnv,
      ctx,
    );

    expect(response.status).toBe(400);
    const body = await response.json() as { success: boolean; error: string };
    expect(body.error).toBe('Missing method');
  });

  it('does not authorize /api/moderate-media, which writes media decisions, with MOD_RELAY_ADMIN_KEY', async () => {
    const testEnv = makeEnvWithModKey('mod-shared-key');
    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/moderate-media', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'mod-shared-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({ sha256: 'abc123', action: 'AGE_RESTRICTED' }),
      }),
      testEnv,
      ctx,
    );

    expect(response.status).toBe(401);
  });

  it('rejects relay-rpc when X-Admin-Key matches neither ADMIN_API_KEY nor MOD_RELAY_ADMIN_KEY', async () => {
    const testEnv = makeEnvWithModKey('mod-shared-key');
    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/relay-rpc', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': 'totally-wrong-key',
          Origin: 'https://app.divine.video',
        },
        body: JSON.stringify({}),
      }),
      testEnv,
      ctx,
    );

    expect(response.status).toBe(401);
  });
});

describe('GET /api/account-status/:pubkey', () => {
  afterEach(() => vi.unstubAllGlobals());

  const accountEnv = {
    ALLOWED_ORIGINS: 'https://app.divine.video',
    RELAY_URL: 'wss://relay.divine.video',
    ADMIN_API_KEY: 'test-admin-key',
    KEYCAST_URL: 'https://login.test.divine.video',
    KEYCAST_SERVICE_TOKEN: 'test-service-token',
  } as never;
  const PUBKEY = 'a'.repeat(64);

  it('surfaces verified_minor for an admin-authed request', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        pubkey: PUBKEY,
        status: 'active',
        verified_minor: true,
        verified_minor_at: '2026-06-30T12:00:00Z',
      }),
    }));

    const response = await worker.fetch(
      new Request(`https://api.divine.video/api/account-status/${PUBKEY}`, {
        headers: { 'X-Admin-Key': 'test-admin-key', Origin: 'https://app.divine.video' },
      }),
      accountEnv,
      ctx,
    );

    expect(response.status).toBe(200);
    const body = await response.json() as { success: boolean; verified_minor?: boolean };
    expect(body.success).toBe(true);
    expect(body.verified_minor).toBe(true);
  });

  it('requires admin auth (401 without an admin key)', async () => {
    const response = await worker.fetch(
      new Request(`https://api.divine.video/api/account-status/${PUBKEY}`, {
        headers: { Origin: 'https://app.divine.video' },
      }),
      accountEnv,
      ctx,
    );

    expect(response.status).toBe(401);
  });
});

describe('bulk-moderate age-review guard', () => {
  const VALID_PUBKEY = 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234';

  // Generic mock DB: tolerates ensureSchemaOnce's DDL and the enqueue INSERT,
  // records every executed statement's SQL, and answers the guard's
  // age_review_cases lookup with `caseRow` only when it is non-terminal
  // (mirroring the WHERE state NOT IN (cleared, denied_closed) filter).
  // `lookupThrows` simulates a transient D1 failure on that lookup only.
  function makeBulkEnv(
    caseRow: { id: string; state: string } | null,
    opts: { lookupThrows?: boolean } = {},
  ) {
    const active = caseRow && !['cleared', 'denied_closed'].includes(caseRow.state) ? caseRow : null;
    const executed: string[] = [];
    const send = vi.fn(async () => {});
    const statement = (sql: string) => ({
      bind: () => statement(sql),
      run: async () => { executed.push(sql); return { success: true, meta: { changes: 1 } }; },
      first: async () => {
        if (sql.includes('age_review_cases')) {
          if (opts.lookupThrows) throw new Error('D1 unavailable');
          return active;
        }
        return null;
      },
      all: async () => ({ results: [] }),
    });
    const env = {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      NOSTR_NSEC: TEST_NSEC,
      DB: { prepare: statement },
      BULK_QUEUE: { send },
    } as never;
    return { env, executed, send };
  }

  function enqueueRequest(body: object): Request {
    return new Request('https://api-relay-prod.divine.video/api/bulk-moderate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': 'test-admin-key',
        Origin: 'https://app.divine.video',
      },
      body: JSON.stringify(body),
    });
  }

  it('queues the moderator verified from the login token, not one named in the body', async () => {
    __clearModeratorLoginCache();
    const VERIFIED = 'b'.repeat(64);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/api/nostr')) return new Response(JSON.stringify({ result: VERIFIED }), { status: 200 });
      return new Response('{}', { status: 200 });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { env, send } = makeBulkEnv(null);
      const req = enqueueRequest({ pubkey: VALID_PUBKEY, action: 'age-restrict-all', moderatorPubkey: 'c'.repeat(64) });
      req.headers.set('X-Divine-Login-Token', 'tok');
      const response = await worker.fetch(
        req, { ...(env as unknown as Record<string, unknown>), MODERATOR_LOGIN_URL: 'https://login.example.test' } as never, ctx,
      );
      expect(response.status).toBe(200);
      expect(send).toHaveBeenCalledTimes(1);
      expect((send.mock.calls[0] as unknown[])[0]).toMatchObject({ moderatorPubkey: VERIFIED });
    } finally {
      warn.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('refuses a bulk action when the target has an active age-review case', async () => {
    const { env, executed, send } = makeBulkEnv({ id: 'case-b1', state: 'restricted_pending_user_response' });
    const response = await worker.fetch(
      enqueueRequest({ pubkey: VALID_PUBKEY, action: 'age-restrict-all' }), env, ctx,
    );
    expect(response.status).toBe(409);
    const body = await response.json() as { code: string; caseId: string; state: string };
    expect(body.code).toBe('age_review_active');
    expect(body.caseId).toBe('case-b1');
    expect(body.state).toBe('restricted_pending_user_response');
    // The guard short-circuits before any job is created or enqueued.
    expect(executed.some((sql) => sql.includes('INSERT INTO bulk_jobs'))).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses age-gate-all the same way (the 18+ gate must not replace a case\'s withhold) (#290)', async () => {
    const { env, send } = makeBulkEnv({ id: 'case-b7', state: 'restricted_pending_user_response' });
    const response = await worker.fetch(
      enqueueRequest({ pubkey: VALID_PUBKEY, action: 'age-gate-all' }), env, ctx,
    );
    expect(response.status).toBe(409);
    const body = await response.json() as { code: string };
    expect(body.code).toBe('age_review_active');
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses delete-all the same way (no destructive job on an open case)', async () => {
    const { env, send } = makeBulkEnv({ id: 'case-b2', state: 'submitted_for_review' });
    const response = await worker.fetch(
      enqueueRequest({ pubkey: VALID_PUBKEY, action: 'delete-all' }), env, ctx,
    );
    expect(response.status).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });

  it('proceeds when the only age-review case is terminal (cleared)', async () => {
    const { env, send } = makeBulkEnv({ id: 'case-b3', state: 'cleared' });
    const response = await worker.fetch(
      enqueueRequest({ pubkey: VALID_PUBKEY, action: 'age-restrict-all' }), env, ctx,
    );
    expect(response.status).toBe(200);
    const body = await response.json() as { success: boolean; jobId: string };
    expect(body.success).toBe(true);
    expect(body.jobId).toMatch(/^[0-9a-f-]{36}$/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  // delete-kind sits with delete-all: it only deletes.
  it.each([
    ['age-restrict-all', {}],
    ['delete-all', {}],
    ['delete-kind', { kind: 1 }],
  ])(
    'fails open for %s when the case lookup throws (transient D1 error must not block moderation)',
    async (action, extra) => {
      const { env, send } = makeBulkEnv({ id: 'case-b4', state: 'restricted_pending_user_response' }, { lookupThrows: true });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const response = await worker.fetch(
        enqueueRequest({ pubkey: VALID_PUBKEY, action, ...extra }), env, ctx,
      );
      expect(response.status).toBe(200);
      expect(send).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
    },
  );

  // The loosening actions fail closed instead: unchecked, age-gate-all would
  // swap a suspected minor's withhold for an 18+ gate that serves the videos to
  // signed-in viewers, and un-age-restrict-all would lift the withhold (#290).
  it.each(['age-gate-all', 'un-age-restrict-all'])(
    'refuses %s when the case lookup throws, rather than loosening an unchecked account (#290)',
    async (action) => {
      const { env, executed, send } = makeBulkEnv({ id: 'case-b6', state: 'restricted_pending_user_response' }, { lookupThrows: true });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const response = await worker.fetch(
        enqueueRequest({ pubkey: VALID_PUBKEY, action }), env, ctx,
      );
      expect(response.status).toBe(503);
      const body = await response.json() as { code: string };
      expect(body.code).toBe('age_review_check_failed');
      expect(executed.some((sql) => sql.includes('INSERT INTO bulk_jobs'))).toBe(false);
      expect(send).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    },
  );

  it('still enqueues age-gate-all when the lookup succeeds and finds no open case', async () => {
    const { env, send } = makeBulkEnv(null);
    const response = await worker.fetch(
      enqueueRequest({ pubkey: VALID_PUBKEY, action: 'age-gate-all' }), env, ctx,
    );
    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses a kind-scoped delete the same way', async () => {
    const { env, send } = makeBulkEnv({ id: 'case-b6', state: 'submitted_for_review' });
    const response = await worker.fetch(
      enqueueRequest({ pubkey: VALID_PUBKEY, action: 'delete-kind', kind: 1 }), env, ctx,
    );
    expect(response.status).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves validation to the handler: malformed pubkey is a 400, not a guard error', async () => {
    const { env, send } = makeBulkEnv({ id: 'case-b5', state: 'restricted_pending_user_response' });
    const response = await worker.fetch(
      enqueueRequest({ pubkey: 'not-a-pubkey', action: 'age-restrict-all' }), env, ctx,
    );
    expect(response.status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('bulk-moderate kind-counts route', () => {
  const VALID_PUBKEY = 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234';
  const env = {
    ALLOWED_ORIGINS: 'https://app.divine.video',
    RELAY_URL: 'wss://relay.divine.video',
    ADMIN_API_KEY: 'test-admin-key',
    NOSTR_NSEC: TEST_NSEC,
  } as never;

  function countsRequest(pubkey: string, headers: Record<string, string> = { 'X-Admin-Key': 'test-admin-key' }): Request {
    return new Request(`https://api-relay-prod.divine.video/api/bulk-moderate/kind-counts?pubkey=${pubkey}`, {
      headers: { Origin: 'https://app.divine.video', ...headers },
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it('requires admin auth (401 without an admin key)', async () => {
    const response = await worker.fetch(countsRequest(VALID_PUBKEY, {}), env, ctx);
    expect(response.status).toBe(401);
  });

  it('returns the per-kind counts for the pubkey in the query string', async () => {
    const { reqs } = relayFake([{ id: 'e1', pubkey: VALID_PUBKEY, kind: 22, created_at: 2 }]);

    const response = await worker.fetch(countsRequest(VALID_PUBKEY), env, ctx);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ counts: { 22: 1 }, complete: true });
    expect(reqs).toEqual([expect.objectContaining({ authors: [VALID_PUBKEY] })]);
  });
});

// #299: the notes routes. The SQL behind them is pinned on real SQLite in
// test/bulk-job-notes.d1.test.ts; this pins that the router hands each one the
// decoded path segment and the query parameters.
describe('bulk-moderate notes routes', () => {
  const CASE_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const binds: unknown[][] = [];
  const db = {
    prepare: (sql: string) => {
      const stmt = {
        bind: (...args: unknown[]) => { binds.push([sql, ...args]); return stmt; },
        run: async () => ({ meta: { changes: 0 } }),
        first: async () => (/SELECT job_id, created_at FROM bulk_job_notes/.test(sql)
          ? { job_id: `age-review:${CASE_ID}:3:cleared`, created_at: '2026-10-14T09:00:00.000Z' }
          : null),
        all: async () => ({ results: [{ id: 5, sha256: 'e'.repeat(64), kind: 'still-hidden', owner: null }] }),
      };
      return stmt;
    },
  };
  const env = {
    ALLOWED_ORIGINS: 'https://app.divine.video',
    RELAY_URL: 'wss://relay.divine.video',
    ADMIN_API_KEY: 'test-admin-key',
    NOSTR_NSEC: TEST_NSEC,
    DB: db,
  } as never;
  const get = (path: string, headers: Record<string, string> = { 'X-Admin-Key': 'test-admin-key' }) =>
    worker.fetch(new Request(`https://api-relay-prod.divine.video${path}`, { headers: { Origin: 'https://app.divine.video', ...headers } }), env, ctx);

  beforeEach(() => { binds.length = 0; });

  it.each([`/api/bulk-moderate/case-notes/${CASE_ID}`, '/api/bulk-moderate/notes/job-1'])('requires admin auth for %s', async (path) => {
    expect((await get(path, {})).status).toBe(401);
  });

  it("answers an age-review case's latest notes key, scanning only that case's range", async () => {
    const res = await get(`/api/bulk-moderate/case-notes/${CASE_ID}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobId: `age-review:${CASE_ID}:3:cleared`, state: 'cleared', keptAt: '2026-10-14T09:00:00.000Z' });
    expect(binds).toContainEqual([expect.stringContaining('FROM bulk_job_notes WHERE job_id >= ?'), `age-review:${CASE_ID}:`, `age-review:${CASE_ID};`]);
  });

  it('pages a job\'s notes from the cursor and limit it is given', async () => {
    const res = await get('/api/bulk-moderate/notes/age-review%3Acase-1%3A3%3Acleared?after=4&limit=2');
    expect(res.status).toBe(200);
    expect(binds).toContainEqual([expect.stringContaining('FROM bulk_job_notes'), 'age-review:case-1:3:cleared', 4, 3]);
    expect(await res.json()).toEqual({ notes: [{ kind: 'still-hidden', sha256: 'e'.repeat(64) }], next: null });
  });
});

describe('summarize-user cache validation', () => {
  const FALLBACK_SUMMARY = 'Unable to analyze user behavior at this time.';

  function makeSummarizeEnv(
    cached: string | null,
    opts: { anthropicKey?: string; getThrows?: boolean; putThrows?: boolean } = {},
  ) {
    const kv = {
      get: vi.fn(async () => {
        if (opts.getThrows) throw new Error('KV read down');
        return cached;
      }),
      put: vi.fn(async () => {
        if (opts.putThrows) throw new Error('KV write down');
      }),
    };
    const env = {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      ANTHROPIC_API_KEY: opts.anthropicKey,
      KV: kv,
    } as never;
    return { env, kv };
  }

  // Stub the Anthropic call so a regeneration returns a known summary. Lets a
  // test tell "served from cache / fallback" apart from "actually regenerated".
  function stubModel(summaryJson: string) {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ content: [{ type: 'text', text: summaryJson }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function summarizeRequest() {
    return new Request('https://api-relay-prod.divine.video/api/summarize-user', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': 'test-admin-key',
        Origin: 'https://app.divine.video',
      },
      body: JSON.stringify({ pubkey: 'abc', recentPosts: [], existingLabels: [], reportHistory: [] }),
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('serves a valid cached summary unchanged, without regenerating', async () => {
    const { env, kv } = makeSummarizeEnv(JSON.stringify({ summary: 'cached ok', riskLevel: 'high' }));
    const response = await worker.fetch(summarizeRequest(), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ summary: 'cached ok', riskLevel: 'high' });
    expect(kv.get).toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('re-validates a well-formed cached entry on read: clamps riskLevel, strips extras, serves it', async () => {
    // Valid non-blank summary but out-of-enum riskLevel + an extra key (e.g. a
    // pre-#169 entry). This is served (not regenerated) with the summary text
    // intact and only the schema tightened. No Anthropic key proves no regen.
    const stale = JSON.stringify({ summary: 'stale but real', riskLevel: 'severe', injected: 'ignore me' });
    const { env, kv } = makeSummarizeEnv(stale);
    const response = await worker.fetch(summarizeRequest(), env, ctx);
    expect(await response.json()).toEqual({ summary: 'stale but real', riskLevel: 'unknown' });
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('regenerates instead of serving a cached entry that fails normalization', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Blank summary -> normalizes to null. Without an Anthropic key the
    // regeneration fails into the fallback, whose summary text differs from the
    // cached one, proving the stale entry was not served.
    const { env } = makeSummarizeEnv(JSON.stringify({ summary: '', riskLevel: 'critical' }));
    const response = await worker.fetch(summarizeRequest(), env, ctx);
    const body = await response.json() as { summary: string; riskLevel: string };
    expect(body.summary).toBe(FALLBACK_SUMMARY); // fell through, did not serve the blank cached entry
    expect(body.riskLevel).toBe('unknown');
  });

  it('regenerates instead of serving an unparseable cached entry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { env, kv } = makeSummarizeEnv('this is not json');
    const response = await worker.fetch(summarizeRequest(), env, ctx);
    const body = await response.json() as { summary: string; riskLevel: string };
    expect(body.summary).toBe(FALLBACK_SUMMARY); // did not serve the raw cached string
    expect(body.riskLevel).toBe('unknown');
    expect(kv.put).not.toHaveBeenCalled();       // fallback path never caches
  });

  it('degrades to regeneration when the cache read throws, not the error card', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = stubModel('{"summary":"fresh","riskLevel":"low"}');
    const { env } = makeSummarizeEnv(null, { anthropicKey: 'test-key', getThrows: true });
    const response = await worker.fetch(summarizeRequest(), env, ctx);
    expect(await response.json()).toEqual({ summary: 'fresh', riskLevel: 'low' }); // regenerated, not fallback
    expect(fetchMock).toHaveBeenCalled();
  });

  it('returns the generated summary even when the cache write throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubModel('{"summary":"fresh","riskLevel":"low"}');
    const { env, kv } = makeSummarizeEnv(null, { anthropicKey: 'test-key', putThrows: true });
    const response = await worker.fetch(summarizeRequest(), env, ctx);
    expect(await response.json()).toEqual({ summary: 'fresh', riskLevel: 'low' }); // write failure did not collapse it
    expect(kv.put).toHaveBeenCalled();
  });
});

describe('mobile NIP-98 endpoint host allowlist (#173)', () => {
  const OWN_HOST_URL = 'https://api-relay-prod.divine.video/v1/account/moderation-status';
  const PUBLIC_HOST_URL = 'https://api.divine.video/v1/account/moderation-status';

  function nip98Header(u: string): string {
    const sk = generateSecretKey();
    const evt = finalizeEvent(
      { kind: 27235, content: '', tags: [['u', u], ['method', 'GET']], created_at: Math.floor(Date.now() / 1000) },
      sk,
    );
    return 'Nostr ' + btoa(JSON.stringify(evt));
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // No DB in env → handleGetModerationStatus fails open to 200 (age-review.ts:581-584),
  // so a 200 here proves the auth gate passed, with no D1 harness needed. The
  // fail-open path logs an expected `[age-review] DB not available` warning;
  // silence it so the suite output stays clean.
  it('accepts a public-host-signed request when the host is allowlisted (the fix, end-to-end)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await worker.fetch(
      new Request(OWN_HOST_URL, { method: 'GET', headers: { Authorization: nip98Header(PUBLIC_HOST_URL) } }),
      { NIP98_PUBLIC_HOST_ALLOWLIST: 'api.divine.video' } as never,
      ctx,
    );
    expect(res.status).toBe(200);
  });

  // Config is user-edited free text (unlike URL.hostname, which the platform always
  // lowercases), so a mixed-case entry must still normalize to match at compare time.
  it('accepts a public host configured with mixed case (config is case-insensitive)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await worker.fetch(
      new Request(OWN_HOST_URL, { method: 'GET', headers: { Authorization: nip98Header(PUBLIC_HOST_URL) } }),
      { NIP98_PUBLIC_HOST_ALLOWLIST: 'API.Divine.Video' } as never,
      ctx,
    );
    expect(res.status).toBe(200);
  });

  it('accepts an own-host-signed request with no allowlist configured (regression)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await worker.fetch(
      new Request(OWN_HOST_URL, { method: 'GET', headers: { Authorization: nip98Header(OWN_HOST_URL) } }),
      {} as never,
      ctx,
    );
    expect(res.status).toBe(200);
  });

  it('rejects a public-host-signed request when the host is NOT allowlisted', async () => {
    const res = await worker.fetch(
      new Request(OWN_HOST_URL, { method: 'GET', headers: { Authorization: nip98Header(PUBLIC_HOST_URL) } }),
      {} as never,
      ctx,
    );
    expect(res.status).toBe(401);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ success: false, error: expect.any(String) });
    expect(body).not.toHaveProperty('minorReviewCase');
    expect(JSON.stringify(body)).not.toContain('responseDeadline');
  });
});

describe('zendesk pre-auth canonical public host', () => {
  const OWN_HOST_PREAUTH_URL = 'https://api-relay-prod.divine.video/api/zendesk/pre-auth';
  const PUBLIC_HOST_PREAUTH_URL = 'https://api.divine.video/api/zendesk/pre-auth';

  // Tolerates ensureSchemaOnce's DDL and the pre-auth nonce INSERT as async
  // no-ops; the response proves canonical-host auth reached token issuance.
  function makeZendeskDb() {
    const statement = (): { bind: () => unknown; run: () => Promise<{ success: boolean }>; first: () => Promise<null> } => ({
      bind: () => statement(),
      run: async () => ({ success: true }),
      first: async () => null,
    });
    return { prepare: statement };
  }

  function preAuthRequest(signedUrl: string): Request {
    const sk = generateSecretKey();
    const evt = finalizeEvent(
      {
        kind: 27235,
        content: '',
        tags: [['u', signedUrl], ['method', 'POST']],
        created_at: Math.floor(Date.now() / 1000),
      },
      sk,
    );
    return new Request(OWN_HOST_PREAUTH_URL, {
      method: 'POST',
      headers: { Authorization: 'Nostr ' + btoa(JSON.stringify(evt)) },
    });
  }

  it('accepts a public-host-signed request when the host is allowlisted', async () => {
    const res = await worker.fetch(
      preAuthRequest(PUBLIC_HOST_PREAUTH_URL),
      {
        ZENDESK_PREAUTH_SECRET: 'test-secret',
        DB: makeZendeskDb(),
        NIP98_PUBLIC_HOST_ALLOWLIST: 'api.divine.video',
      } as never,
      ctx,
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      success: true,
      token: expect.any(String),
    });
  });

  it('rejects a public-host-signed request when the host is not allowlisted', async () => {
    const res = await worker.fetch(
      preAuthRequest(PUBLIC_HOST_PREAUTH_URL),
      {
        ZENDESK_PREAUTH_SECRET: 'test-secret',
        DB: makeZendeskDb(),
      } as never,
      ctx,
    );

    expect(res.status).toBe(401);
  });

  it('keeps accepting an own-host-signed request without an allowlist', async () => {
    const res = await worker.fetch(
      preAuthRequest(OWN_HOST_PREAUTH_URL),
      {
        ZENDESK_PREAUTH_SECRET: 'test-secret',
        DB: makeZendeskDb(),
      } as never,
      ctx,
    );

    expect(res.status).toBe(200);
  });
});

// -- scheduled() DB-unavailable alert (#197) ----------------------------------

describe('scheduled cron — DB-unavailable alert', () => {
  const scheduledEvent = {} as ScheduledEvent;

  // The REPORT_WATCHER keep-alive check runs before the DB block and returns
  // early if the binding is absent, so it must be present to exercise the DB
  // branch below.
  function makeReportWatcher() {
    return {
      idFromName: vi.fn().mockReturnValue('singleton-id'),
      get: vi.fn().mockReturnValue({
        fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: { running: true } }), { status: 200 })),
      }),
    };
  }

  // Tolerates ensureSchema's DDL and checkAgeReviewDeadlines' queries without
  // producing any rows, so the DB-present case exercises the real code path
  // without also triggering the deadline-alert Slack call.
  function makeTolerantDb() {
    const statement = (sql: string): unknown => ({
      bind: () => statement(sql),
      run: async () => ({ success: true, meta: { changes: 0 } }),
      first: async () => null,
      all: async () => ({ results: [] }),
    });
    return { prepare: statement };
  }

  beforeEach(() => {
    // scheduled() unconditionally logs a ReportWatcher status line; keep it
    // out of test stdout.
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends the DB-unavailable Slack alert (with environment) when the DB binding is absent', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const cronEnv = {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      REPORT_WATCHER: makeReportWatcher(),
      SLACK_WEBHOOK_URL: 'https://hooks.slack.com/test',
      ENVIRONMENT: 'staging',
      // DB intentionally absent
    } as never;

    await worker.scheduled(scheduledEvent, cronEnv, ctx);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe('https://hooks.slack.com/test');
    const options = mockFetch.mock.calls[0][1] as { body: string };
    const payload = JSON.parse(options.body) as { text: string };
    expect(payload.text).toContain('[staging]');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('D1 UNAVAILABLE'));
  });

  it('defaults the environment to "unknown" when ENVIRONMENT is not configured', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const cronEnv = {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      REPORT_WATCHER: makeReportWatcher(),
      SLACK_WEBHOOK_URL: 'https://hooks.slack.com/test',
      // ENVIRONMENT and DB both intentionally absent
    } as never;

    await worker.scheduled(scheduledEvent, cronEnv, ctx);

    const options = mockFetch.mock.calls[0][1] as { body: string };
    const payload = JSON.parse(options.body) as { text: string };
    expect(payload.text).toContain('[unknown]');
  });

  it('sends the DB-unavailable alert even when REPORT_WATCHER is not configured', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const cronEnv = {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      SLACK_WEBHOOK_URL: 'https://hooks.slack.com/test',
      // REPORT_WATCHER and DB both intentionally absent
    } as never;

    await worker.scheduled(scheduledEvent, cronEnv, ctx);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe('https://hooks.slack.com/test');
  });

  it('does not send the DB-unavailable alert when the DB binding is present', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);

    const cronEnv = {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      REPORT_WATCHER: makeReportWatcher(),
      SLACK_WEBHOOK_URL: 'https://hooks.slack.com/test',
      DB: makeTolerantDb(),
    } as never;

    await worker.scheduled(scheduledEvent, cronEnv, ctx);

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not send the DB-unavailable alert when no webhook is configured', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);

    const cronEnv = {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      REPORT_WATCHER: makeReportWatcher(),
      // SLACK_WEBHOOK_URL intentionally absent, DB absent too
    } as never;

    await worker.scheduled(scheduledEvent, cronEnv, ctx);

    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// -- scheduled() restart catch-up ---------------------------------------------

describe('scheduled cron — restart catch-up', () => {
  const zeroSummary = {
    lifted: 0, alreadyLifted: 0, cancelledByBan: 0, waiting: 0, failed: 0, keycastSettled: 0, recovered: 0,
    dueForManualLift: 0,
  };
  const tolerantDb = () => {
    const statement = (): unknown => ({
      bind: () => statement(),
      run: async () => ({ success: true, meta: { changes: 0 } }),
      first: async () => null,
      all: async () => ({ results: [] }),
    });
    return { prepare: statement };
  };

  function watcherCalls(catchUp: () => Promise<Response>, order: string[] = []) {
    const paths: string[] = [];
    const doFetch = vi.fn(async (request: Request) => {
      const path = new URL(request.url).pathname;
      paths.push(`${request.method} ${path}`);
      order.push(path);
      if (path === '/internal/report-catchup') return catchUp();
      return Response.json({ status: { running: true } });
    });
    const binding = { idFromName: vi.fn().mockReturnValue('singleton-id'), get: vi.fn().mockReturnValue({ fetch: doFetch }) };
    return { paths, binding };
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks the ReportWatcher to resume catch-up after the other cron jobs, with only the label reconcile after it', async () => {
    const order: string[] = [];
    vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockImplementation(async () => {
      order.push('tick');
      return zeroSummary;
    });
    vi.spyOn(reportCleanup, 'maybeRunReportCleanup').mockImplementation(async () => {
      order.push('cleanup');
      return null;
    });
    vi.spyOn(labelIndex, 'maybeRunLabelReconcile').mockImplementation(async () => {
      order.push('labels');
      return null;
    });
    // The catch-up answers only when the test says so: the label reconcile must
    // wait for it to settle, not merely start after it was sent.
    let settleCatchUp!: (response: Response) => void;
    const catchUpResponse = new Promise<Response>(resolve => { settleCatchUp = resolve; });
    const { paths, binding } = watcherCalls(() => catchUpResponse, order);
    const env = {
      ALLOWED_ORIGINS: 'https://app.divine.video', RELAY_URL: 'wss://relay.divine.video', ENVIRONMENT: 'test',
      DB: tolerantDb(), REPORT_WATCHER: binding, LABEL_INDEX_SYNC: 'true',
    } as never;

    const run = worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent, env, ctx);
    await vi.waitFor(() => expect(order).toContain('/internal/report-catchup'));
    for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(order).not.toContain('labels');

    settleCatchUp(Response.json({ ran: false }));
    await run;

    expect(order).toEqual(['/internal/sexual-quarantine-maintenance', 'tick', 'cleanup', '/internal/report-catchup', 'labels']);
    expect(paths).toEqual(['POST /internal/sexual-quarantine-maintenance', 'POST /internal/report-catchup']);
  });

  it('observes a deliberate stop that landed during the other scheduled jobs', async () => {
    vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);
    vi.spyOn(reportCleanup, 'maybeRunReportCleanup').mockResolvedValue(null);
    const collect = vi.spyOn(today, 'collectToday').mockResolvedValue(undefined);
    const status = { running: false, connected: false, deliberatelyStoppedAt: Date.now() };
    const { binding } = watcherCalls(async () => Response.json({ ran: false, intakeReady: false, status }));
    const env = { DB: tolerantDb(), REPORT_WATCHER: binding } as never;
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent, env, ctx);
    expect(collect.mock.calls[0][1]).toMatchObject({ status, caughtUp: false });
  });

  it('trusts report counts only while the relay connection that caught up is still the current one', async () => {
    vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);
    vi.spyOn(reportCleanup, 'maybeRunReportCleanup').mockResolvedValue(null);
    const collect = vi.spyOn(today, 'collectToday').mockResolvedValue(undefined);
    const status = { running: true, connected: true };
    let catchUpGeneration: string | null = 'connection-1';
    let coverageGeneration: string | null = 'connection-1';
    let coveragePartial = false;
    const paths: string[] = [];
    const doFetch = vi.fn(async (request: Request) => {
      const path = new URL(request.url).pathname;
      paths.push(`${request.method} ${path}`);
      if (path === '/internal/report-catchup') {
        return Response.json({ ran: false, complete: true, intakeReady: true, partial: false, status, generation: catchUpGeneration });
      }
      if (path === '/internal/report-coverage') {
        return Response.json({ status, generation: coverageGeneration, partial: coveragePartial });
      }
      return Response.json({ status });
    });
    const binding = { idFromName: vi.fn().mockReturnValue('singleton-id'), get: vi.fn().mockReturnValue({ fetch: doFetch }) };
    const run = () => worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent,
      { DB: tolerantDb(), REPORT_WATCHER: binding } as never, ctx);

    await run();
    const check = collect.mock.calls[0][1]!;
    expect(check.caughtUp).toBe(true);
    expect(await check.confirm!()).toEqual({ status, same: true, partial: false });
    expect(paths).toContain('GET /internal/report-coverage');
    // A coverage warning recorded during the D1 read makes the counts partial.
    coveragePartial = true;
    expect(await check.confirm!()).toMatchObject({ same: true, partial: true });
    coveragePartial = false;
    coverageGeneration = 'connection-2';
    expect(await check.confirm!()).toMatchObject({ same: false });
    coverageGeneration = null;
    expect(await check.confirm!()).toMatchObject({ same: false });

    // A ready verdict without a generation cannot be confirmed later.
    catchUpGeneration = null;
    await run();
    expect(collect.mock.calls[1][1]).toMatchObject({ caughtUp: false });
  });

  it('claims the daily report cleanup at the cron scheduled time, not the later wall clock', async () => {
    vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);
    const cleanup = vi.spyOn(reportCleanup, 'maybeRunReportCleanup').mockResolvedValue(null);
    const { binding } = watcherCalls(async () => Response.json({ ran: false }));
    const env = {
      ALLOWED_ORIGINS: 'https://app.divine.video', RELAY_URL: 'wss://relay.divine.video', ENVIRONMENT: 'test',
      DB: tolerantDb(), REPORT_WATCHER: binding,
    } as never;
    const scheduledTime = Date.UTC(2026, 10, 20, 14, 5);
    // Earlier cron jobs take a variable time, so the wall clock is later than the cron mark.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(scheduledTime + 37_000);
    try {
      await worker.scheduled({ scheduledTime } as ScheduledEvent, env, ctx);
    } finally {
      vi.useRealTimers();
    }

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup.mock.calls[0][2]).toBe(Math.floor(scheduledTime / 1000));
  });

  it('a failed catch-up call does not fail the cron', async () => {
    const tick = vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);
    const { paths, binding } = watcherCalls(async () => { throw new Error('catch-up down'); });
    const env = {
      ALLOWED_ORIGINS: 'https://app.divine.video', RELAY_URL: 'wss://relay.divine.video', ENVIRONMENT: 'test',
      DB: tolerantDb(), REPORT_WATCHER: binding,
    } as never;

    await expect(worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent, env, ctx)).resolves.toBeUndefined();

    expect(paths).toContain('POST /internal/report-catchup');
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('a failing report cleanup does not stop catch-up and logs no error detail', async () => {
    vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);
    vi.spyOn(reportCleanup, 'maybeRunReportCleanup').mockRejectedValue(new Error('secret detail'));
    const { paths, binding } = watcherCalls(async () => Response.json({ ran: false }));
    const env = {
      ALLOWED_ORIGINS: 'https://app.divine.video', RELAY_URL: 'wss://relay.divine.video', ENVIRONMENT: 'test',
      DB: tolerantDb(), REPORT_WATCHER: binding,
    } as never;

    await expect(worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent, env, ctx)).resolves.toBeUndefined();

    const calls = vi.mocked(console.error).mock.calls;
    expect(calls.some(c => String(c[0]).includes('Report copy cleanup failed'))).toBe(true);
    // JSON.stringify(new Error(..)) is '{}', so render each argument's message explicitly.
    const logged = calls.flat().map(a => (a instanceof Error ? `${a.name} ${a.message}` : String(a))).join(' ');
    expect(logged).not.toContain('secret detail');
    expect(paths).toContain('POST /internal/report-catchup');
  });
});

// -- scheduled() label reconcile ----------------------------------------------

describe('scheduled cron — label reconcile', () => {
  const zeroSummary = {
    lifted: 0, alreadyLifted: 0, cancelledByBan: 0, waiting: 0, failed: 0, keycastSettled: 0, recovered: 0,
    dueForManualLift: 0,
  };
  const tolerantDb = () => {
    const statement = (): unknown => ({
      bind: () => statement(),
      run: async () => ({ success: true, meta: { changes: 0 } }),
      first: async () => null,
      all: async () => ({ results: [] }),
    });
    return { prepare: statement };
  };
  // The sync switch on, so the reconcile is reached, unless a test turns it off.
  const env = (overrides: Record<string, unknown> = {}) => ({
    ALLOWED_ORIGINS: 'https://app.divine.video', RELAY_URL: 'wss://relay.divine.video', ENVIRONMENT: 'test',
    DB: tolerantDb(), LABEL_INDEX_SYNC: 'true', ...overrides,
  }) as never;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);
    vi.spyOn(reportCleanup, 'maybeRunReportCleanup').mockResolvedValue(null);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs at the cron scheduled time, not the later wall clock', async () => {
    const reconcile = vi.spyOn(labelIndex, 'maybeRunLabelReconcile').mockResolvedValue(null);
    const scheduledTime = Date.UTC(2026, 10, 20, 14, 5);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(scheduledTime + 41_000);
    try {
      await worker.scheduled({ scheduledTime } as ScheduledEvent, env(), ctx);
    } finally {
      vi.useRealTimers();
    }
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile.mock.calls[0][1]).toBe(Math.floor(scheduledTime / 1000));
  });

  it('forwards the sync switch, relay, signing key and DB', async () => {
    const reconcile = vi.spyOn(labelIndex, 'maybeRunLabelReconcile').mockResolvedValue(null);
    const db = tolerantDb();
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent,
      env({ DB: db, LABEL_INDEX_SYNC: 'true', NOSTR_NSEC: 'nsec-under-test' }), ctx);
    expect(reconcile.mock.calls[0][0]).toEqual({
      DB: db, RELAY_URL: 'wss://relay.divine.video', NOSTR_NSEC: 'nsec-under-test', LABEL_INDEX_SYNC: 'true',
    });
  });

  it('a failing reconcile does not fail the cron and logs no error detail', async () => {
    vi.spyOn(labelIndex, 'maybeRunLabelReconcile').mockRejectedValue(new Error('secret detail'));

    await expect(worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent, env(), ctx))
      .resolves.toBeUndefined();

    const calls = vi.mocked(console.error).mock.calls;
    expect(calls.some(c => String(c[0]).includes('Label reconcile failed'))).toBe(true);
    const logged = calls.flat().map(a => (a instanceof Error ? `${a.name} ${a.message}` : String(a))).join(' ');
    expect(logged).not.toContain('secret detail');
  });

  // With the sync switch off the label block must not touch D1 at all. The
  // schema step is the observable one: it fails here, so a label block entered
  // with the switch off would log a reconcile failure.
  it('with the sync switch off, runs no label schema step and logs nothing', async () => {
    // A fresh module: ensureSchemaOnce remembers success per isolate, and an
    // earlier test has already run it.
    vi.resetModules();
    const fresh = (await import('./index')).default;
    const base = tolerantDb();
    const db = {
      prepare: (sql: string) => {
        if (/CREATE TABLE/i.test(sql)) throw new Error('schema down');
        return base.prepare();
      },
    };

    for (const sync of [undefined, 'false']) {
      vi.mocked(console.error).mockClear();
      await fresh.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent,
        env({ DB: db, LABEL_INDEX_SYNC: sync }), ctx);
      const lines = vi.mocked(console.error).mock.calls.map(c => String(c[0]));
      expect(lines.some(l => l.includes('Label reconcile')), String(sync)).toBe(false);
    }
  });

  it('is skipped without a D1 binding', async () => {
    const reconcile = vi.spyOn(labelIndex, 'maybeRunLabelReconcile').mockResolvedValue(null);
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent, env({ DB: undefined }), ctx);
    expect(reconcile).not.toHaveBeenCalled();
  });
});

// -- scheduled() timed-suspension tick (#263) ----------------------------------

describe('scheduled cron — timed-suspension tick', () => {
  const zeroSummary = {
    lifted: 0, alreadyLifted: 0, cancelledByBan: 0, waiting: 0, failed: 0, keycastSettled: 0, recovered: 0,
    dueForManualLift: 0,
  };

  function recordingDb() {
    const sqls: string[] = [];
    const statement = (sql: string): unknown => ({
      bind: () => statement(sql),
      run: async () => ({ success: true, meta: { changes: 0 } }),
      first: async () => null,
      all: async () => ({ results: [] }),
    });
    return { sqls, db: { prepare: (sql: string) => { sqls.push(sql); return statement(sql); } } };
  }

  function cronEnv(db: unknown) {
    return {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      ENVIRONMENT: 'test',
      DB: db,
    } as never;
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps generic ban messages off the deadline job', async () => {
    const check = vi.spyOn(ageReview, 'checkAgeReviewDeadlines').mockResolvedValue(undefined);
    vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);

    await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent, cronEnv(recordingDb().db), ctx);

    expect(check).toHaveBeenCalledWith(expect.anything());
  });

  it('runs the tick even when the age-review deadline check throws', async () => {
    vi.spyOn(ageReview, 'checkAgeReviewDeadlines').mockRejectedValue(new Error('deadline check down'));
    const tick = vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);

    await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent, cronEnv(recordingDb().db), ctx);

    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('runs the tick after the retention scan has finished', async () => {
    const order: string[] = [];
    vi.spyOn(retention, 'runRetentionDisposal').mockImplementation(async () => {
      order.push('retention');
      return {
        claimLinksCleared: 0, casesRedacted: 0, casesDeleted: 0, projectionsDeleted: 0, bindingsDeleted: 0,
        operationsCompacted: 0, subjectsDeleted: 0, privateReportsRedacted: 0, suspensionNotesDeleted: 0,
      } as never;
    });
    vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockImplementation(async () => {
      order.push('tick');
      return zeroSummary;
    });

    await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 0) } as ScheduledEvent, cronEnv(recordingDb().db), ctx);

    expect(order).toEqual(['retention', 'tick']);
  });

  it('a failing tick does not stop the retention scan', async () => {
    vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockRejectedValue(new Error('tick down'));
    const disposal = vi.spyOn(retention, 'runRetentionDisposal').mockResolvedValue({
      claimLinksCleared: 0, casesRedacted: 0, casesDeleted: 0, projectionsDeleted: 0, bindingsDeleted: 0,
      operationsCompacted: 0, subjectsDeleted: 0, privateReportsRedacted: 0, suspensionNotesDeleted: 0,
    } as never);

    await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 0) } as ScheduledEvent, cronEnv(recordingDb().db), ctx);

    expect(disposal).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.error).mock.calls.some(call =>
      String(call[0]).includes('[scheduled] Timed suspension tick failed'))).toBe(true);
  });

  it('logs the summary only when something changed', async () => {
    const tick = vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);
    const event = { scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent;
    const tickLogs = () => vi.mocked(console.log).mock.calls.filter(call =>
      String(call[0]).includes('[scheduled] Timed suspension tick'));

    await worker.scheduled(event, cronEnv(recordingDb().db), ctx);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(tickLogs()).toHaveLength(0);

    tick.mockResolvedValue({ ...zeroSummary, lifted: 1 });
    await worker.scheduled(event, cronEnv(recordingDb().db), ctx);
    expect(tickLogs()).toHaveLength(1);
    expect(String(tickLogs()[0][0])).toContain('"lifted":1');

    tick.mockResolvedValue({ ...zeroSummary, dueForManualLift: 1 });
    await worker.scheduled(event, cronEnv(recordingDb().db), ctx);
    expect(tickLogs()).toHaveLength(2);
    expect(String(tickLogs()[1][0])).toContain('"dueForManualLift":1');
  });

  it.each([
    { which: 'notify', timeoutMs: 15_000 },
    { which: 'keycast', timeoutMs: 10_000 },
  ])('stops waiting on a hung $which call after $timeoutMs ms', async ({ which, timeoutMs }) => {
    const tick = vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);
    const hung = vi.fn((_req: Request) => new Promise<Response>(() => {}));
    const env = {
      ...(cronEnv(recordingDb().db) as object), MODERATION_API: { fetch: hung }, MODERATION_ADMIN_URL: 'https://m.example.test',
      SERVICE_API_TOKEN: 't', KEYCAST_URL: 'https://login.example.test', KEYCAST_SERVICE_TOKEN: 't',
    } as never;
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent, env, ctx);
    const io = tick.mock.calls[0][1];
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
    vi.useFakeTimers();
    try {
      let outcome: unknown = 'waiting';
      const call: Promise<unknown> = which === 'notify'
        ? io.notifyOutcome('ab'.repeat(32), 'ACCOUNT_RESTORED', 'r')
        : io.keycastActivate('ab'.repeat(32), undefined, { expectedStatus: 'suspended' });
      call.then(v => { outcome = v; }, e => { outcome = e; });
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(outcome).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      if (which === 'notify') {
        // It may still have gone out: an answer of its own, never a rejection.
        expect(outcome).toBe('timed_out');
        // The request the binding was given is aborted too.
        expect(hung.mock.calls[0][0].signal.aborted).toBe(true);
      } else {
        expect(outcome).toMatchObject({ success: false, error: expect.stringContaining('timed out') });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes the automatic-lift switch through to the tick, as set', async () => {
    const tick = vi.spyOn(timedSuspensions, 'runTimedSuspensionTick').mockResolvedValue(zeroSummary);
    const event = { scheduledTime: Date.UTC(2026, 10, 20, 14, 5) } as ScheduledEvent;
    const withSwitch = (value: string) =>
      ({ ...(cronEnv(recordingDb().db) as object), TIMED_SUSPENSION_AUTO_LIFT_ENABLED: value }) as never;

    await worker.scheduled(event, withSwitch('true'), ctx);
    await worker.scheduled(event, withSwitch('false'), ctx);

    expect(tick.mock.calls.map(c => c[0].TIMED_SUSPENSION_AUTO_LIFT_ENABLED)).toEqual(['true', 'false']);
  });
});

describe('GET /api/decisions truncation reporting (#221)', () => {
  function makeDecisionsEnv(rowCount: number) {
    const rows = Array.from({ length: rowCount }, (_, i) => ({
      id: rowCount - i,
      target_type: 'pubkey',
      target_id: 'a'.repeat(64),
      action: 'dismissed',
      // Newest first, one second apart, so the oldest returned row is predictable.
      created_at: `2026-06-${String(14 + Math.floor(i / 100)).padStart(2, '0')} 00:00:${String(i % 60).padStart(2, '0')}`,
    }));
    return {
      ALLOWED_ORIGINS: 'https://app.divine.video',
      RELAY_URL: 'wss://relay.divine.video',
      ADMIN_API_KEY: 'test-admin-key',
      DB: {
        prepare: (_sql: string) => ({
          bind: (limit: number) => ({
            all: async () => ({ results: rows.slice(0, limit) }),
          }),
          run: async () => ({}),
          all: async () => ({ results: [] }),
        }),
      },
    } as never;
  }

  async function getDecisions(env: never) {
    return worker.fetch(
      new Request('https://api.example/api/decisions', {
        headers: { 'X-Admin-Key': 'test-admin-key' },
      }),
      env,
      ctx
    );
  }

  it('reports truncated with the oldest covered row when more than 1000 decisions exist', async () => {
    const res = await getDecisions(makeDecisionsEnv(1500));
    const body = await res.json() as { decisions: unknown[]; truncated: boolean; oldest_covered: string | null };

    expect(res.status).toBe(200);
    expect(body.decisions).toHaveLength(1000);
    expect(body.truncated).toBe(true);
    // The 1001st row must not leak out, and oldest_covered describes what DID come back.
    expect(body.oldest_covered).toBe('2026-06-23 00:00:39');
  });

  it('reports not truncated when the table fits under the cap', async () => {
    const res = await getDecisions(makeDecisionsEnv(3));
    const body = await res.json() as { decisions: unknown[]; truncated: boolean; oldest_covered: string | null };

    expect(body.decisions).toHaveLength(3);
    expect(body.truncated).toBe(false);
    expect(body.oldest_covered).toBe('2026-06-14 00:00:02');
  });

  // Exactly at the cap is the case the extra fetched row exists to get right:
  // 1000 rows is a COMPLETE window, not a truncated one. The query asks for
  // DECISIONS_LIMIT + 1 precisely so this can be told apart without a second
  // COUNT, and a `>=` here would throw the "history only reaches back to..."
  // banner on every corpus that happens to land on the boundary.
  it('does not flag truncation on a table of exactly 1000 decisions', async () => {
    const res = await getDecisions(makeDecisionsEnv(1000));
    const body = await res.json() as { decisions: unknown[]; truncated: boolean };

    expect(body.decisions).toHaveLength(1000);
    expect(body.truncated).toBe(false);
  });

  it('reports a null oldest_covered on an empty table rather than truncated', async () => {
    const res = await getDecisions(makeDecisionsEnv(0));
    const body = await res.json() as { decisions: unknown[]; truncated: boolean; oldest_covered: string | null };

    expect(body.decisions).toEqual([]);
    expect(body.truncated).toBe(false);
    expect(body.oldest_covered).toBeNull();
  });
});

describe('GET /api/resolution-labels truncation reporting (#221)', () => {
  // Minimal fake relay: accepts the REQ, replays the given events, then EOSE.
  // queryRelay() wires up via addEventListener (not onmessage/onopen properties),
  // so the stub must implement that dispatch — matching the pattern already used
  // for other queryRelay-backed tests in this repo (see human-decision.test.ts,
  // ReportWatcher.test.ts, zendesk-sync.test.ts). The brief's version used
  // onmessage/onopen properties, which queryRelay never assigns, so every test
  // silently hit the outer try/catch and got `success: false` instead of events.
  function stubRelay(events: Array<{ id: string; created_at: number; pubkey?: string }>) {
    class FakeWebSocket {
      private listeners: Map<string, Array<(event: unknown) => void>> = new Map();
      constructor(_url: string) {
        setTimeout(() => this.emit('open', {}), 0);
      }
      addEventListener(type: string, listener: (event: unknown) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type)!.push(listener);
      }
      send(raw: string) {
        const [, subId] = JSON.parse(raw) as [string, string];
        setTimeout(() => {
          for (const ev of events) {
            this.emit('message', { data: JSON.stringify(['EVENT', subId, ev]) });
          }
          this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
        }, 0);
      }
      close() { /* no-op */ }
      private emit(type: string, event: unknown) {
        for (const handler of this.listeners.get(type) || []) handler(event);
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket as never);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function getLabels() {
    return worker.fetch(
      new Request('https://api.example/api/resolution-labels', {
        headers: { 'X-Admin-Key': 'test-admin-key' },
      }),
      { ALLOWED_ORIGINS: 'https://app.divine.video', RELAY_URL: 'wss://relay.divine.video', ADMIN_API_KEY: 'test-admin-key', NOSTR_NSEC: TEST_NSEC } as never,
      ctx
    );
  }

  it('flags truncation when the relay fills the 500-event limit', async () => {
    stubRelay(Array.from({ length: 500 }, (_, i) => ({ id: String(i).padStart(64, '0'), pubkey: TEST_PUBKEY, created_at: 1_760_000_000 - i })));

    const body = await (await getLabels()).json() as { events: unknown[]; truncated: boolean; oldest_covered: number | null };

    expect(body.events).toHaveLength(500);
    expect(body.truncated).toBe(true);
    expect(body.oldest_covered).toBe(1_760_000_000 - 499);
  });

  it('does not flag truncation below the limit', async () => {
    stubRelay([
      { id: 'a'.repeat(64), pubkey: TEST_PUBKEY, created_at: 1_760_000_000 },
      { id: 'b'.repeat(64), pubkey: TEST_PUBKEY, created_at: 1_759_000_000 },
    ]);

    const body = await (await getLabels()).json() as { events: unknown[]; truncated: boolean; oldest_covered: number | null };

    expect(body.truncated).toBe(false);
    expect(body.oldest_covered).toBe(1_759_000_000);
  });

  // Resolution labels count only when the worker's own key signed them, or any
  // account that can publish a kind 1985 could hide reports from the queue.
  it('asks the relay only for labels signed by the worker key', async () => {
    const filters: Array<Record<string, unknown>> = [];
    class SpySocket {
      private l = new Map<string, Array<(e: unknown) => void>>();
      constructor(_u: string) { setTimeout(() => this.emit('open', {}), 0); }
      addEventListener(t: string, f: (e: unknown) => void) { this.l.set(t, [...(this.l.get(t) ?? []), f]); }
      send(raw: string) {
        const [, subId, filter] = JSON.parse(raw);
        filters.push(filter);
        setTimeout(() => this.emit('message', { data: JSON.stringify(['EOSE', subId]) }), 0);
      }
      close() {}
      private emit(t: string, e: unknown) { for (const h of this.l.get(t) ?? []) h(e); }
    }
    vi.stubGlobal('WebSocket', SpySocket as never);

    await getLabels();

    expect(filters[0].authors).toEqual([TEST_PUBKEY]);
  });

  it('reports truncation from the relay page, not from what survives the signer filter', async () => {
    stubRelay(Array.from({ length: 500 }, (_, i) => ({ id: String(i).padStart(64, '0'), pubkey: 'f'.repeat(64), created_at: 1_760_000_000 - i })));
    const body = await (await getLabels()).json() as { events: unknown[]; truncated: boolean; oldest_covered: number | null };
    expect(body.events).toEqual([]);
    expect(body.truncated).toBe(true);
    expect(body.oldest_covered).toBe(1_760_000_000 - 499);
  });

  it('drops a label signed by another key', async () => {
    stubRelay([
      { id: 'a'.repeat(64), pubkey: 'f'.repeat(64), created_at: 1_760_000_000 },
      { id: 'b'.repeat(64), pubkey: TEST_PUBKEY, created_at: 1_759_000_000 },
    ]);

    const body = await (await getLabels()).json() as { events: Array<{ id: string }> };

    expect(body.events.map((e) => e.id)).toEqual(['b'.repeat(64)]);
  });

  it('fails like a failed label source, without querying the relay, when the signing key is unresolved', async () => {
    const queried = vi.fn();
    vi.stubGlobal('WebSocket', class { constructor() { queried(); } } as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const noKeyEnv = { ALLOWED_ORIGINS: 'https://app.divine.video', RELAY_URL: 'wss://relay.divine.video', ADMIN_API_KEY: 'test-admin-key' } as never;

    for (const path of ['/api/resolution-labels', '/api/resolution-label-targets']) {
      const res = await worker.fetch(
        new Request(`https://api.example${path}`, { headers: { 'X-Admin-Key': 'test-admin-key' } }),
        noKeyEnv,
        ctx
      );
      const body = await res.json() as { success: boolean };
      expect(res.status, path).toBe(502);
      expect(body.success, path).toBe(false);
    }
    expect(queried).not.toHaveBeenCalled();
  });

  it('reports a null oldest_covered when the relay returns nothing', async () => {
    stubRelay([]);

    const body = await (await getLabels()).json() as { events: unknown[]; truncated: boolean; oldest_covered: number | null };

    expect(body.events).toEqual([]);
    expect(body.truncated).toBe(false);
    expect(body.oldest_covered).toBeNull();
  });
});

describe('GET /api/resolution-label-targets pages the relay (#273)', () => {
  // A relay that honours `limit` and `until` against a fixed corpus, and records
  // every filter it was asked for. The unit tests in resolution-labels.test.ts
  // drive the pager through an injected fetcher; this drives it through the real
  // handler, which is the only place the filter's `limit` and the pager's
  // `pageSize` meet.
  function stubPagingRelay(corpus: Array<{ id: string; created_at: number }>) {
    const filters: Array<{ limit?: number; until?: number }> = [];
    const sorted = [...corpus].sort((a, b) => b.created_at - a.created_at);

    class FakeWebSocket {
      private listeners: Map<string, Array<(event: unknown) => void>> = new Map();
      constructor(_url: string) {
        setTimeout(() => this.emit('open', {}), 0);
      }
      addEventListener(type: string, listener: (event: unknown) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type)!.push(listener);
      }
      send(raw: string) {
        const [, subId, filter] = JSON.parse(raw) as [string, string, { limit?: number; until?: number }];
        filters.push(filter);
        const eligible = filter.until === undefined
          ? sorted
          : sorted.filter((e) => e.created_at <= filter.until!);
        const page = eligible.slice(0, filter.limit ?? eligible.length);
        setTimeout(() => {
          for (const ev of page) {
            this.emit('message', { data: JSON.stringify(['EVENT', subId, { ...ev, pubkey: TEST_PUBKEY, tags: [['e', ev.id]] }]) });
          }
          this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
        }, 0);
      }
      close() { /* no-op */ }
      private emit(type: string, event: unknown) {
        for (const handler of this.listeners.get(type) || []) handler(event);
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket as never);
    return filters;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function getTargets() {
    return worker.fetch(
      new Request('https://api.example/api/resolution-label-targets', {
        headers: { 'X-Admin-Key': 'test-admin-key' },
      }),
      { ALLOWED_ORIGINS: 'https://app.divine.video', RELAY_URL: 'wss://relay.divine.video', ADMIN_API_KEY: 'test-admin-key', NOSTR_NSEC: TEST_NSEC } as never,
      ctx
    );
  }

  it('asks the relay for exactly the page size the pager treats as a full page', async () => {
    // These two values live in different places and nothing type-checks that they
    // agree. If the filter asked for fewer events than the pager's pageSize, every
    // page would look short, the walk would stop after one, and the endpoint would
    // silently report partial history as complete -- the exact failure it exists
    // to remove.
    const filters = stubPagingRelay([{ id: 'a'.repeat(64), created_at: 1_760_000_000 }]);

    await getTargets();

    expect(filters[0].limit).toBe(LABEL_PAGE_SIZE);
  });

  it('walks past a full page and returns targets from beyond it', async () => {
    const corpus = Array.from({ length: LABEL_PAGE_SIZE + 5 }, (_, i) => ({
      id: String(i).padStart(64, '0'),
      created_at: 1_760_000_000 - i,
    }));
    const filters = stubPagingRelay(corpus);

    const body = await (await getTargets()).json() as {
      targets: Array<{ type: string; value: string; at: number }>;
      truncated: boolean;
    };

    // A second REQ, cursored on the oldest of the first page.
    expect(filters).toHaveLength(2);
    expect(filters[1].until).toBe(1_760_000_000 - (LABEL_PAGE_SIZE - 1));

    // Every target, including the five only reachable on the second page.
    expect(body.targets).toHaveLength(LABEL_PAGE_SIZE + 5);
    expect(body.truncated).toBe(false);
    const oldest = String(LABEL_PAGE_SIZE + 4).padStart(64, '0');
    // `at` (#324) is the label's created_at, beside the fields an older frontend reads.
    expect(body.targets).toContainEqual({ type: 'event', value: oldest, at: 1_760_000_000 - (LABEL_PAGE_SIZE + 4) });
  });
});

// A relay whose backing store is slow or dying must not make the moderation
// queue render as legitimately empty. queryRelay() may only report success on
// an EOSE-complete result; timeout and close-before-EOSE are errors so the
// API returns 502 and the frontend keeps its last good data. Surfaced by a
// slow staging backend, but any relay answer past the timeout does the same
// in production.
describe('bulk relay-query integrity (/api/reports, /api/resolution-labels)', () => {
  class FakeRelaySocket {
    static instances: FakeRelaySocket[] = [];
    url: string;
    sent: string[] = [];
    private listeners: Record<string, ((ev: unknown) => void)[]> = {};
    constructor(url: string) {
      this.url = url;
      FakeRelaySocket.instances.push(this);
      queueMicrotask(() => this.emit('open', {}));
    }
    addEventListener(type: string, cb: (ev: unknown) => void) {
      (this.listeners[type] ??= []).push(cb);
    }
    send(data: string) { this.sent.push(data); }
    close() { queueMicrotask(() => this.emit('close', {})); }
    emit(type: string, ev: unknown) {
      for (const cb of this.listeners[type] ?? []) cb(ev);
    }
    subId(): string { return JSON.parse(this.sent[0])[1] as string; }
    message(payload: unknown) { this.emit('message', { data: JSON.stringify(payload) }); }
  }

  const reportsEnv = {
    ALLOWED_ORIGINS: 'https://app.divine.video',
    RELAY_URL: 'wss://relay.example',
    ADMIN_API_KEY: 'test-admin-key',
    NOSTR_NSEC: TEST_NSEC,
    REPORT_WATCHER: {
      idFromName: () => 'singleton',
      get: () => ({
        fetch: async (request: Request) => {
          const operation = await request.json() as {
            eventId: string;
            relayAction: 'hide' | 'allow';
            reason?: string;
          };
          try {
            const response = await fetch('https://relay.example/management', {
              method: 'POST',
              body: JSON.stringify({
                method: operation.relayAction === 'hide' ? 'banevent' : 'allowevent',
                params: operation.relayAction === 'hide'
                  ? [operation.eventId, operation.reason]
                  : [operation.eventId],
              }),
            });
            if (!response.ok) {
              return Response.json({ success: false, error: 'relay refused' }, { status: 502 });
            }
            return Response.json({ success: true });
          } catch (error) {
            return Response.json({
              success: false,
              error: error instanceof Error ? error.message : 'relay failed',
            }, { status: 502 });
          }
        },
      }),
    },
  } as never;

  const reportsRequest = () => new Request('https://api.example/api/reports', {
    headers: { 'X-Admin-Key': 'test-admin-key' },
  });

  const labelsRequest = () => new Request('https://api.example/api/resolution-labels', {
    headers: { 'X-Admin-Key': 'test-admin-key' },
  });

  const EVENT_A = { id: 'a'.repeat(64), kind: 1984, pubkey: 'b'.repeat(64), tags: [], content: '', sig: 'c'.repeat(128), created_at: 1 };
  const EVENT_B = { id: 'd'.repeat(64), kind: 1984, pubkey: 'b'.repeat(64), tags: [], content: '', sig: 'c'.repeat(128), created_at: 2 };
  const LABEL_A = { id: 'e'.repeat(64), kind: 1985, pubkey: TEST_PUBKEY, tags: [['L', 'moderation/resolution']], content: '', sig: 'c'.repeat(128), created_at: 3 };

  beforeEach(() => {
    FakeRelaySocket.instances = [];
    vi.stubGlobal('WebSocket', FakeRelaySocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('returns events on an EOSE-complete result', async () => {
    const resPromise = worker.fetch(reportsRequest(), reportsEnv, ctx);
    await new Promise((r) => setTimeout(r, 0));
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['EVENT', sock.subId(), EVENT_A]);
    sock.message(['EVENT', sock.subId(), EVENT_B]);
    sock.message(['EOSE', sock.subId()]);
    const res = await resPromise;
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean; events: unknown[] };
    expect(body.success).toBe(true);
    expect(body.events).toHaveLength(2);
  });

  it('returns 502 when the relay query times out before EOSE (partial data must not read as an empty queue)', async () => {
    vi.useFakeTimers();
    const resPromise = worker.fetch(reportsRequest(), reportsEnv, ctx);
    await vi.advanceTimersByTimeAsync(0);
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['EVENT', sock.subId(), EVENT_A]); // partial data arrived, then the relay stalls
    await vi.advanceTimersByTimeAsync(5000);
    const res = await resPromise;
    expect(res.status).toBe(502);
    const body = await res.json() as { success: boolean; error?: string };
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/timed out/i);
  });

  // The deep-link path, which changed materially and lost its only coverage
  // when isUnconfirmedTargetedMiss went. That guard 502'd a targeted lookup
  // that came back empty AND unconfirmed; queryRelay now fails the read itself,
  // so a targeted lookup 502s even when events DID arrive -- Reports.tsx turns
  // that into "Relay unavailable" (retry) where it used to render "found".
  // Deliberate: a truncated targeted read is not proof of what it found. It is
  // also the one behavior change here a moderator sees on a deep link, so it
  // gets pinned at the endpoint rather than only argued in the description.
  it('returns 502 for a targeted lookup that received events and then timed out', async () => {
    vi.useFakeTimers();
    const resPromise = worker.fetch(
      new Request(`https://api.example/api/reports?event=${'a'.repeat(64)}`, {
        headers: { 'X-Admin-Key': 'test-admin-key' },
      }),
      reportsEnv,
      ctx,
    );
    await vi.advanceTimersByTimeAsync(0);
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    // The filter really is the targeted one, not the bulk window.
    expect(JSON.parse(sock.sent[0])[2]['#e']).toEqual([ 'a'.repeat(64), 'A'.repeat(64) ]);
    sock.message(['EVENT', sock.subId(), EVENT_A]);
    await vi.advanceTimersByTimeAsync(RELAY_WALK_PAGE_TIMEOUT_MS);

    const res = await resPromise;
    expect(res.status).toBe(502);
    const body = await res.json() as { success: boolean; events?: unknown[] };
    expect(body.success).toBe(false);
    // Not handed back as a find: an unconfirmed hit must not read as "found".
    expect(body.events).toBeUndefined();
  });

  // The complement, so the 502 above is not just "targeted lookups always
  // fail": an EOSE-confirmed targeted hit is still a find.
  it('returns the event for a targeted lookup the relay confirmed', async () => {
    const resPromise = worker.fetch(
      new Request(`https://api.example/api/reports?event=${'a'.repeat(64)}`, {
        headers: { 'X-Admin-Key': 'test-admin-key' },
      }),
      reportsEnv,
      ctx,
    );
    await new Promise((r) => setTimeout(r, 0));
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['EVENT', sock.subId(), EVENT_A]);
    sock.message(['EOSE', sock.subId()]);

    const res = await resPromise;
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean; events: unknown[] };
    expect(body.success).toBe(true);
    expect(body.events).toHaveLength(1);
  });

  it('returns 502 when the relay closes before EOSE', async () => {
    const resPromise = worker.fetch(reportsRequest(), reportsEnv, ctx);
    await new Promise((r) => setTimeout(r, 0));
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['EVENT', sock.subId(), EVENT_A]);
    sock.emit('close', {});
    const res = await resPromise;
    expect(res.status).toBe(502);
    const body = await res.json() as { success: boolean; error?: string };
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/closed before/i);
  });

  // /api/resolution-labels feeds the queue's resolution, which decides
  // whether a handled target stays hidden. A truncated read here is worse than
  // an error: it silently re-presents resolved work as pending (#221).
  it('returns labels on an EOSE-complete result', async () => {
    const resPromise = worker.fetch(labelsRequest(), reportsEnv, ctx);
    await new Promise((r) => setTimeout(r, 0));
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['EVENT', sock.subId(), LABEL_A]);
    sock.message(['EOSE', sock.subId()]);
    const res = await resPromise;
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean; events: unknown[] };
    expect(body.success).toBe(true);
    expect(body.events).toHaveLength(1);
  });

  it('returns 502 when the resolution-label query times out before EOSE', async () => {
    vi.useFakeTimers();
    const resPromise = worker.fetch(labelsRequest(), reportsEnv, ctx);
    await vi.advanceTimersByTimeAsync(0);
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['EVENT', sock.subId(), LABEL_A]); // partial labels arrived, then the relay stalls
    await vi.advanceTimersByTimeAsync(5000);
    const res = await resPromise;
    expect(res.status).toBe(502);
    const body = await res.json() as { success: boolean; error?: string };
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/timed out/i);
  });

  // NIP-01 CLOSED is how a relay says it refused or killed the subscription.
  // funnelcake sends "error: could not complete query" when its store fails a
  // query, which is exactly the incident behind this fix. Waiting out the 5s
  // timeout on a failure the relay already reported is both slow and mislabeled.
  it('fails immediately with the relay reason when the subscription is CLOSED', async () => {
    vi.useFakeTimers();
    const resPromise = worker.fetch(reportsRequest(), reportsEnv, ctx);
    await vi.advanceTimersByTimeAsync(0);
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['CLOSED', sock.subId(), 'error: could not complete query']);
    // Resolves without needing the 5s timer to run down.
    const res = await resPromise;
    expect(res.status).toBe(502);
    const body = await res.json() as { success: boolean; error?: string };
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/could not complete query/i);
    expect(body.error).not.toMatch(/timed out/i); // reported as what the relay said
  });

  // Every exit clears the timeout and marks itself resolved before closing the
  // socket, so if close() throws there is nothing left to settle the promise:
  // queryRelay hangs forever and /api/reports never answers, stalling the
  // moderator's poll until the client's 30s abort. Two of these exits sit
  // inside the message listener's parse-error catch, so the throw is swallowed
  // and there is not even a log. Resolving before closing removes the class.
  describe('settles even when the socket refuses to close', () => {
    const breakClose = (sock: FakeRelaySocket) => {
      sock.close = () => { throw new Error('close failed'); };
    };

    it('on EOSE', async () => {
      const resPromise = worker.fetch(reportsRequest(), reportsEnv, ctx);
      await new Promise((r) => setTimeout(r, 0));
      const sock = FakeRelaySocket.instances[0];
      breakClose(sock);
      sock.message(['EVENT', sock.subId(), EVENT_A]);
      sock.message(['EOSE', sock.subId()]);
      expect((await resPromise).status).toBe(200);
    });

    it('on CLOSED', async () => {
      const resPromise = worker.fetch(reportsRequest(), reportsEnv, ctx);
      await new Promise((r) => setTimeout(r, 0));
      const sock = FakeRelaySocket.instances[0];
      breakClose(sock);
      sock.message(['CLOSED', sock.subId(), 'error: could not complete query']);
      expect((await resPromise).status).toBe(502);
    });

    it('on timeout', async () => {
      vi.useFakeTimers();
      const resPromise = worker.fetch(reportsRequest(), reportsEnv, ctx);
      await vi.advanceTimersByTimeAsync(0);
      const sock = FakeRelaySocket.instances[0];
      breakClose(sock);
      await vi.advanceTimersByTimeAsync(5000);
      expect((await resPromise).status).toBe(502);
    });
  });

  // The subscription id is what makes CLOSED ours. A relay multiplexes frames
  // for every open subscription down one socket, so an unmatched CLOSED must
  // not end a query that is still legitimately running.
  it('ignores a CLOSED naming a different subscription', async () => {
    vi.useFakeTimers();
    const resPromise = worker.fetch(reportsRequest(), reportsEnv, ctx);
    await vi.advanceTimersByTimeAsync(0);
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['CLOSED', 'some-other-subscription', 'error: could not complete query']);
    // Still running: only the 5s timeout ends it, and it ends as a timeout.
    await vi.advanceTimersByTimeAsync(5000);
    const res = await resPromise;
    const body = await res.json() as { error?: string };
    expect(body.error).toMatch(/timed out/i);
    expect(body.error).not.toMatch(/closed the subscription/i);
  });

  // NIP-01 makes the CLOSED message a required field, but a relay that sends an
  // empty one must still produce a readable error rather than "undefined".
  it('reports a CLOSED with no reason as an unexplained close', async () => {
    const resPromise = worker.fetch(reportsRequest(), reportsEnv, ctx);
    await new Promise((r) => setTimeout(r, 0));
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['CLOSED', sock.subId()]);
    const res = await resPromise;
    expect(res.status).toBe(502);
    const body = await res.json() as { error?: string };
    expect(body.error).toMatch(/no reason given/i);
  });

  function recordingDb(opts?: { failInsert?: boolean }) {
    const statements: Array<{ sql: string; binds: unknown[] }> = [];
    const batches: number[] = [];
    const db = {
      prepare: (sql: string) => {
        const entry = { sql, binds: [] as unknown[] };
        statements.push(entry);
        const stmt: Record<string, unknown> = {
          bind: (...binds: unknown[]) => { entry.binds = binds; return stmt; },
          run: async () => {
            if (opts?.failInsert && /^\s*INSERT/i.test(sql)) throw new Error('D1 unavailable');
            return { success: true, meta: { changes: 1 } };
          },
          first: async () => null,
          all: async () => ({ results: [] }),
        };
        return stmt;
      },
      // The size of each batch, in order. D1 runs a batch as one transaction.
      batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
        batches.push(stmts.length);
        const results = [];
        for (const stmt of stmts) results.push(await stmt.run());
        return results;
      },
    };
    // Writes to the decision log only: the schema bootstrap also names the
    // table, in CREATE and ALTER statements that change no rows.
    const decisionWrites = () => statements.filter((s) =>
      /^\s*(INSERT|DELETE|UPDATE|REPLACE)\b/i.test(s.sql) && /moderation_decisions/.test(s.sql));
    return { db, decisionWrites, batches, statements };
  }

  // Reopen (#324) keeps the target's history. It records one dated `reopened`
  // row, and handlingByTarget (shared/handling.ts) counts only handling after
  // it, so every report filed before the reopen reads as new again. It used to
  // delete every decision row for the target and ban its resolution labels on
  // the relay, which erased the history the handled-before marker shows.
  describe('DELETE /api/decisions/:id records a reopen (#324)', () => {
    const reopen = (id: string, query = '') => new Request(`https://api.example/api/decisions/${id}${query}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Key': 'test-admin-key' },
    });

    it('records one reopened row and leaves the earlier rows alone', async () => {
      const { db, decisionWrites } = recordingDb();

      const res = await worker.fetch(
        reopen('a'.repeat(64), '?targetType=event'),
        { ...(reportsEnv as object), DB: db } as never,
        ctx,
      );

      expect(res.status).toBe(200);
      // deleted counts the rows written; nothing is removed.
      expect(await res.json()).toEqual({ success: true, deleted: 1 });
      const writes = decisionWrites();
      expect(writes).toHaveLength(1);
      expect(writes[0].sql).toMatch(/^\s*INSERT INTO moderation_decisions/);
      // The moderator is bound like any other field. An admin-key caller has no
      // verified login, so it records NULL. created_at is left to the column
      // default, which dates the row; the D1 test pins that.
      expect(writes[0].sql.replace(/\s+/g, ' '))
        .toMatch(/\(target_type, target_id, action, reason, moderator_pubkey\) VALUES \(\?, \?, \?, \?, \?\)/);
      expect(writes[0].binds).toEqual(['event', 'a'.repeat(64), 'reopened', 'Reopened', null]);
    });

    // The admin UI sends the moderator's login on Reopen (#405), so the row
    // names who reopened it, the same as POST /api/decisions does.
    it('records the moderator verified from the login on the reopen row', async () => {
      __clearModeratorLoginCache();
      const VERIFIED = 'c'.repeat(64);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith('/api/nostr')) return new Response(JSON.stringify({ result: VERIFIED }), { status: 200 });
        return new Response('{}', { status: 200 });
      });
      try {
        const { db, decisionWrites } = recordingDb();
        const req = reopen('a'.repeat(64));
        req.headers.set('X-Divine-Login-Token', 'tok');

        const res = await worker.fetch(
          req,
          { ...(reportsEnv as object), DB: db, MODERATOR_LOGIN_URL: 'https://login.example.test' } as never,
          ctx,
        );

        expect(res.status).toBe(200);
        // Both rows of a typeless reopen carry it.
        expect(decisionWrites().map((w) => w.binds)).toEqual([
          ['event', 'a'.repeat(64), 'reopened', 'Reopened', VERIFIED],
          ['pubkey', 'a'.repeat(64), 'reopened', 'Reopened', VERIFIED],
        ]);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    // With REQUIRE_MODERATOR_LOGIN off, a login that fails to verify does not
    // block the reopen; the row records NULL, never a pubkey the client named.
    it('records no moderator when the login does not verify', async () => {
      __clearModeratorLoginCache();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 401 }));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { db, decisionWrites } = recordingDb();
        const req = reopen('a'.repeat(64), '?targetType=event');
        req.headers.set('X-Divine-Login-Token', 'tok');

        const res = await worker.fetch(
          req,
          { ...(reportsEnv as object), DB: db, MODERATOR_LOGIN_URL: 'https://login.example.test' } as never,
          ctx,
        );

        expect(res.status).toBe(200);
        expect(decisionWrites().map((w) => w.binds)).toEqual([['event', 'a'.repeat(64), 'reopened', 'Reopened', null]]);
      } finally {
        warn.mockRestore();
        fetchSpy.mockRestore();
      }
    });

    it('sends nothing to the relay', async () => {
      const relayFetch = vi.fn(async () => new Response(JSON.stringify({ result: true }), { status: 200 }));
      vi.stubGlobal('fetch', relayFetch);
      const { db } = recordingDb();

      const res = await worker.fetch(
        reopen('a'.repeat(64), '?targetType=event'),
        { ...(reportsEnv as object), DB: db, NOSTR_NSEC: TEST_NSEC } as never,
        ctx,
      );

      expect(res.status).toBe(200);
      // No label read, and no banevent (or any other management call).
      expect(FakeRelaySocket.instances).toHaveLength(0);
      expect(relayFetch).not.toHaveBeenCalled();
    });

    it('records the reopen on a pubkey target as a pubkey row', async () => {
      const { db, decisionWrites } = recordingDb();

      await worker.fetch(
        reopen('b'.repeat(64), '?targetType=pubkey'),
        { ...(reportsEnv as object), DB: db } as never,
        ctx,
      );

      expect(decisionWrites().map((w) => w.binds)).toEqual([['pubkey', 'b'.repeat(64), 'reopened', 'Reopened', null]]);
    });

    // The request is canonicalized, so an older tab asking with a report's
    // uppercase tag reopens the lowercase target the worker now writes and the
    // queue keys (#313, #315).
    it('records the reopen under the canonical spelling, whichever spelling is asked for', async () => {
      const { db, decisionWrites } = recordingDb();

      await worker.fetch(
        reopen('A'.repeat(64), '?targetType=event'),
        { ...(reportsEnv as object), DB: db } as never,
        ctx,
      );

      expect(decisionWrites().map((w) => w.binds[1])).toEqual(['a'.repeat(64)]);
    });

    // A frontend from before targetType (2026-08) reopened the id under both
    // types: the old delete matched target_id alone. A row under the type the id
    // is not changes nothing, since that target has no handling to end.
    it('reopens both target types when no type is given', async () => {
      const { db, decisionWrites, batches } = recordingDb();

      const res = await worker.fetch(
        reopen('a'.repeat(64)),
        { ...(reportsEnv as object), DB: db } as never,
        ctx,
      );

      expect((await res.json() as { deleted: number }).deleted).toBe(2);
      expect(decisionWrites().map((w) => w.binds)).toEqual([
        ['event', 'a'.repeat(64), 'reopened', 'Reopened', null],
        ['pubkey', 'a'.repeat(64), 'reopened', 'Reopened', null],
      ]);
      // Both rows in one batch, so they are written together or not at all.
      expect(batches).toEqual([2]);
    });

    // An unrecognised value is not trusted as a type: written as given, it would
    // make a row no reader matches and the reopen would quietly do nothing.
    it('treats an unrecognised target type as no type, and logs it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { db, decisionWrites } = recordingDb();

      await worker.fetch(
        reopen('a'.repeat(64), '?targetType=EVENT'),
        { ...(reportsEnv as object), DB: db } as never,
        ctx,
      );

      expect(decisionWrites().map((w) => w.binds[0])).toEqual(['event', 'pubkey']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('unrecognised targetType'), 'EVENT');
    });

    // Recording the reopen is the whole action, so a failed write is a failed
    // reopen: the UI must not tell the moderator it worked.
    it('fails the reopen when the row cannot be written', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { db } = recordingDb({ failInsert: true });

      const res = await worker.fetch(
        reopen('a'.repeat(64), '?targetType=event'),
        { ...(reportsEnv as object), DB: db } as never,
        ctx,
      );

      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ success: false });
    });
  });

  // A list's address (`<kind>:<pubkey>:<d>`) is a decision target of its own
  // (series reports). Its d tag is free text, so it can hold `/`, `?`, `#`, `%`
  // or a space, and it travels through the path percent-encoded.
  describe('decisions on a list address', () => {
    const PK = 'ab'.repeat(32);
    const D_TAG = 'a/b?c#d %e';
    const address = `30005:${PK}:${D_TAG}`;
    const asAdmin = { 'X-Admin-Key': 'test-admin-key' };
    const env = (db: unknown) => ({ ...(reportsEnv as object), DB: db }) as never;

    it('records a reopen on a list address whose d tag needs encoding', async () => {
      const { db, decisionWrites } = recordingDb();

      const res = await worker.fetch(
        new Request(`https://api.example/api/decisions/${encodeURIComponent(address)}?targetType=address`, {
          method: 'DELETE', headers: asAdmin,
        }),
        env(db),
        ctx,
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, deleted: 1 });
      expect(decisionWrites().map((w) => w.binds)).toEqual([['address', address, 'reopened', 'Reopened', null]]);
    });

    // The reopen must cancel the decision it follows, and that is stored
    // canonical, so a reopen written as the report spelled the pubkey would miss it.
    it('records the reopen under the canonical address, whichever case the pubkey is in', async () => {
      const { db, decisionWrites } = recordingDb();

      await worker.fetch(
        new Request(`https://api.example/api/decisions/${encodeURIComponent(`30005:${PK.toUpperCase()}:show`)}?targetType=address`, {
          method: 'DELETE', headers: asAdmin,
        }),
        env(db),
        ctx,
      );

      expect(decisionWrites().map((w) => w.binds[1])).toEqual([`30005:${PK}:show`]);
    });

    it('refuses to reopen an address that is not a list coordinate', async () => {
      const { db, decisionWrites } = recordingDb();

      const res = await worker.fetch(
        new Request(`https://api.example/api/decisions/${encodeURIComponent('1:abc:x')}?targetType=address`, {
          method: 'DELETE', headers: asAdmin,
        }),
        env(db),
        ctx,
      );

      expect(res.status).toBe(400);
      expect(decisionWrites()).toEqual([]);
    });

    it('stores an address decision canonically', async () => {
      const { db, decisionWrites } = recordingDb();

      const res = await worker.fetch(
        new Request('https://api.example/api/decisions', {
          method: 'POST', headers: { ...asAdmin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetType: 'address', targetId: `30005:${PK.toUpperCase()}:show`, action: 'reviewed' }),
        }),
        env(db),
        ctx,
      );

      expect(res.status).toBe(200);
      const writes = decisionWrites().filter((w) => /^\s*INSERT INTO moderation_decisions/.test(w.sql));
      expect(writes.map((w) => w.binds.slice(0, 3))).toEqual([['address', `30005:${PK}:show`, 'reviewed']]);
    });

    it('stores a d tag that needs encoding unchanged', async () => {
      const { db, decisionWrites } = recordingDb();

      await worker.fetch(
        new Request('https://api.example/api/decisions', {
          method: 'POST', headers: { ...asAdmin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetType: 'address', targetId: address, action: 'reviewed' }),
        }),
        env(db),
        ctx,
      );

      const writes = decisionWrites().filter((w) => /^\s*INSERT INTO moderation_decisions/.test(w.sql));
      expect(writes.map((w) => w.binds[1])).toEqual([address]);
    });

    it.each(['1:abc:x', 123])('refuses an invalid address value %s on write', async (targetId) => {
      const { db, decisionWrites } = recordingDb();

      const res = await worker.fetch(
        new Request('https://api.example/api/decisions', {
          method: 'POST', headers: { ...asAdmin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetType: 'address', targetId, action: 'reviewed' }),
        }),
        env(db),
        ctx,
      );

      expect(res.status).toBe(400);
      expect(decisionWrites()).toEqual([]);
    });

    it('reads the decision history of an encoded address', async () => {
      const { db, statements } = recordingDb();

      const res = await worker.fetch(
        new Request(`https://api.example/api/decisions/${encodeURIComponent(address)}`, { headers: asAdmin }),
        env(db),
        ctx,
      );

      expect(res.status).toBe(200);
      const read = statements.find((s) => /FROM moderation_decisions d/.test(s.sql));
      expect(read?.binds).toEqual([address]);
    });

    // Reads normalize like writes: the decision was stored with a lowercase pubkey.
    it('reads the history of an address asked for with an uppercase pubkey', async () => {
      const { db, statements } = recordingDb();

      const res = await worker.fetch(
        new Request(`https://api.example/api/decisions/${encodeURIComponent(`30005:${PK.toUpperCase()}:show`)}?targetType=address`, { headers: asAdmin }),
        env(db),
        ctx,
      );

      expect(res.status).toBe(200);
      const read = statements.find((s) => /FROM moderation_decisions d/.test(s.sql));
      expect(read?.sql).toContain('AND d.target_type = ?');
      expect(read?.binds).toEqual([`30005:${PK}:show`, 'address']);
    });

    it('refuses to read the history of an address that is not a list coordinate', async () => {
      const { db, statements } = recordingDb();

      const res = await worker.fetch(
        new Request(`https://api.example/api/decisions/${encodeURIComponent('1:abc:x')}?targetType=address`, { headers: asAdmin }),
        env(db),
        ctx,
      );

      expect(res.status).toBe(400);
      expect(statements.some((s) => /FROM moderation_decisions d/.test(s.sql))).toBe(false);
    });

    it('answers 400 for a malformed percent-encoding', async () => {
      const { db, decisionWrites } = recordingDb();

      for (const method of ['DELETE', 'GET']) {
        const res = await worker.fetch(
          new Request('https://api.example/api/decisions/%E0%A4%A?targetType=address', { method, headers: asAdmin }),
          env(db),
          ctx,
        );
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ success: false, error: 'Invalid target id' });
      }
      expect(decisionWrites()).toEqual([]);
    });
  });

  it('returns 502 when the relay closes before EOSE on resolution labels', async () => {
    const resPromise = worker.fetch(labelsRequest(), reportsEnv, ctx);
    await new Promise((r) => setTimeout(r, 0));
    const sock = FakeRelaySocket.instances[0];
    expect(sock).toBeDefined();
    sock.message(['EVENT', sock.subId(), LABEL_A]);
    sock.emit('close', {});
    const res = await resPromise;
    expect(res.status).toBe(502);
    const body = await res.json() as { success: boolean; error?: string };
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/closed before/i);
  });
});
