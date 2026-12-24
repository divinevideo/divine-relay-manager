// ABOUTME: Tests that environment lookups recognise an API address whether it is the
// ABOUTME: configured cross-origin one or its same-origin form on the admin UI hostname.

import { describe, it, expect, vi, afterEach } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

async function load() {
  vi.stubEnv('VITE_PROD_RELAY_URL', 'wss://relay.example.com');
  vi.stubEnv('VITE_PROD_API_URL', 'https://api.example.com');
  vi.resetModules();
  const sameOriginApi = await import('./sameOriginApi');
  vi.spyOn(sameOriginApi, 'resolveApiUrl').mockImplementation((url) =>
    url === 'https://api.example.com' ? 'https://ui.example.com' : url);
  return import('./environments');
}

describe('getCurrentEnvironment', () => {
  it('recognises production by its same-origin address', async () => {
    const { getCurrentEnvironment } = await load();
    expect(getCurrentEnvironment('wss://relay.example.com', 'https://ui.example.com')?.id).toBe('production');
  });

  it('still recognises production by its configured address', async () => {
    const { getCurrentEnvironment } = await load();
    expect(getCurrentEnvironment('wss://relay.example.com', 'https://api.example.com')?.id).toBe('production');
  });

  it('does not match another address', async () => {
    const { getCurrentEnvironment } = await load();
    expect(getCurrentEnvironment('wss://relay.example.com', 'https://other.example.com')).toBeUndefined();
  });
});

describe('getEnvironmentByApiUrl', () => {
  it('recognises production by its same-origin address', async () => {
    const { getEnvironmentByApiUrl } = await load();
    expect(getEnvironmentByApiUrl('https://ui.example.com')?.id).toBe('production');
  });
});

describe('environments', () => {
  // The app compares an environment's address with the one it is using (deep
  // links, the selector), so both must be the same form.
  it('lists production at the address the app uses', async () => {
    const { environments } = await load();
    expect(environments.find((e) => e.id === 'production')?.apiUrl).toBe('https://ui.example.com');
  });
});
