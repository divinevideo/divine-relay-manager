// ABOUTME: Tests the admin API gate (verifyAdminAccess) through the Worker's fetch
// ABOUTME: handler: the Access JWT must verify, and the X-Admin-Key paths still work.

import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from './index';
import { __resetAccessCertsCacheForTests } from './access-jwt';
import { makeAccessJwtSigner, TEAM_DOMAIN, AUDIENCE } from './test-helpers/access-jwt';
import { secretsMatch } from './secret-compare';

// The real comparison, wrapped so tests can see the gate goes through it.
vi.mock('./secret-compare', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./secret-compare')>();
  return { ...actual, secretsMatch: vi.fn(actual.secretsMatch) };
});

// Past the gate and matched by no route: authorized gets 404, refused gets 401.
const PROBE = 'https://api.test/api/no-such-route';
const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;

const baseEnv = {
  ALLOWED_ORIGINS: 'http://localhost:5173',
  ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
  API_ACCESS_AUD: AUDIENCE,
  ADMIN_API_KEY: 'admin-key',
};

async function status(headers: Record<string, string>, env: Record<string, unknown> = baseEnv) {
  const res = await worker.fetch(new Request(PROBE, { headers }), env as never, ctx);
  return res.status;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  __resetAccessCertsCacheForTests();
});

describe('verifyAdminAccess: Cloudflare Access JWT', () => {
  it('authorizes a token that verifies against the API audience', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    expect(await status({ 'Cf-Access-Jwt-Assertion': await signer.sign() })).toBe(404);
  });

  it('refuses a header that is merely present', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    expect(await status({ 'Cf-Access-Jwt-Assertion': 'test' })).toBe(401);
  });

  it('refuses a well-formed token signed by a key Access did not issue', async () => {
    const signer = await makeAccessJwtSigner();
    const forger = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    expect(await status({ 'Cf-Access-Jwt-Assertion': await forger.sign() })).toBe(401);
  });

  it('refuses a valid token issued for another Access application, and logs the reason', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await signer.sign({ payload: { aud: ['aud-consent'] } });
    expect(await status({ 'Cf-Access-Jwt-Assertion': token })).toBe(401);
    expect(warn).toHaveBeenCalledWith('[auth] Cf-Access-Jwt-Assertion refused: audience');
  });

  it('refuses every token when API_ACCESS_AUD is unset, and logs why', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { API_ACCESS_AUD: _unset, ...env } = baseEnv;
    expect(await status({ 'Cf-Access-Jwt-Assertion': await signer.sign() }, env)).toBe(401);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('API_ACCESS_AUD'));
  });

  it('refuses every token when ACCESS_TEAM_DOMAIN is unset, and logs why', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ACCESS_TEAM_DOMAIN: _unset, ...env } = baseEnv;
    expect(await status({ 'Cf-Access-Jwt-Assertion': await signer.sign() }, env)).toBe(401);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('ACCESS_TEAM_DOMAIN'));
  });

  it('names both settings when both are unset', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ACCESS_TEAM_DOMAIN: _team, API_ACCESS_AUD: _aud, ...env } = baseEnv;
    expect(await status({ 'Cf-Access-Jwt-Assertion': await signer.sign() }, env)).toBe(401);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/ACCESS_TEAM_DOMAIN.*API_ACCESS_AUD/));
  });

  it('treats an empty API_ACCESS_AUD as unset', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = await signer.sign({ payload: { aud: [''] } });
    expect(await status({ 'Cf-Access-Jwt-Assertion': token }, { ...baseEnv, API_ACCESS_AUD: '' })).toBe(401);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('API_ACCESS_AUD'));
  });

  it('answers 503, not 401, when the certs cannot be fetched', async () => {
    // An outage, not a refused login: moderators and the health check should
    // read it as "try again", not "check your credentials".
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await worker.fetch(
      new Request(PROBE, { headers: { 'Cf-Access-Jwt-Assertion': await signer.sign() } }), baseEnv as never, ctx,
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.error).toMatch(/try again/i);
    // The admin UI's ban flow branches on this code: the request never got past
    // the gate, so it must not be reported as a ban that may have applied.
    expect(body.code).toBe('access_unavailable');
  });

  it('refuses a request with no credentials', async () => {
    expect(await status({})).toBe(401);
  });
});

// The admin UI reaches this Worker on its own hostname (relay.admin.divine.video),
// where each moderator's own Access session yields a token for the UI's Access
// application. That audience is accepted alongside the API's own.
describe('verifyAdminAccess: the admin UI Access application', () => {
  const UI_AUDIENCE = 'aud-admin-ui';
  const uiEnv = { ...baseEnv, UI_ACCESS_AUD: UI_AUDIENCE };

  it('authorizes a token issued for the admin UI application', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const token = await signer.sign({ payload: { aud: [UI_AUDIENCE] } });
    expect(await status({ 'Cf-Access-Jwt-Assertion': token }, uiEnv)).toBe(404);
  });

  it('still authorizes a token for the API application', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    expect(await status({ 'Cf-Access-Jwt-Assertion': await signer.sign() }, uiEnv)).toBe(404);
  });

  it('refuses a token for any other application', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await signer.sign({ payload: { aud: ['aud-consent'] } });
    expect(await status({ 'Cf-Access-Jwt-Assertion': token }, uiEnv)).toBe(401);
    expect(warn).toHaveBeenCalledWith('[auth] Cf-Access-Jwt-Assertion refused: audience');
  });

  it('refuses a UI-application token when UI_ACCESS_AUD is unset', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await signer.sign({ payload: { aud: [UI_AUDIENCE] } });
    expect(await status({ 'Cf-Access-Jwt-Assertion': token })).toBe(401);
  });
});

// Writes authenticated by the UI session must come from the UI origin. That
// session rides on a browser cookie, so a write admitted by the UI audience
// also has to name the UI's origin and must not be marked cross-origin.
describe('writes authenticated by the UI session', () => {
  const UI_AUDIENCE = 'aud-admin-ui';
  const UI_ORIGIN = 'https://relay.admin.test';
  const uiEnv = { ...baseEnv, UI_ACCESS_AUD: UI_AUDIENCE, UI_HOSTNAME: 'relay.admin.test' };
  // An authorized empty RPC payload reaches /api/relay-rpc's validation (400).
  const post = async (token: string, headers: Record<string, string>, env: Record<string, unknown> = uiEnv) =>
    worker.fetch(new Request(`${UI_ORIGIN}/api/relay-rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'Cf-Access-Jwt-Assertion': token, ...headers },
      body: '{}',
    }), env as never, ctx);
  const uiToken = async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    return { signer, token: await signer.sign({ payload: { aud: [UI_AUDIENCE] } }) };
  };

  it('accepts a write from the UI origin', async () => {
    const { token } = await uiToken();
    expect((await post(token, { Origin: UI_ORIGIN, 'Sec-Fetch-Site': 'same-origin' })).status).toBe(400);
    expect((await post(token, { Origin: UI_ORIGIN })).status).toBe(400);
  });

  it.each([
    ['another site', { Origin: 'https://elsewhere.example' }],
    ['a sibling Divine site', { Origin: 'https://app.divine.video' }],
    ['no origin at all', {}],
    ['the UI origin over plain http', { Origin: 'http://relay.admin.test' }],
    ['the UI origin, marked same-site', { Origin: UI_ORIGIN, 'Sec-Fetch-Site': 'same-site' }],
    ['the UI origin, marked cross-site', { Origin: UI_ORIGIN, 'Sec-Fetch-Site': 'cross-site' }],
  ])('refuses a write from %s with 403', async (_from, headers: Record<string, string>) => {
    const { token } = await uiToken();
    const res = await post(token, headers);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ success: false, error: expect.stringMatching(/admin UI/) });
  });

  // A token naming both applications is held to the stricter UI rule.
  it('refuses a cross-site write on a token carrying both audiences', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const token = await signer.sign({ payload: { aud: [AUDIENCE, UI_AUDIENCE] } });
    expect((await post(token, { Origin: 'https://elsewhere.example' })).status).toBe(403);
  });

  it('refuses every UI-session write when UI_HOSTNAME is unset', async () => {
    const { token } = await uiToken();
    const { UI_HOSTNAME: _unset, ...env } = uiEnv;
    expect((await post(token, { Origin: UI_ORIGIN }, env)).status).toBe(403);
  });

  it('leaves reads alone', async () => {
    const { token } = await uiToken();
    const res = await worker.fetch(new Request(`${UI_ORIGIN}/api/no-such-route`, {
      headers: { 'Cf-Access-Jwt-Assertion': token },
    }), uiEnv as never, ctx);
    expect(res.status).toBe(404);
  });

  it('leaves a write admitted by the API audience alone, with no origin', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    expect((await post(await signer.sign(), {})).status).toBe(400);
  });

  it('leaves a write admitted by X-Admin-Key alone, with no origin', async () => {
    const res = await worker.fetch(new Request(`${UI_ORIGIN}/api/relay-rpc`, {
      method: 'POST', headers: { 'X-Admin-Key': 'admin-key' }, body: '{}',
    }), uiEnv as never, ctx);
    expect(res.status).toBe(400);
  });
});

// The staging Worker serves the admin UI under /staging-api on the UI hostname,
// so it drops that prefix there before routing. Nowhere else.
describe('UI-hostname path prefix', () => {
  const prefixEnv = { ...baseEnv, UI_HOSTNAME: 'relay.admin.test', UI_API_PATH_PREFIX: '/staging-api' };
  // An authorized empty RPC payload reaches /api/relay-rpc's validation (400);
  // any other path is an unknown route (404).
  const rpc = async (url: string, env: Record<string, unknown> = prefixEnv) => (await worker.fetch(new Request(url, {
    method: 'POST', headers: { 'X-Admin-Key': 'admin-key' }, body: '{}',
  }), env as never, ctx)).status;

  it('drops the prefix on the UI hostname, keeping the method, headers and body', async () => {
    expect(await rpc('https://relay.admin.test/staging-api/api/relay-rpc')).toBe(400);
  });

  it('leaves the path alone on any other hostname', async () => {
    expect(await rpc('https://api.test/staging-api/api/relay-rpc')).toBe(404);
  });

  // Only a whole path segment is the prefix. Dropping the prefix's letters from
  // /staging-apiapi/relay-rpc would leave api/relay-rpc, which the URL reads as
  // /api/relay-rpc, a real route.
  it('leaves a path that only starts with the prefix\'s letters alone', async () => {
    expect(await rpc('https://relay.admin.test/staging-apiapi/relay-rpc')).toBe(404);
    expect(await rpc('https://relay.admin.test/staging-apix/api/relay-rpc')).toBe(404);
  });

  it('does nothing when no prefix is configured', async () => {
    const env = { ...baseEnv, UI_HOSTNAME: 'relay.admin.test' };
    expect(await rpc('https://relay.admin.test/staging-api/api/relay-rpc', env)).toBe(404);
    expect(await rpc('https://relay.admin.test/api/relay-rpc', env)).toBe(400);
  });

  it('keeps the standalone media viewer proxy URL under the staging prefix', async () => {
    const sha = 'a'.repeat(64);
    const prefixedUrl = `https://relay.admin.test/staging-api/media/${sha}`;
    const res = await worker.fetch(new Request(prefixedUrl, {
      headers: { 'X-Admin-Key': 'admin-key' },
    }), prefixEnv as never, ctx);
    expect(res.status).toBe(200);
    const html = await res.text();
    const match = html.match(/var url = ("[^"]+");/);
    expect(match).not.toBeNull();
    const embeddedUrl = JSON.parse(match![1]) as string;
    expect(new URL(embeddedUrl, prefixedUrl).pathname).toBe(`/staging-api/api/media-proxy/${sha}`);
    expect(new URL(embeddedUrl, `https://relay.admin.test/media/${sha}`).pathname).toBe(`/api/media-proxy/${sha}`);
  });
});

describe('consent-video route sits before the admin gate', () => {
  it('answers a consent-audience token in the consent handler, never with the gate\'s 401', async () => {
    // The consent route has its own Access application (CONSENT_ACCESS_AUD), so
    // its tokens would fail the API audience check. With no storage bound the
    // consent handler answers 503; a 401 here means the gate ran first.
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const token = await signer.sign({ payload: { aud: ['aud-consent'] } });
    const env = { ...baseEnv, CONSENT_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, CONSENT_ACCESS_AUD: 'aud-consent' };
    const res = await worker.fetch(
      new Request('https://api.test/api/age-review/consent-video/r1', { headers: { 'Cf-Access-Jwt-Assertion': token } }),
      env as never, ctx,
    );
    expect(res.status).toBe(503);
  });
});

describe('protected-minor route sits before the admin gate', () => {
  it('answers a path-application token in the service handler, never with the gate\'s 401', async () => {
    // Funnelcake comes through this route's own path-scoped Access application
    // (docs/protected-minor-edge-auth.md), so its tokens would fail the API audience
    // check. With no D1 bound the handler answers 503 once the bearer token passes;
    // a 401 here means the gate ran first.
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const token = await signer.sign({ payload: { aud: ['aud-protected-minors'] } });
    const env = { ...baseEnv, PROTECTED_MINOR_SERVICE_TOKEN: 'service-token' };
    const res = await worker.fetch(
      new Request('https://api.test/api/internal/protected-minors/resolve', {
        method: 'POST',
        headers: { 'Cf-Access-Jwt-Assertion': token, Authorization: 'Bearer service-token' },
      }),
      env as never, ctx,
    );
    expect(res.status).toBe(503);
  });
});

describe('sexual-quarantine routes sit behind the admin gate', () => {
  it.each([
    ['GET', '/api/report-watcher/sexual-quarantine'],
    ['POST', `/api/report-watcher/sexual-quarantine/${'a'.repeat(64)}`],
  ])('refuses %s %s with a merely present header, before the report watcher sees it', async (method, path) => {
    // The POST restores or removes a held event, so the gate must run before
    // the request is forwarded to the Durable Object.
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const watcherFetch = vi.fn(async () => Response.json({ success: true }));
    const env = { ...baseEnv, REPORT_WATCHER: { idFromName: () => 'singleton', get: () => ({ fetch: watcherFetch }) } };
    const res = await worker.fetch(new Request(`https://api.test${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'Cf-Access-Jwt-Assertion': 'test' },
      ...(method === 'POST' ? { body: JSON.stringify({ action: 'restore' }) } : {}),
    }), env as never, ctx);
    expect(res.status).toBe(401);
    expect(watcherFetch).not.toHaveBeenCalled();
  });
});

describe('verifyAdminAccess: X-Admin-Key paths unchanged', () => {
  it('authorizes ADMIN_API_KEY without fetching certs', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(await status({ 'X-Admin-Key': 'admin-key' })).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('authorizes ADMIN_API_KEY alongside an Access header, checking the key first', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    expect(await status({ 'X-Admin-Key': 'admin-key', 'Cf-Access-Jwt-Assertion': await signer.sign() })).toBe(404);
    expect(await status({ 'X-Admin-Key': 'admin-key', 'Cf-Access-Jwt-Assertion': 'test' })).toBe(404);
    expect(signer.fetchFn).not.toHaveBeenCalled();
  });

  it('still accepts a valid Access token sent with a wrong X-Admin-Key', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    expect(await status({ 'X-Admin-Key': 'wrong', 'Cf-Access-Jwt-Assertion': await signer.sign() })).toBe(404);
  });

  it('refuses a wrong X-Admin-Key', async () => {
    expect(await status({ 'X-Admin-Key': 'wrong' })).toBe(401);
  });

  it('still checks the Access token when the relay key binding is unavailable', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = { ...baseEnv, MOD_RELAY_ADMIN_KEY: { get: async () => { throw new Error('binding unavailable'); } } };
    const probe = async (token?: string) => worker.fetch(new Request('https://api.test/api/relay-rpc', {
      method: 'POST',
      headers: { 'X-Admin-Key': 'wrong', ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}) },
      body: '{}',
    }), env as never, ctx);
    // An authorized empty RPC payload reaches route validation (400), not 500.
    expect((await probe(await signer.sign())).status).toBe(400);
    expect((await probe()).status).toBe(401);
    expect((await probe('test')).status).toBe(401);
    expect(error).toHaveBeenCalledWith('[auth] reading MOD_RELAY_ADMIN_KEY failed', 'Error');
  });

  // MOD_RELAY_ADMIN_KEY on /api/relay-rpc is covered in index.test.ts.
});

describe('private-report intake: open to MOD_RELAY_ADMIN_KEY on POST, and no further', () => {
  const PRIVATE_REPORTS = 'https://api.test/api/internal/private-reports';
  const modEnv = { ...baseEnv, MOD_RELAY_ADMIN_KEY: { get: async () => 'mod-relay-key' } };
  const send = (url: string, method: string, headers: Record<string, string>) =>
    worker.fetch(new Request(url, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(method === 'GET' ? {} : { body: 'not json' }),
    }), modEnv as never, ctx);

  // Authorized requests reach the handler, which refuses the malformed body
  // with 400; a 401 means the gate refused them.
  it('accepts moderation-service\'s key on POST', async () => {
    expect((await send(PRIVATE_REPORTS, 'POST', { 'X-Admin-Key': 'mod-relay-key' })).status).toBe(400);
  });

  it('accepts ADMIN_API_KEY too, as every admin route does', async () => {
    expect((await send(PRIVATE_REPORTS, 'POST', { 'X-Admin-Key': 'admin-key' })).status).toBe(400);
  });

  it('accepts a verified Access token, the moderator credential', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    expect((await send(PRIVATE_REPORTS, 'POST', { 'Cf-Access-Jwt-Assertion': await signer.sign() })).status).toBe(400);
  });

  it('sits behind the admin gate: a merely present Access header is refused', async () => {
    const signer = await makeAccessJwtSigner();
    vi.stubGlobal('fetch', signer.fetchFn);
    expect((await send(PRIVATE_REPORTS, 'POST', { 'Cf-Access-Jwt-Assertion': 'test' })).status).toBe(401);
  });

  it.each(['GET', 'PUT', 'DELETE'])('does not accept moderation-service\'s key on %s', async (method) => {
    expect((await send(PRIVATE_REPORTS, method, { 'X-Admin-Key': 'mod-relay-key' })).status).toBe(401);
  });

  it('refuses a wrong key', async () => {
    expect((await send(PRIVATE_REPORTS, 'POST', { 'X-Admin-Key': 'wrong' })).status).toBe(401);
  });

  it.each([
    '/api/moderate',
    '/api/moderate-media',
    '/api/decisions',
    '/api/confirm-auto-hide',
    '/api/publish',
    '/api/bulk-moderate',
    '/api/summarize-user',
    '/api/age-review/create-minor-account',
    '/api/admin/protected-minors/backfill',
    '/api/internal/private-reports/extra',
    // Changing a suspension's end date is a moderator decision, not moderation-service's.
    '/api/suspensions/end',
    // The message preview is for the admin UI only.
    '/api/suspensions/message-preview',
  ])('still refuses moderation-service\'s key on POST %s', async (path) => {
    expect((await send(`https://api.test${path}`, 'POST', { 'X-Admin-Key': 'mod-relay-key' })).status).toBe(401);
  });
});

describe('suspension message preview: behind the admin gate', () => {
  const PREVIEW = 'https://api.test/api/suspensions/message-preview';
  const modEnv = { ...baseEnv, MOD_RELAY_ADMIN_KEY: { get: async () => 'mod-relay-key' } };
  const send = (headers: Record<string, string>) => worker.fetch(new Request(PREVIEW, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: 'not json',
  }), modEnv as never, ctx);

  it('refuses moderation-service\'s key and calls nothing upstream', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    expect((await send({ 'X-Admin-Key': 'mod-relay-key' })).status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // Reaching the handler, which refuses the malformed body with 400.
  it('accepts ADMIN_API_KEY', async () => {
    expect((await send({ 'X-Admin-Key': 'admin-key' })).status).toBe(400);
  });
});

describe('verifyAdminAccess: X-Admin-Key comparisons are constant-time', () => {
  // Timing can't be measured in a unit test; secret-compare.test.ts pins the
  // helper's behaviour, and these pin that both key checks go through it.
  it('compares the key to ADMIN_API_KEY with secretsMatch', async () => {
    vi.mocked(secretsMatch).mockClear();
    expect(await status({ 'X-Admin-Key': 'admin-key' })).toBe(404);
    expect(secretsMatch).toHaveBeenCalledWith('admin-key', 'admin-key');
  });

  it('passes the supplied key first, so timing follows the caller and not ADMIN_API_KEY', async () => {
    vi.mocked(secretsMatch).mockClear();
    expect(await status({ 'X-Admin-Key': 'wrong' })).toBe(401);
    expect(secretsMatch).toHaveBeenCalledWith('wrong', 'admin-key');
  });

  it('compares the key to MOD_RELAY_ADMIN_KEY with secretsMatch', async () => {
    vi.mocked(secretsMatch).mockClear();
    const env = { ...baseEnv, MOD_RELAY_ADMIN_KEY: { get: async () => 'mod-relay-key' } };
    const res = await worker.fetch(new Request('https://api.test/api/relay-rpc', {
      method: 'POST', headers: { 'X-Admin-Key': 'mod-relay-key' }, body: '{}',
    }), env as never, ctx);
    // An authorized empty RPC payload reaches route validation (400).
    expect(res.status).toBe(400);
    expect(secretsMatch).toHaveBeenCalledWith('mod-relay-key', 'mod-relay-key');
  });

  it('passes the supplied key first when comparing to MOD_RELAY_ADMIN_KEY', async () => {
    vi.mocked(secretsMatch).mockClear();
    const env = { ...baseEnv, MOD_RELAY_ADMIN_KEY: { get: async () => 'mod-relay-key' } };
    const res = await worker.fetch(new Request('https://api.test/api/relay-rpc', {
      method: 'POST', headers: { 'X-Admin-Key': 'wrong' }, body: '{}',
    }), env as never, ctx);
    expect(res.status).toBe(401);
    expect(secretsMatch).toHaveBeenCalledWith('wrong', 'mod-relay-key');
  });
});
