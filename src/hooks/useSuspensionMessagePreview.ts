// ABOUTME: The suspend dialog's "Message they'll get": asks the worker once per pause in typing,
// ABOUTME: and keeps the last text on screen while the next loads.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useAdminApi } from '@/hooks/useAdminApi';
import { previewFailureFrom } from '@/lib/adminApi';
import type { SuspensionDuration } from '../../shared/suspension';
import type { SuspensionMessage } from '../../shared/suspension-message';
import { previewReceipt } from '../../shared/suspension-preview';

/** How long typing must pause before the preview is asked for. */
export const PREVIEW_PAUSE_MS = 400;

/** The message, or the line to send to the Relay Manager team when there is none. */
export type PreviewResult = { text: string } | { receipt: string };

export type PreviewInput = { duration: SuspensionDuration | null; message: SuspensionMessage };

/**
 * `ready` is the dialog's checked input, or null while a field fails its check (nothing is asked
 * then). An answer is dropped as soon as the input moves on or the dialog closes (gcTime 0): the
 * key holds the moderator's note, and what the person was last told may change between openings.
 * So going back to earlier choices asks again.
 *
 * `open` is false while the dialog fades out, still mounted: nothing is asked from then on, not even
 * for choices waiting out the pause, and what was shown stays.
 */
export function useSuspensionMessagePreview(pubkey: string, ready: PreviewInput | null, open: boolean): {
  data?: PreviewResult;
  /** `data` does not answer the current input yet: it was edited since, or the answer is still loading. */
  outOfDate: boolean;
} {
  const api = useAdminApi();
  // Compared by value: the dialog builds a new object on every render.
  const key = ready === null ? null : JSON.stringify(ready);
  const [settled, setSettled] = useState<{ key: string; input: PreviewInput } | null>(null);
  useEffect(() => {
    if (!open) return;
    if (key === null) {
      setSettled(null);
      return;
    }
    // Rebuilt from the key, so the effect depends on the value alone.
    const timer = setTimeout(() => setSettled({ key, input: JSON.parse(key) as PreviewInput }), PREVIEW_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [key, open]);

  // Keyed by the settled input: while typing, the key stays on the last settled input, whose
  // answer is already cached, so nothing is asked until the pause ends.
  const query = useQuery({
    queryKey: ['suspension-message-preview', pubkey, settled?.key ?? null],
    // Every failure is an answer, a request that fails outright (an older worker's 404, no network, a
    // refused login) included. As an error it would drop the kept answer on the next edit, so the
    // dialog's notice would empty, refill and be announced again after every pause. The line is
    // written here, once, so its time stays the time the failure arrived.
    queryFn: async (): Promise<PreviewResult> => {
      try {
        const answer = await api.previewSuspensionMessage(pubkey, settled!.input);
        return 'text' in answer ? answer : { receipt: previewReceipt(answer.unavailable, new Date()) };
      } catch (error) {
        return { receipt: previewReceipt(previewFailureFrom(error), new Date()) };
      }
    },
    enabled: open && settled !== null,
    placeholderData: keepPreviousData,
    // Returning to the window, or reconnecting, asks again unless a message is already shown.
    staleTime: q => (q.state.data && 'text' in q.state.data ? Infinity : 0),
    gcTime: 0,
    // Offline, ask anyway and fail at once. The default would pause instead: the old text would stay,
    // and the paused request would outlive the dialog, holding the note, and be sent on reconnecting.
    networkMode: 'always',
    // 'always' turns this off by default.
    refetchOnReconnect: true,
  });
  // The key is compared as well because nothing is being fetched during the pause after an edit.
  const outOfDate = query.isFetching || (settled?.key ?? null) !== key;
  return { data: query.data, outOfDate };
}
