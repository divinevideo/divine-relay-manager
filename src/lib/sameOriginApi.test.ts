// ABOUTME: Tests mapping the admin API onto the admin UI's own origin, so each
// ABOUTME: moderator's Access session authenticates the call instead of a shared token.

import { describe, it, expect } from 'vitest';
import { isSameOriginApi, resolveApiUrl } from './sameOriginApi';

const UI = new URL('https://relay.admin.divine.video/reports');
const config = {
  uiHost: 'relay.admin.divine.video',
  prodApiUrl: 'https://api-relay-prod.divine.video',
  stagingApiUrl: 'https://api-relay-staging.divine.video',
};

describe('resolveApiUrl', () => {
  describe('on the admin UI hostname', () => {
    it('serves production from the page\'s own origin', () => {
      expect(resolveApiUrl('https://api-relay-prod.divine.video', UI, config)).toBe('https://relay.admin.divine.video');
    });

    it('serves staging from /staging-api on the page\'s own origin', () => {
      expect(resolveApiUrl('https://api-relay-staging.divine.video', UI, config))
        .toBe('https://relay.admin.divine.video/staging-api');
    });

    it('matches a saved address with a trailing slash', () => {
      expect(resolveApiUrl('https://api-relay-prod.divine.video/', UI, config)).toBe('https://relay.admin.divine.video');
    });

    it('leaves any other address alone, such as a local worker', () => {
      expect(resolveApiUrl('http://localhost:8787', UI, config)).toBe('http://localhost:8787');
    });
  });

  it('leaves the address alone on any other hostname, such as a preview', () => {
    const preview = new URL('https://abc123.divine-relay-admin.pages.dev/');
    expect(resolveApiUrl('https://api-relay-prod.divine.video', preview, config)).toBe('https://api-relay-prod.divine.video');
  });

  it('leaves the address alone when no UI hostname is configured', () => {
    expect(resolveApiUrl('https://api-relay-prod.divine.video', UI, { ...config, uiHost: undefined }))
      .toBe('https://api-relay-prod.divine.video');
  });

  it('leaves the address alone when its environment is not configured', () => {
    expect(resolveApiUrl('https://api-relay-staging.divine.video', UI, { ...config, stagingApiUrl: undefined }))
      .toBe('https://api-relay-staging.divine.video');
  });
});

describe('isSameOriginApi', () => {
  it('is true for the page\'s own origin, with or without a path', () => {
    expect(isSameOriginApi('https://relay.admin.divine.video', UI)).toBe(true);
    expect(isSameOriginApi('https://relay.admin.divine.video/staging-api', UI)).toBe(true);
  });

  it('is false for another host', () => {
    expect(isSameOriginApi('https://api-relay-prod.divine.video', UI)).toBe(false);
  });

  it('is false for an address that does not parse', () => {
    expect(isSameOriginApi('not a url', UI)).toBe(false);
  });
});
