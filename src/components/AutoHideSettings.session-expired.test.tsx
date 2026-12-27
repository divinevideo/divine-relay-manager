// ABOUTME: On the admin UI's own origin, an expired Access session makes the auto-hide
// ABOUTME: config read say to reload and sign in, rather than failing on the Access redirect.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

import { TestApp } from '@/test/TestApp';
import { opaqueRedirect } from '@/test/opaqueRedirect';
import * as sameOriginApi from '@/lib/sameOriginApi';
import { AutoHideSettings } from './AutoHideSettings';

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ getModeratorToken: () => 'login-tok' }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AutoHideSettings on the admin UI origin', () => {
  it('says the sign-in expired when Access redirects the config read', async () => {
    vi.spyOn(sameOriginApi, 'resolveApiUrl').mockReturnValue(window.location.origin);
    const fetchMock = vi.fn(async () => opaqueRedirect());
    vi.stubGlobal('fetch', fetchMock);

    render(<TestApp><AutoHideSettings /></TestApp>);

    expect(await screen.findByText(/Your sign-in has expired\. Reload the page to sign in again\./)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      `${window.location.origin}/api/report-watcher/config`, expect.objectContaining({ redirect: 'manual' }),
    );
  });
});
