// ABOUTME: Who wrote each post this tab has read, kept for when the post can't be read again.
// ABOUTME: A post's id fixes its author, so one that was read once still holds.

import type { QueryClient } from '@tanstack/react-query';

// Per cache rather than in the pane: a post can become unreadable (its author
// suspended, say) after the report was closed, and reopening it must still find
// the author. Only ids and pubkeys, never the post.
const authors = new WeakMap<QueryClient, Map<string, string>>();

export function rememberPostAuthor(client: QueryClient, eventId: string, pubkey: string): void {
  const known = authors.get(client) ?? new Map<string, string>();
  known.set(eventId, pubkey);
  authors.set(client, known);
}

export function knownPostAuthor(client: QueryClient, eventId: string): string | undefined {
  return authors.get(client)?.get(eventId);
}
