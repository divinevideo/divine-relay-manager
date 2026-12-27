// ABOUTME: What to refresh after anything that can change whether a report is resolved.
// ABOUTME: One list, so no resolving or reopening handler can leave a report feed stale.

import type { QueryClient } from '@tanstack/react-query';

// First element of the resolved-history query key (useResolvedHistory).
export const RESOLVED_HISTORY_KEY_ROOT = 'reports-resolved';

// Resolving or reopening a target changes three cached reads:
// - the queue's client-side resolved set and pending-review split;
// - the needs-attention feed, which the worker filters by the same decisions
//   and labels, so a resolved target leaves it and a reopened one returns;
// - loaded resolved history, the complement of that feed. Without this a newly
//   resolved target shows in neither view until history is next read, and a
//   reopened one shows in both. Every loaded page is re-read while the history
//   view is open; otherwise the pages are marked stale and re-read when it
//   opens.
export function invalidateResolutionState(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: ['resolution-state'] });
  queryClient.invalidateQueries({ queryKey: ['reports'] });
  queryClient.invalidateQueries({ queryKey: [RESOLVED_HISTORY_KEY_ROOT] });
}

// Decision rows feed both the target's history and the report queues.
export async function invalidateDecisionReads(queryClient: QueryClient): Promise<void> {
  // Invalidation alone can reuse a pending first fetch, allowing an answer
  // from before the decision was written to become fresh cache data.
  await Promise.all([
    queryClient.cancelQueries({ queryKey: ['decisions'] }),
    queryClient.cancelQueries({ queryKey: ['resolution-state'] }),
    queryClient.cancelQueries({ queryKey: ['reports'] }),
    queryClient.cancelQueries({ queryKey: [RESOLVED_HISTORY_KEY_ROOT] }),
  ]);
  queryClient.invalidateQueries({ queryKey: ['decisions'] });
  invalidateResolutionState(queryClient);
}

export async function invalidateBannedEvents(queryClient: QueryClient): Promise<void> {
  // With no cached result, invalidation would reuse a pending pre-action
  // read. Its reply could then keep deleted events visible until the poll.
  await queryClient.cancelQueries({ queryKey: ['banned-events'], exact: true });
  await queryClient.invalidateQueries({ queryKey: ['banned-events'], exact: true });
}
