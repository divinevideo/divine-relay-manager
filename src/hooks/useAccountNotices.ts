// ABOUTME: Hook to read the messages the system sent to an account.
// ABOUTME: Recorded by the worker for every suspension, update, restore and ban message.

import { useQuery } from '@tanstack/react-query';
import { useAdminApi } from '@/hooks/useAdminApi';
import type { AccountNotice } from '@/lib/adminApi';

export function useAccountNotices(pubkey: string | null | undefined) {
  const { getAccountNotices } = useAdminApi();

  const { data, isPending, error } = useQuery({
    queryKey: ['account-notices', pubkey],
    queryFn: async (): Promise<AccountNotice[]> => {
      if (!pubkey) return [];
      return getAccountNotices(pubkey);
    },
    enabled: !!pubkey,
    // No invalidation after a moderator action: the row is recorded after the response,
    // so an immediate refetch would usually miss it. The next mount picks it up.
    staleTime: 30_000,
  });

  return { notices: data ?? [], isPending, error };
}
