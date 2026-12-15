// ABOUTME: Who wrote each post this tab has read, kept for when the post can't be read again.
// ABOUTME: A post's id fixes its author, so one that was read once still holds.

import { useCallback, useSyncExternalStore } from 'react';
import type { QueryClient } from '@tanstack/react-query';

// Per cache rather than in the pane: a post can become unreadable (its author
// suspended, say) after the report was closed, and reopening it must still find
// the author. Only ids and pubkeys, never the post.
const authors = new WeakMap<QueryClient, Map<string, string>>();
const listeners = new WeakMap<QueryClient, Set<() => void>>();

export function rememberPostAuthor(client: QueryClient, eventId: string, pubkey: string): void {
  const known = authors.get(client) ?? new Map<string, string>();
  if (known.get(eventId) === pubkey) return;
  known.set(eventId, pubkey);
  authors.set(client, known);
  // Told after the current render, since a pane may record an author while it renders.
  const subscribed = listeners.get(client);
  if (subscribed?.size) queueMicrotask(() => subscribed.forEach(listener => listener()));
}

export function knownPostAuthor(client: QueryClient, eventId: string): string | undefined {
  return authors.get(client)?.get(eventId);
}

/**
 * The post's known author, re-rendering when one is recorded: a read that finds
 * the post can record its author before the rest of that read has answered.
 */
export function usePostAuthor(client: QueryClient, eventId: string | undefined): string | undefined {
  const subscribe = useCallback((listener: () => void) => {
    const subscribed = listeners.get(client) ?? new Set<() => void>();
    subscribed.add(listener);
    listeners.set(client, subscribed);
    return () => { subscribed.delete(listener); };
  }, [client]);
  return useSyncExternalStore(subscribe, () => (eventId ? knownPostAuthor(client, eventId) : undefined));
}
