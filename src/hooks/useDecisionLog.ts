// ABOUTME: Hook to fetch and manage moderation decision history
// ABOUTME: Tracks what actions have been taken on report targets

import { useQuery } from "@tanstack/react-query";
import { useAdminApi } from "@/hooks/useAdminApi";
import { AUTO_HIDE_ACTION, getLatestAutoHideState } from "@/lib/constants";
import { latestHandlingSinceReopen } from "@/lib/seriesDecision";

// Address reads ask the worker to canonicalize the coordinate and scope the history
// to address decisions. Event ids keep their existing history lookup.
export function useDecisionLog(targetId: string | null | undefined, targetType?: 'address') {
  const { getDecisions } = useAdminApi();

  const { data, isLoading, isPending, error, refetch } = useQuery({
    queryKey: targetType ? ['decisions', targetId, targetType] : ['decisions', targetId],
    queryFn: async () => {
      if (!targetId) return [];
      return targetType ? getDecisions(targetId, targetType) : getDecisions(targetId);
    },
    enabled: !!targetId,
    staleTime: 30_000, // Cache decisions for 30s when navigating between reports
  });

  // Check if target has any decisions
  const hasDecisions = (data?.length ?? 0) > 0;

  // The newest decision that handled the report, since its last reopen (#324):
  // see latestHandlingSinceReopen. Rows come newest first (created_at, then id).
  const latestHandlingDecision = latestHandlingSinceReopen(data);
  const hasHandlingDecisions = latestHandlingDecision !== undefined;

  // A delete counts until a later restore_event row: EventActions' and
  // EventDetail's Restore Event, the events list's Allow Event, and report
  // detail's Undo toast log one beside the relay call. Decisions come newest
  // first, so the first of these wins. The moderation queue's allow and the
  // report pane's reverse auto-hide write no restore_event row, and the worker
  // records allow_event only in moderation_targets, so after those a delete
  // still counts.
  const latestDeleteOrRestore = data?.find(d =>
    d.action === 'delete_event' || d.action === 'delete' || d.action === 'restore_event');
  const isDeleted = data === undefined
    ? undefined
    : latestDeleteOrRestore?.action === 'delete_event' || latestDeleteOrRestore?.action === 'delete';
  const isMediaBlocked = data?.some(d => d.action === 'block_media' || d.action === 'PERMANENT_BAN');

  // Auto-hide specific checks
  const latestAutoHideAction = getLatestAutoHideState(data?.map(d => d.action) ?? []);
  const isAutoHideRestoreFailed = latestAutoHideAction === AUTO_HIDE_ACTION.restoreFailed;
  // The ban landed, but the worker could not check for a moderator's restore racing it
  const isAutoHideUnresolved = latestAutoHideAction === AUTO_HIDE_ACTION.unresolved;
  const isAutoHidden = latestAutoHideAction === AUTO_HIDE_ACTION.hidden
    || latestAutoHideAction === AUTO_HIDE_ACTION.unresolved
    || isAutoHideRestoreFailed;
  const isAutoHideConfirmed = latestAutoHideAction === AUTO_HIDE_ACTION.confirmed;
  const isAutoHideRestored = latestAutoHideAction === AUTO_HIDE_ACTION.restored || latestAutoHideAction === AUTO_HIDE_ACTION.reversed;
  const isPendingReview = isAutoHidden;

  return {
    decisions: data || [],
    hasDecisions,
    hasHandlingDecisions,
    latestHandlingDecision,
    isDeleted,
    isMediaBlocked,
    isAutoHidden,
    isAutoHideConfirmed,
    isAutoHideRestored,
    isAutoHideRestoreFailed,
    isAutoHideUnresolved,
    isPendingReview,
    isLoading,
    /**
     * No decisions have been read yet: loading, retrying, or held back offline
     * (where isLoading is false). Until then "nothing recorded" is not known.
     */
    isPending,
    error,
    refetch,
  };
}
