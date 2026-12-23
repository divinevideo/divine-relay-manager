// ABOUTME: Signals that an account action ran, so an open account-message list re-reads for a
// ABOUTME: while: the worker records each message after its response, not before.

// The worker sends the message after answering, then records it. A send usually settles within a
// few seconds; this window covers that with room to spare.
export const ACCOUNT_NOTICE_REFRESH_WINDOW_MS = 30_000;
export const ACCOUNT_NOTICE_REFRESH_INTERVAL_MS = 3_000;

const refreshUntil = new Map<string, number>();
const listeners = new Set<(pubkey: string) => void>();

/** Record that an action that can send this account a message just settled. */
export function noteAccountAction(pubkey: string, now = Date.now()): void {
  const key = pubkey.toLowerCase();
  refreshUntil.set(key, now + ACCOUNT_NOTICE_REFRESH_WINDOW_MS);
  for (const listener of listeners) listener(key);
}

/** Whether this account's message list should still be re-read after a recent action. */
export function isRefreshingAccountNotices(pubkey: string, now = Date.now()): boolean {
  const key = pubkey.toLowerCase();
  const until = refreshUntil.get(key);
  if (until === undefined) return false;
  if (now < until) return true;
  refreshUntil.delete(key);
  return false;
}

/** Calls `listener` with the lowercase account after each action. Returns the unsubscribe. */
export function onAccountAction(listener: (pubkey: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
