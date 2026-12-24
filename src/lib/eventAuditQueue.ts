// ABOUTME: Orders an event's decision-log writes across the panes that act on it
// ABOUTME: (report pane, event viewer, events list), per query client, environment and event

import type { QueryClient } from '@tanstack/react-query';

// The decision log reads an event's newest row, so each row must land after
// the one before it, in the order the actions were applied. Pending writes
// are kept with the query client, keyed by environment (API URL) and event:
// an Undo toast can outlive the pane that queued its write, and the report
// pane, event viewer and events list can act on the same event in one tab.
// Dropped once settled, unless a later write has replaced it.
const queues = new WeakMap<QueryClient, Map<string, Promise<boolean>>>();

function writesFor(queryClient: QueryClient): Map<string, Promise<boolean>> {
  let writes = queues.get(queryClient);
  if (!writes) {
    writes = new Map();
    queues.set(queryClient, writes);
  }
  return writes;
}

const keyFor = (apiUrl: string | undefined, eventId: string) => `${apiUrl}:${eventId}`;

/** The event's pending writes, if any; resolves to whether they all recorded. */
export function pendingEventAudit(
  queryClient: QueryClient,
  apiUrl: string | undefined,
  eventId: string,
): Promise<boolean> | undefined {
  return writesFor(queryClient).get(keyFor(apiUrl, eventId));
}

/**
 * Queue a decision-log write for an event, after its earlier ones. Call it as
 * soon as the action has applied, so its place in the queue is the action's.
 * `write` is told whether the earlier writes recorded (a failure is carried
 * forward until an action can show it) and whether it is still the newest
 * write queued for the event. Resolves to what `write` returns, or false if
 * it throws; never rejects.
 */
export function queueEventAudit(
  queryClient: QueryClient,
  apiUrl: string | undefined,
  eventId: string,
  write: (earlierRecorded: boolean, isLatest: () => boolean) => Promise<boolean>,
): Promise<boolean> {
  const writes = writesFor(queryClient);
  const key = keyFor(apiUrl, eventId);
  const earlier = writes.get(key);
  const pending: Promise<boolean> = Promise.resolve(earlier)
    .then(recorded => write(recorded !== false, () => writes.get(key) === pending))
    .catch(error => {
      console.warn('[eventAuditQueue] audit write handling failed', error);
      return false;
    });
  writes.set(key, pending);
  void pending.then(() => {
    if (writes.get(key) === pending) writes.delete(key);
  });
  return pending;
}
