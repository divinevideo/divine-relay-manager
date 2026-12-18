import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getAccountNotices = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => ({ getAccountNotices }) }));

import { useAccountNotices } from './useAccountNotices';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const row = (id: number) => ({ id, kind: 'ACCOUNT_BANNED', source: 'moderator', state: 'sent', createdAt: '2026-12-18 10:00:00', stateAt: '2026-12-18 10:00:00' });

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('useAccountNotices', () => {
  beforeEach(() => { getAccountNotices.mockReset(); });

  // The cache key must carry the account, or the second one shows the first one's messages.
  it('keeps each account its own rows', async () => {
    getAccountNotices.mockImplementation(async (pubkey: string) => [row(pubkey === A ? 1 : 2)]);
    const { result, rerender } = renderHook(({ pk }) => useAccountNotices(pk), { wrapper, initialProps: { pk: A } });
    await waitFor(() => expect(result.current.notices.map(n => n.id)).toEqual([1]));

    rerender({ pk: B });
    await waitFor(() => expect(result.current.notices.map(n => n.id)).toEqual([2]));
    expect(getAccountNotices).toHaveBeenCalledWith(A);
    expect(getAccountNotices).toHaveBeenCalledWith(B);
  });

  it('asks for nothing without an account', () => {
    renderHook(() => useAccountNotices(null), { wrapper });
    expect(getAccountNotices).not.toHaveBeenCalled();
  });
});
