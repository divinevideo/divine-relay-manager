// ABOUTME: Tests that same-origin admin API calls carry no shared credential, and that
// ABOUTME: an expired Access session on the UI's origin says so instead of failing silently.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { ApiError, getApiHeaders, getWorkerInfo, SESSION_EXPIRED_CODE } from './adminApi';

const SAME_ORIGIN = window.location.origin;
const CROSS_ORIGIN = 'https://api-relay-prod.divine.video';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function stubCredentials() {
  vi.stubEnv('VITE_CF_ACCESS_CLIENT_ID', 'client-id.access');
  vi.stubEnv('VITE_CF_ACCESS_CLIENT_SECRET', 'client-secret');
  vi.stubEnv('VITE_ADMIN_API_KEY', 'admin-key');
}

describe('getApiHeaders', () => {
  it('sends no shared credential to the page\'s own origin', () => {
    stubCredentials();
    expect(getApiHeaders(SAME_ORIGIN)).toEqual({ 'Content-Type': 'application/json' });
    expect(getApiHeaders(`${SAME_ORIGIN}/staging-api`, '')).toEqual({});
  });

  it('never sends CF Access service-token headers even cross-origin, while keeping X-Admin-Key in dev', () => {
    stubCredentials();
    expect(getApiHeaders(CROSS_ORIGIN)).toEqual({
      'Content-Type': 'application/json',
      'X-Admin-Key': 'admin-key',
    });
  });

  it('sends no X-Admin-Key in production builds even if VITE_ADMIN_API_KEY is set', () => {
    stubCredentials();
    vi.stubEnv('DEV', false);
    expect(getApiHeaders(CROSS_ORIGIN)).toEqual({
      'Content-Type': 'application/json',
    });
  });
});

describe('a same-origin request whose Access session has expired', () => {
  it('does not follow the redirect to the Access login', async () => {
    const fetchSpy = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchSpy);
    await getWorkerInfo(SAME_ORIGIN);
    expect(fetchSpy).toHaveBeenCalledWith(`${SAME_ORIGIN}/api/info`, expect.objectContaining({ redirect: 'manual' }));
  });

  it('follows redirects as before on another origin', async () => {
    const fetchSpy = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchSpy);
    await getWorkerInfo(CROSS_ORIGIN);
    expect(fetchSpy).toHaveBeenCalledWith(`${CROSS_ORIGIN}/api/info`, expect.not.objectContaining({ redirect: 'manual' }));
  });

  it('tells the moderator to reload and sign in again', async () => {
    // What fetch gives back for a redirect it was told not to follow.
    const opaque = { type: 'opaqueredirect', ok: false, status: 0, statusText: '' } as Response;
    vi.stubGlobal('fetch', vi.fn(async () => opaque));
    const error = await getWorkerInfo(SAME_ORIGIN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: SESSION_EXPIRED_CODE, statusCode: 401 });
    expect((error as ApiError).message).toBe('Your sign-in has expired. Reload the page to sign in again.');
  });
});
