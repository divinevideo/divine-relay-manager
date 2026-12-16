// ABOUTME: Pins the retired Divine Greenlight intake routes (16+ accounts only,
// ABOUTME: 2026-12-15): signed requests get 410 and nothing is stored or sent.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import worker from './index';
import * as consentVideo from './consent-video';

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

// Every binding these routes used to touch, each one throwing or recording, so
// a 410 that still wrote a row, stored a clip or sent mail fails the test.
function trapEnv() {
  const prepare = vi.fn(() => { throw new Error('D1 must not be touched'); });
  const r2 = {
    head: vi.fn(), put: vi.fn(), get: vi.fn(), delete: vi.fn(), createMultipartUpload: vi.fn(),
  };
  return {
    env: {
      DB: { prepare, batch: prepare, exec: prepare },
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
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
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
      expect(prepare).not.toHaveBeenCalled();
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
