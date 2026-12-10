// ABOUTME: The suspend dialog's "Message they'll get": asks the worker once per pause in typing,
// ABOUTME: and keeps the last text on screen while the next loads.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useAdminApi } from '@/hooks/useAdminApi';
import type { SuspensionMessagePreview } from '@/lib/adminApi';
import type { SuspensionDuration } from '../../shared/suspension';
import type { SuspensionMessage } from '../../shared/suspension-message';

/** How long typing must pause before the preview is asked for. */
export const PREVIEW_PAUSE_MS = 400;

export type PreviewInput = { duration: SuspensionDuration | null; message: SuspensionMessage };

/**
 * `ready` is the dialog's checked input, or null while a field fails its check (nothing is asked
 * then). The cache dies with the dialog (gcTime 0), so each opening reads the account's told end
 * date fresh; within one opening an input already previewed is not asked for again (staleTime).
 */
export function useSuspensionMessagePreview(pubkey: string, ready: PreviewInput | null): {
  data?: SuspensionMessagePreview;
  /** `data` does not answer the current input yet: it was edited since, or the answer is still loading. */
  outOfDate: boolean;
  isPending: boolean; isError: boolean;
} {
  const api = useAdminApi();
  // Compared by value: the dialog builds a new object on every render.
  const key = ready === null ? null : JSON.stringify(ready);
  const [settled, setSettled] = useState<{ key: string; input: PreviewInput } | null>(null);
  useEffect(() => {
    if (key === null) {
      setSettled(null);
      return;
    }
    // Rebuilt from the key, so the effect depends on the value alone.
    const timer = setTimeout(() => setSettled({ key, input: JSON.parse(key) as PreviewInput }), PREVIEW_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [key]);

  // Keyed by the settled input: while typing, the key stays on the last settled input, whose
  // answer is already cached, so nothing is asked until the pause ends.
  const query = useQuery({
    queryKey: ['suspension-message-preview', pubkey, settled?.key ?? null],
    queryFn: () => api.previewSuspensionMessage(pubkey, settled!.input),
    enabled: settled !== null,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  // The key is compared as well because nothing is being fetched during the pause after an edit.
  const outOfDate = query.isFetching || (settled?.key ?? null) !== key;
  return { data: query.data, outOfDate, isPending: query.isPending, isError: query.isError };
}
