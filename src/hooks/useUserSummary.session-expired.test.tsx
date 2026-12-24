// ABOUTME: On the admin UI's own origin, an expired Access session makes the user summary
// ABOUTME: fail with the sign-in-expired error, rather than on the Access redirect.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { opaqueRedirect } from '@/test/opaqueRedirect';
import { SESSION_EXPIRED_CODE } from '@/lib/adminApi';
import { useUserSummary } from './useUserSummary';

vi.mock('@/hooks/useAdminApi', () => ({
  useApiUrl: () => window.location.origin,
}));

afterEach(() => vi.unstubAllGlobals());

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('useUserSummary on the admin UI origin', () => {
  it('fails with the sign-in-expired error when Access redirects the request', async () => {
    const fetchMock = vi.fn(async () => opaqueRedirect());
    vi.stubGlobal('fetch', fetchMock);

    const post = { id: 'c'.repeat(64), pubkey: 'a'.repeat(64), created_at: 1751000000, kind: 1, tags: [], content: 'hi', sig: 'd'.repeat(128) };
    const { result } = renderHook(() => useUserSummary('a'.repeat(64), [post], [], []), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toMatchObject({ code: SESSION_EXPIRED_CODE });
    expect(fetchMock).toHaveBeenCalledWith(
      `${window.location.origin}/api/summarize-user`, expect.objectContaining({ redirect: 'manual' }),
    );
  });
});
