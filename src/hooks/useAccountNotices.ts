// ABOUTME: Hook to read the messages the system sent to an account.
// ABOUTME: Recorded by the worker for every suspension, update, restore and ban message.

import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAdminApi } from '@/hooks/useAdminApi';
import type { AccountNotice } from '@/lib/adminApi';
import {
  ACCOUNT_NOTICE_REFRESH_INTERVAL_MS,
  isRefreshingAccountNotices,
  onAccountAction,
} from '@/lib/accountNoticeRefresh';

export function useAccountNotices(pubkey: string | null | undefined) {
  const { getAccountNotices } = useAdminApi();
  const queryClient = useQueryClient();

  // The worker records a message after its response, so a read straight after an action usually
  // misses it. Re-read at once, then on an interval while the refresh window lasts (below).
  useEffect(() => {
    if (!pubkey) return;
    const key = pubkey.toLowerCase();
    return onAccountAction(acted => {
      if (acted !== key) return;
      // Cancel first: a read still in flight may predate the action, and an invalidate would
      // join it instead of reading again.
      const queryKey = ['account-notices', pubkey];
      void queryClient.cancelQueries({ queryKey }).then(() => queryClient.invalidateQueries({ queryKey }));
    });
  }, [pubkey, queryClient]);

  const refreshing = () => !!pubkey && isRefreshingAccountNotices(pubkey);
  const { data, isPending, error } = useQuery({
    queryKey: ['account-notices', pubkey],
    queryFn: async (): Promise<AccountNotice[]> => {
      if (!pubkey) return [];
      return getAccountNotices(pubkey);
    },
    enabled: !!pubkey,
    // A list reopened during the refresh window reads again rather than reusing the cache.
    staleTime: () => (refreshing() ? 0 : 30_000),
    refetchInterval: () => (refreshing() ? ACCOUNT_NOTICE_REFRESH_INTERVAL_MS : false),
  });

  return { notices: data ?? [], isPending, error };
}
