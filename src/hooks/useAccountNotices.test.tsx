import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getAccountNotices = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => ({ getAccountNotices }) }));

import { useAccountNotices } from './useAccountNotices';
import {
  ACCOUNT_NOTICE_REFRESH_INTERVAL_MS,
  ACCOUNT_NOTICE_REFRESH_WINDOW_MS,
  noteAccountAction,
} from '@/lib/accountNoticeRefresh';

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

  // The worker records a message after its response, so a read straight after the action
  // usually misses it. An open list re-reads at once and then keeps re-reading for a while.
  describe('after an account action', () => {
    afterEach(() => { vi.useRealTimers(); });
    const settle = () => act(() => vi.advanceTimersByTimeAsync(0));

    it('re-reads at once and then on an interval for the refresh window, while the list stays open', async () => {
      vi.useFakeTimers();
      const C = 'c1'.repeat(32);
      getAccountNotices.mockResolvedValue([]);
      const { result } = renderHook(() => useAccountNotices(C), { wrapper });
      await settle();
      expect(getAccountNotices).toHaveBeenCalledTimes(1);

      getAccountNotices.mockResolvedValue([row(7)]);
      act(() => noteAccountAction(C.toUpperCase()));
      await settle();
      expect(getAccountNotices).toHaveBeenCalledTimes(2);
      expect(result.current.notices.map(n => n.id)).toEqual([7]);

      await act(() => vi.advanceTimersByTimeAsync(ACCOUNT_NOTICE_REFRESH_INTERVAL_MS));
      expect(getAccountNotices).toHaveBeenCalledTimes(3);

      await act(() => vi.advanceTimersByTimeAsync(ACCOUNT_NOTICE_REFRESH_WINDOW_MS));
      const atWindowEnd = getAccountNotices.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(10 * ACCOUNT_NOTICE_REFRESH_INTERVAL_MS));
      expect(getAccountNotices).toHaveBeenCalledTimes(atWindowEnd);
    });

    it('ignores an action on another account', async () => {
      vi.useFakeTimers();
      const C = 'c2'.repeat(32);
      getAccountNotices.mockResolvedValue([]);
      renderHook(() => useAccountNotices(C), { wrapper });
      await settle();
      act(() => noteAccountAction('d2'.repeat(32)));
      await act(() => vi.advanceTimersByTimeAsync(3 * ACCOUNT_NOTICE_REFRESH_INTERVAL_MS));
      expect(getAccountNotices).toHaveBeenCalledTimes(1);
    });

    // The cached read is otherwise fresh for 30 seconds, so reopening the account would show
    // the list from before the action.
    it('re-reads on reopen within the window, even though the earlier read is still fresh', async () => {
      vi.useFakeTimers();
      const C = 'c3'.repeat(32);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const shared = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
      getAccountNotices.mockResolvedValue([]);
      const first = renderHook(() => useAccountNotices(C), { wrapper: shared });
      await settle();
      first.unmount();

      noteAccountAction(C);
      renderHook(() => useAccountNotices(C), { wrapper: shared });
      await settle();
      expect(getAccountNotices).toHaveBeenCalledTimes(2);
    });
  });
});
