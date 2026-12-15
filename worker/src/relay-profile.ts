// ABOUTME: Shared relay query helpers and best-effort account identity lookup.
// ABOUTME: Extracted from index.ts so ReportWatcher and age-review can use them without a circular import.

import { RELAY_WALK_DEADLINE_MS } from '../../shared/relay-pager';
import { parseKind0Profile, type ReportedProfile } from './report-note';

// Query relay for events matching a filter.
//
// Follows the #186 contract: `success` answers "did the relay confirm the end
// of the set (EOSE)?" -- a timeout, an early close, or a NIP-01 CLOSED are all
// `success: false`, so an absence-sensitive caller (/api/reports) can never
// mistake an unconfirmed read for a confirmed empty one. Every outcome still carries the events that did arrive. `complete` is
// retained (optional, only set on EOSE) so callers that adopted the interim
// flag-based contract keep type-checking; it is an alias of the confirmed path.
//
// `opts.timeoutMs` bounds connect + query + streaming together. The default
// stays 5000 for callers that use the default. Paged reads and reconciliation
// supply their own timeouts.
//
// `opts.byteBudget` caps how much event text one read holds: the relay sends a
// whole page at once and every event is kept until the read ends, so a page of
// maximum-size events could outgrow a Durable Object's memory. The read stops
// before the event that would take it past the budget, hangs up, and resolves
// `success: false` with `byteBudgetReached: true`, the events it kept, and
// `cutAt`, the created_at of the event it dropped (when it has one). It always
// keeps the first event, so a caller can make progress whatever the budget.
// Measured as the length of each EVENT frame's text in UTF-16 code units,
// close to its size in bytes for ASCII. No budget by default.
//
// `opts.strict` fails the read, at once, on a frame it cannot use: one that is
// not JSON text, or is neither a JSON array nor an object, and an EVENT for
// another subscription. Such a frame may have held one of the events, and an
// EOSE after it would confirm the set without that event. Other frames (NOTICE,
// AUTH) still pass. Off by default: a read ignores those frames, as before.
export const DEFAULT_QUERY_TIMEOUT_MS = 5000;

export async function queryRelay(
  filter: object,
  relayUrl: string,
  opts?: { timeoutMs?: number; byteBudget?: number; strict?: boolean }
): Promise<{ success: boolean; events?: object[]; error?: string; complete?: boolean; byteBudgetReached?: true; cutAt?: number }> {
  return new Promise((resolve) => {
    try {
      const ws = new WebSocket(relayUrl);
      let resolved = false;
      const events: object[] = [];
      let eventBytes = 0;
      const subId = `query-${Date.now()}`;

      // Closing is best-effort cleanup, so a throw from it must not escape and
      // strand the promise. Every exit resolves before closing, so swallowing
      // here is what guarantees settlement.
      const closeQuietly = () => {
        try {
          ws.close();
        } catch (err) {
          console.warn('[queryRelay] socket close threw:', err);
        }
      };

      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          resolve({ success: false, events: events.slice(), error: `Relay query timed out before EOSE (${events.length} events received)` });
          closeQuietly();
        }
      }, opts?.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS);

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify(['REQ', subId, filter]));
      });

      // opts.strict only: the frame may have held one of the events.
      const refuseFrame = (what: string) => {
        clearTimeout(timeout);
        resolved = true;
        resolve({ success: false, events: events.slice(), error: `Relay sent ${what} (${events.length} events received)` });
        closeQuietly();
      };

      ws.addEventListener('message', (msg) => {
        if (resolved) return;
        let data;
        try {
          // A binary frame is not JSON text either.
          if (typeof msg.data !== 'string') throw new TypeError('Not a text frame');
          data = JSON.parse(msg.data);
        } catch {
          // Ignore parse errors, unless the read is strict.
          if (opts?.strict) refuseFrame('a frame that is not JSON text');
          return;
        }
        // No frame to read in a JSON value that is neither an array nor an object.
        if (data === null || typeof data !== 'object') {
          if (opts?.strict) refuseFrame('a frame that is neither a JSON array nor an object');
          return;
        }
        // Only EOSE, the frame that ends a read successfully, must be a real
        // array (NIP-01): an object with the same numeric keys cannot confirm
        // a page early. EVENT and CLOSED keep any outer shape: the caller
        // verifies an EVENT's payload, and a CLOSED in either shape fails the
        // read. The check is of the outer shape only.
        if (data[0] === 'EVENT' && data[1] === subId) {
          // A text frame: JSON.parse above has already read it as a string.
          const frameBytes = (msg.data as string).length;
          if (opts?.byteBudget !== undefined && events.length > 0 && eventBytes + frameBytes > opts.byteBudget) {
            clearTimeout(timeout);
            resolved = true;
            const droppedAt = (data[2] as { created_at?: unknown } | null)?.created_at;
            resolve({
              success: false,
              events: events.slice(),
              error: `Relay read stopped at its byte budget of ${opts.byteBudget} (${events.length} events kept)`,
              byteBudgetReached: true,
              ...(typeof droppedAt === 'number' && Number.isFinite(droppedAt) ? { cutAt: droppedAt } : {}),
            });
            closeQuietly();
            return;
          }
          eventBytes += frameBytes;
          events.push(data[2]);
        } else if (Array.isArray(data) && data[0] === 'EOSE' && data[1] === subId) {
          clearTimeout(timeout);
          resolved = true;
          // EOSE = relay confirmed end of stored events, so an empty result is real.
          resolve({ success: true, events, complete: true });
          closeQuietly();
        } else if (data[0] === 'CLOSED' && data[1] === subId) {
          // NIP-01: the relay ended the subscription instead of fulfilling it,
          // with a machine-readable reason. Without this branch the socket sits
          // until the timeout, so a failure the relay already reported gets
          // called a timeout instead, 5s later than it needed to be.
          clearTimeout(timeout);
          resolved = true;
          const reason = typeof data[2] === 'string' && data[2] ? data[2] : 'no reason given';
          resolve({ success: false, events: events.slice(), error: `Relay closed the subscription: ${reason}` });
          closeQuietly();
        } else if (opts?.strict && data[0] === 'EVENT') {
          refuseFrame('an EVENT for another subscription');
        }
      });

      ws.addEventListener('error', () => {
        if (!resolved) {
          clearTimeout(timeout);
          resolved = true;
          resolve({ success: false, events: events.slice(), error: 'WebSocket error' });
          closeQuietly();
        }
      });

      ws.addEventListener('close', () => {
        if (!resolved) {
          clearTimeout(timeout);
          resolved = true;
          // Closed before EOSE: absence is unconfirmed, so this is a failure.
          // The only exit that does not closeQuietly() -- the socket is already
          // closing, which is why we are here.
          resolve({ success: false, events: events.slice(), error: `Relay closed before EOSE (${events.length} events received)` });
        }
      });
    } catch (error) {
      resolve({ success: false, error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
}

// Per-page bound for the paged walks (report walk, resolution-label walk). The
// relay sends nothing until its whole query finishes and keeps running it for up
// to 30s after the client hangs up, so a slow page is waited out once and never
// retried: a retry would double the database load for the same answer. Every
// relayPageFetcher caller is such a walk, so the bound lives here. A timeout
// still fails the page (#186); it never becomes a short list.
export const RELAY_WALK_PAGE_TIMEOUT_MS = 15000;

// Overall walk deadline: see shared/relay-pager.ts. Under the browser's bounds so
// the worker answers before the client gives up; a page's timeout is clamped to
// the time left, and once it is spent no further page is requested.
export { RELAY_WALK_DEADLINE_MS };

// Floor on the time a page is given. Below it the page is not requested at all:
// the relay runs a query to completion even after the worker hangs up, so a
// near-zero clamp only adds database load for an answer nobody waits for.
export const RELAY_WALK_MIN_PAGE_MS = 3000;

// One page of a relay filter, cursored by `until`. The filter's `limit` is the
// `pageSize` the caller hands the pager, so the two cannot drift. Throws on an
// unconfirmed read (#186): a timed-out page must never be folded in as "nothing
// older", which would hand the queue a short list.
export function relayPageFetcher<T>(relayUrl: string, base: Record<string, unknown>, pageSize: number) {
  let deadline: number | undefined;
  return async (until: number | undefined): Promise<T[]> => {
    const now = Date.now();
    // The clock starts at the first page, so one fetcher is one walk.
    deadline ??= now + RELAY_WALK_DEADLINE_MS;
    const remaining = deadline - now;
    if (remaining < RELAY_WALK_MIN_PAGE_MS) {
      throw new Error(`Relay query timed out before EOSE (walk deadline of ${RELAY_WALK_DEADLINE_MS} ms nearly spent)`);
    }
    const filter: Record<string, unknown> = { ...base, limit: pageSize };
    if (until !== undefined) filter.until = until;
    const result = await queryRelay(filter, relayUrl, { timeoutMs: Math.min(RELAY_WALK_PAGE_TIMEOUT_MS, remaining) });
    if (!result.success) throw new Error(result.error || 'Relay query failed');
    return (result.events || []) as unknown as T[];
  };
}

/**
 * Cap on best-effort relay enrichment.
 *
 * Originally sized so a slow relay could not push the Zendesk webhook handler
 * toward Zendesk's delivery timeout; report-note enrichment posts without the
 * profile when it fires. Identity capture reuses it despite having no delivery
 * deadline of its own — there, a fired timeout means the lookup did not
 * complete, so no capture is recorded and the case stays eligible for backfill.
 */
export const ENRICHMENT_TIMEOUT_MS = 3000;

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export interface AccountIdentityLookup {
  /**
   * Whether the relay actually answered. False means we never got to look --
   * timeout, socket error, or no relay configured.
   *
   * Callers must not record a capture attempt when this is false. The backfill
   * reads a null `identity_captured_at` as "never looked", so stamping it after
   * a failed lookup excludes the case from recovery permanently -- and the
   * account's profile is about to be hidden by enforcement, which is the one
   * thing that makes the loss unrecoverable.
   */
  completed: boolean;
  /** The profile, or null when the relay answered and the account had none. */
  profile: ReportedProfile | null;
}

/**
 * Best-effort kind-0 lookup for an account, used to capture a human-readable
 * identifier while one is still visible.
 *
 * Ordering matters at every call site: a suspended account's content is hidden
 * from relay queries, so this has to run before any enforcement leg fires. Once
 * an account is suspended the profile is gone and a later lookup returns nothing.
 *
 * Never throws. Enrichment must not be able to fail a case creation.
 */
export async function fetchAccountIdentity(
  pubkey: string,
  relayUrl: string | undefined,
): Promise<AccountIdentityLookup> {
  if (!relayUrl) return { completed: false, profile: null };
  try {
    const res = await withTimeout(
      queryRelay({ authors: [pubkey], kinds: [0], limit: 1 }, relayUrl),
      ENRICHMENT_TIMEOUT_MS,
    );
    // Presence first, absence second. A profile we actually received is a
    // confirmed answer however the read ended: an event in hand cannot be made
    // less true by the socket closing a moment later. Only *absence* needs the
    // read to have finished cleanly before it can be believed.
    //
    // The order matters because of #186 (merged 2026-08-07, one commit ahead of
    // this branch's merge base), which rewrites queryRelay so an early close or
    // a NIP-01 CLOSED is `success: false` -- while still returning the events
    // that did arrive. Testing `success` first would then throw away a kind-0
    // that a relay streamed before closing without EOSE, leave
    // identity_captured_at null, and let enforcement hide the profile before any
    // backfill could run: precisely the permanent loss this capture exists to
    // prevent. Under the current vendored queryRelay the two orders are
    // equivalent -- its `success: false` path carries no events -- so this is
    // cover for the rebase, not a behaviour change here.
    if (res?.events?.length) {
      return {
        completed: true,
        // Raw: this is persisted, and every surface that renders it sanitizes
        // on the way out for its own medium -- buildAgeReviewIdentityBlock and
        // buildClaimedParentName for the agent-facing note, and
        // buildAccountIdentityHtml for the parent outreach mail, which also has
        // to defend against linkification. Sanitizing here instead would store
        // a mangled handle. Any new render surface owns its own escaping.
        profile: parseKind0Profile(
          res.events[0] as { content?: string; tags?: string[][] },
          { raw: true },
        ),
      };
    }
    // A timeout resolves to null and an unreachable relay resolves to
    // { success: false }; neither is evidence the account has no profile.
    if (!res?.success) return { completed: false, profile: null };
    // An empty result only means "this account has no profile" when the relay
    // sent EOSE. queryRelay reports complete: false when it timed out or the
    // socket closed first, and that absence is unconfirmed.
    //
    // Falls back to `success` because #186 folds `complete` into `success` and
    // drops the field: under that contract `success` alone means EOSE-confirmed.
    // Reading `res.complete === true` after this branch rebases would be
    // `undefined === true` -- permanently false, so nothing would ever stamp and
    // every case would sit eligible for backfill forever, with `tsc` green
    // because the field is optional.
    return { completed: res.complete ?? res.success, profile: null };
  } catch (err) {
    console.warn('[relay-profile] identity fetch failed (continuing without it):', err);
    return { completed: false, profile: null };
  }
}
