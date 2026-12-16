// ABOUTME: Pins the retired Divine Greenlight intake routes (16+ accounts only,
// ABOUTME: 2026-12-15): signed requests get 410 and nothing is stored or sent.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import worker from './index';
import * as consentVideo from './consent-video';
import * as ageReview from './age-review';
import { parentContactCaseId } from './greenlight-retired';

// The schema bootstrap is not under test here; the D1 trap below must see only
// the statements the routes themselves issue.
vi.mock('./db', async (importOriginal) => ({
  ...await importOriginal<typeof import('./db')>(),
  ensureSchema: vi.fn(async () => {}),
}));

const ctx = {} as ExecutionContext;
const HOST = 'https://api-relay-prod.divine.video';

const RETIRED_ROUTES = [
  '/v1/minor-review-cases/greenlight',
  '/v1/minor-review-cases/case-1/parent-contact',
  '/v1/minor-review-cases/case-1/parent-consent',
];

function signedHeader(url: string, payloadHash?: string): string {
  const event = finalizeEvent({
    kind: 27235,
    content: '',
    created_at: Math.floor(Date.now() / 1000),
    tags: [['u', url], ['method', 'POST'], ...(payloadHash ? [['payload', payloadHash]] : [])],
  }, generateSecretKey());
  return 'Nostr ' + btoa(JSON.stringify(event));
}

// The only statement any retired route may issue: parent-contact reads the
// case's band to tell a 16+ contact email from a parent's.
const BAND_LOOKUP = 'SELECT suspected_age_band FROM age_review_cases WHERE id = ? AND pubkey = ?';

// D1 throws on any other statement, so a 410 that still wrote a row fails.
// R2 records calls instead of throwing, and fetch rejects, so a stored clip,
// a Zendesk ticket or an email fails the assertions without leaving the test.
function trapEnv(band = 'age_13_15') {
  const prepare = vi.fn((sql: string) => {
    if (sql !== BAND_LOOKUP) throw new Error(`D1 must not run: ${sql}`);
    return { bind: () => ({ first: async () => ({ suspected_age_band: band }) }) };
  });
  const r2 = {
    head: vi.fn(), put: vi.fn(), get: vi.fn(), delete: vi.fn(), createMultipartUpload: vi.fn(),
  };
  return {
    env: {
      DB: { prepare, batch: vi.fn(), exec: vi.fn() },
      CONSENT_VIDEO_BUCKET: r2,
      ZENDESK_SUBDOMAIN: 'test',
      ZENDESK_EMAIL: 'agent@test.com',
      ZENDESK_API_TOKEN: 'token',
      RELAY_URL: 'wss://relay.test',
    },
    prepare,
    r2,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('retired Greenlight intake routes', () => {
  describe.each(RETIRED_ROUTES)('POST %s', (path) => {
    const url = HOST + path;

    it('answers a signed request with 410 and the stable retirement body', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
      const { env, prepare, r2 } = trapEnv();
      const request = new Request(url, {
        method: 'POST',
        headers: { Authorization: signedHeader(url, 'a'.repeat(64)), 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'parent@example.com' }),
      });
      const res = await worker.fetch(request, env as never, ctx);

      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({
        success: false,
        error: 'Divine no longer accepts Greenlight applications. Accounts are for people 16 and older.',
        code: 'greenlight_retired',
      });
      expect(request.bodyUsed).toBe(false);
      // No case row, no stored clip, no Zendesk ticket or email, no relay lookup.
      // Parent-contact reads the band and nothing else; the others read nothing.
      expect(prepare.mock.calls.map(([sql]) => sql)).toEqual(parentContactCaseId(path) ? [BAND_LOOKUP] : []);
      for (const method of Object.values(r2)) expect(method).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('still refuses an unsigned request with 401 and the NIP-98 health marker', async () => {
      const { env, prepare } = trapEnv();
      const res = await worker.fetch(new Request(url, { method: 'POST', body: '{}' }), env as never, ctx);
      expect(res.status).toBe(401);
      expect(await res.text()).toContain('expected: Nostr');
      expect(prepare).not.toHaveBeenCalled();
    });

    it('carries the CORS headers the app origin needs to read the 410', async () => {
      const { env } = trapEnv();
      const res = await worker.fetch(new Request(url, {
        method: 'POST',
        headers: { Authorization: signedHeader(url), Origin: 'https://app.divine.video' },
        body: '{}',
      }), { ...env, ALLOWED_ORIGINS: 'https://app.divine.video' } as never, ctx);
      expect(res.status).toBe(410);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.divine.video');
    });
  });

  it('keeps any case id on the consent and contact paths retired, including an empty one', async () => {
    for (const path of ['/v1/minor-review-cases//parent-contact', '/v1/minor-review-cases/a/b/parent-consent']) {
      const url = HOST + path;
      const { env } = trapEnv();
      const res = await worker.fetch(new Request(url, {
        method: 'POST', headers: { Authorization: signedHeader(url) }, body: '{}',
      }), env as never, ctx);
      expect(res.status).toBe(410);
    }
  });
});

describe('NIP-98 checks on the retired routes', () => {
  // The app signs for the canonical public host; the worker accepts that only
  // for hosts named in NIP98_PUBLIC_HOST_ALLOWLIST.
  const PUBLIC = 'https://api.divine.video';

  describe.each(RETIRED_ROUTES)('POST %s', (path) => {
    it('refuses a header whose signature does not verify', async () => {
      const { env, prepare } = trapEnv();
      const event = JSON.parse(atob(signedHeader(HOST + path).slice('Nostr '.length)));
      event.sig = (event.sig[0] === '0' ? '1' : '0') + event.sig.slice(1);
      const res = await worker.fetch(new Request(HOST + path, {
        method: 'POST', headers: { Authorization: 'Nostr ' + btoa(JSON.stringify(event)) }, body: '{}',
      }), env as never, ctx);
      expect(res.status).toBe(401);
      expect(prepare).not.toHaveBeenCalled();
    });

    it('accepts a signature for an allowlisted public host and refuses one for any other host', async () => {
      const { env } = trapEnv();
      const allowlisted = { ...env, NIP98_PUBLIC_HOST_ALLOWLIST: 'api.divine.video' };
      const send = (signedFor: string) => worker.fetch(new Request(HOST + path, {
        method: 'POST', headers: { Authorization: signedHeader(signedFor + path) }, body: '{}',
      }), allowlisted as never, ctx);
      expect((await send(PUBLIC)).status).toBe(410);
      expect((await send('https://elsewhere.example')).status).toBe(401);
    });
  });
});

describe('parent-contact on a claimed 16+ case', () => {
  it('still reaches the contact handler, which pauses the response clock', async () => {
    const handler = vi.spyOn(ageReview, 'handleParentContact')
      .mockResolvedValue(new Response('{"success":true}', { status: 200 }));
    const { env } = trapEnv('age_16_plus_claimed');
    const url = `${HOST}/v1/minor-review-cases/case-1/parent-contact`;
    const res = await worker.fetch(new Request(url, {
      method: 'POST', headers: { Authorization: signedHeader(url) }, body: '{"email":"me@example.com"}',
    }), env as never, ctx);
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledWith(expect.any(Request), 'case-1', expect.any(String), expect.anything(), expect.anything());
  });

  it('answers 503 rather than 410 when the case cannot be read', async () => {
    const url = `${HOST}/v1/minor-review-cases/case-1/parent-contact`;
    const res = await worker.fetch(new Request(url, {
      method: 'POST', headers: { Authorization: signedHeader(url) }, body: '{}',
    }), {} as never, ctx);
    expect(res.status).toBe(503);
  });
});

describe('consent-video reviewer playback after retirement', () => {
  it('still routes to the playback handler so moderators can view stored clips', async () => {
    const handler = vi.spyOn(consentVideo, 'handleConsentVideo')
      .mockResolvedValue(new Response('clip', { status: 200 }));
    const res = await worker.fetch(
      new Request(`${HOST}/api/age-review/consent-video/receipt-1`),
      {} as never,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledWith(expect.any(Request), 'receipt-1', expect.anything(), expect.anything());
  });
});
