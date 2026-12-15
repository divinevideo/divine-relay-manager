// ABOUTME: Walks a window of a relay's events of one kind, newest first, with an inclusive `until` cursor.
// ABOUTME: Ends only on a page that adds nothing new, so a relay that caps `limit` is never mistaken for the end.

import { verifyEvent, type Event as NostrEvent } from 'nostr-tools';
import { queryRelay, RELAY_WALK_PAGE_TIMEOUT_MS } from './relay-profile';

export { RELAY_WALK_PAGE_TIMEOUT_MS };

export interface WalkOptions {
  relayUrl: string;
  filter: Record<string, unknown>;
  kind: number;
  since?: number;
  until?: number;
  // Must not exceed the relay's maximum `limit` (funnelcake MAX_LIMIT, default
  // 5000, advertised in NIP-11 limitation.max_limit). A relay that silently caps
  // below pageSize cannot be fully detected from the replies; the cap-evidence
  // rule in walkRelayEvents is best effort only.
  pageSize: number;
  maxPages: number;
  pageTimeoutMs: number;
  // Caps the event text one page holds (queryRelay's byteBudget). A page that
  // reaches it is cut short: the walk keeps what arrived, newest first, and
  // reads on from its oldest second. Unset, a page holds whatever the relay
  // sends.
  pageByteBudget?: number;
  // The caller's own check that a frame matches `filter`, for a relay that may
  // not apply it. A frame that fails is ignored: it is not new, does not move
  // the cursor and is not passed to onPage, so it cannot steer the walk past
  // rows the filter does select. Counted as offFilter. A frame newer than the
  // page's `until` is outside the filter too, and so is a frame reusing an id
  // already seen that fails the check. With a matcher the walk also rejects
  // repeated ids within a page, treats a full page with nothing new as
  // stuck (`stuck_page`), and reads each page strictly (queryRelay's `strict`):
  // a frame it cannot decode, or an EVENT for another subscription, fails the
  // page rather than being dropped before an EOSE confirms it. Without a
  // matcher the existing kind-only walk rules apply and the result has no
  // offFilter.
  matches?: (frame: unknown) => boolean;
  // Test seam. The default asks the relay and throws on an unconfirmed read,
  // except one cut short by pageByteBudget, which it returns as a CutShortPage.
  fetchPage?: (filter: Record<string, unknown>) => Promise<unknown[] | CutShortPage>;
}

/**
 * A page the relay was still sending when the read reached its byte budget.
 * NIP-01 asks relays to send newer events first, and funnelcake does, so
 * `events` is the newest part of the page and nothing that was not kept is
 * newer than `cutAt`, the created_at of the first event that did not fit.
 * This, unlike a whole page, depends on the order, so the walk fails a
 * cut-short page whose rows are not newest first.
 */
export interface CutShortPage {
  events: unknown[];
  byteBudgetReached: true;
  cutAt?: number;
}

/**
 * Why a walk stopped truncated. Only `page_cap` can be resumed from its
 * cursor; the others mean the cursor cannot move below the second it ended on.
 * `byte_budget`: the events in that one second are more than one page's byte
 * budget holds. `stuck_page` (only with a matcher): a full page brought nothing
 * new.
 */
export type WalkStopReason = 'page_cap' | 'saturated_second' | 'evidenced_cap' | 'no_cursor' | 'byte_budget' | 'stuck_page';

export interface WalkResult {
  complete: boolean;
  truncated: boolean;
  pages: number;
  rejected: number;
  /** Distinct frames that failed `matches`. Present only when `matches` was given. */
  offFilter?: number;
  /** Set only when truncated. */
  stopReason?: WalkStopReason;
}

/** The frames the walk has refused so far, as onPage sees them. */
export interface WalkRefusals {
  rejected: number;
  offFilter: number;
}

// Never retries: the relay keeps running an abandoned query for up to 30s, so a
// retry piles load onto the very relay that was too slow. A failed page fails the
// walk (#186) rather than shortening it.
// A read cut short by the byte budget is not a failure: it is the newest part
// of the page, and the walk reads on from it (see CutShortPage).
function defaultFetchPage(relayUrl: string, pageTimeoutMs: number, pageByteBudget: number | undefined, strict: boolean) {
  return async (filter: Record<string, unknown>): Promise<unknown[] | CutShortPage> => {
    const result = await queryRelay(filter, relayUrl, {
      timeoutMs: pageTimeoutMs,
      ...(pageByteBudget === undefined ? {} : { byteBudget: pageByteBudget }),
      ...(strict ? { strict: true } : {}),
    });
    if (result.byteBudgetReached) {
      return { events: result.events || [], byteBudgetReached: true, ...(result.cutAt !== undefined ? { cutAt: result.cutAt } : {}) };
    }
    if (!result.success) throw new Error(result.error || 'Relay query failed');
    return result.events || [];
  };
}

/** Throws unless a cut-short page's timestamps never rise, through to where it was cut. */
function assertNewestFirst(batch: readonly unknown[], cutAt: number | undefined): void {
  let previous = Infinity;
  for (const row of batch) {
    const createdAt = row && typeof row === 'object' ? (row as { created_at?: unknown }).created_at : undefined;
    if (typeof createdAt !== 'number') continue;
    if (createdAt > previous) throw new Error('Relay sent a cut-short page that is not newest first');
    previous = createdAt;
  }
  if (cutAt !== undefined && cutAt > previous) throw new Error('Relay sent a cut-short page that is not newest first');
}

function isCandidate(value: unknown, kind: number): value is NostrEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Partial<NostrEvent>;
  if (e.kind !== kind || typeof e.id !== 'string') return false;
  try {
    return verifyEvent(value as NostrEvent);
  } catch {
    return false;
  }
}

/**
 * Walks the window newest first. A page ends the walk only when it adds no id
 * not already seen; a short page proves nothing, because a relay may return
 * fewer rows than `limit` (NIP-01: `limit` is a maximum). `onPage` is awaited
 * before the next page and receives the page's verified events, the
 * inclusive cursor (its oldest second) to resume from, and the frames refused
 * so far (rejected, offFilter), so a caller can act on them before the walk ends.
 *
 * The walk stops `truncated`, never `complete`, when it cannot prove it reached
 * the end: it ran out of pages, or a full page lies entirely in one second (more
 * events share that second than a page returns, and `until` cannot step inside
 * a second). Best effort, not a proof: once a short page has been followed by
 * older rows (evidence the relay caps `limit` below pageSize), a zero-new page
 * lying in the cursor second that is at least as big as that evidenced cap is
 * also treated as truncated. A cap that was never evidenced is not detected.
 */
export async function walkRelayEvents<T extends { id: string; created_at: number }>(
  opts: WalkOptions,
  onPage: (events: T[], nextUntil: number, refused: WalkRefusals) => Promise<void>,
): Promise<WalkResult> {
  const fetchPage = opts.fetchPage
    ?? defaultFetchPage(opts.relayUrl, opts.pageTimeoutMs, opts.pageByteBudget, opts.matches !== undefined);
  // Ids of events that verified. A rejected copy is remembered separately (by its
  // whole content) so a tampered copy neither counts as new on every page nor
  // shadows a genuine copy of the same id arriving later.
  const seen = new Set<string>();
  const seenBad = new Set<string>();
  const seenOff = new Set<string>();
  let until = opts.until;
  let pages = 0;
  let rejected = 0;
  // Every return carries offFilter only when the caller gave a matcher.
  const done = (r: WalkResult): WalkResult => (opts.matches ? { ...r, offFilter: seenOff.size } : r);
  // Length of the previous page when it was short but added rows, and the largest
  // such length a later page proved too small (older new rows followed it).
  let prevShort: { length: number; oldest: number } | null = null;
  let evidencedCap = 0;

  while (pages < opts.maxPages) {
    const filter: Record<string, unknown> = { ...opts.filter, kinds: [opts.kind], limit: opts.pageSize };
    if (opts.since !== undefined) filter.since = opts.since;
    if (until !== undefined) filter.until = until;

    const page = await fetchPage(filter);
    pages += 1;
    const cutShort = !Array.isArray(page) && page.byteBudgetReached === true;
    const batch = Array.isArray(page) ? page : page.events;
    // Where a cut-short page was cut, when the relay's dropped event said.
    const cutAt = !Array.isArray(page) && typeof page.cutAt === 'number' ? page.cutAt : undefined;
    if (cutShort) assertNewestFirst(batch, cutAt);

    const fresh: T[] = [];
    const pageIds = opts.matches ? new Set<string>() : undefined;
    let newIds = 0;
    // The cursor comes from the new rows; the saturation test needs every row.
    let oldest = Infinity;
    let newest = -Infinity;
    let batchOldest = Infinity;
    let batchNewest = -Infinity;
    let olderThanPrev = false;
    for (const raw of batch) {
      const rawCreatedAt = raw && typeof raw === 'object' ? (raw as { created_at?: unknown }).created_at : undefined;
      if (typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt)) {
        batchOldest = Math.min(batchOldest, rawCreatedAt);
        batchNewest = Math.max(batchNewest, rawCreatedAt);
      }
      const id = raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined;
      // With a matcher, every frame is checked before the seen-id skip, so a
      // frame reusing a seen id cannot fill a page slot unchecked, and one
      // newer than `until` (the relay ignored the filter) cannot become the
      // cursor and move the walk back up past rows it has not read.
      let frameKey: string | undefined;
      if (opts.matches) {
        frameKey = JSON.stringify(raw) ?? String(raw);
        if (seenOff.has(frameKey)) continue;
        const pastUntil = until !== undefined && typeof rawCreatedAt === 'number' && rawCreatedAt > until;
        if (pastUntil || !opts.matches(raw)) {
          seenOff.add(frameKey);
          continue;
        }
      }
      const alreadySeen = typeof id === 'string' && seen.has(id);
      if (alreadySeen && !pageIds) continue;
      const badKey = frameKey ?? JSON.stringify(raw) ?? String(raw);
      if (seenBad.has(badKey)) continue;
      const verified = isCandidate(raw, opts.kind);
      if (verified && pageIds) {
        // Inclusive paging repeats the last second across pages. A repeat
        // within one page can displace a label before the cursor advances.
        if (pageIds.has(raw.id)) {
          rejected += 1;
          continue;
        }
        pageIds.add(raw.id);
        if (alreadySeen) continue;
      }
      newIds += 1;
      if (typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt)) {
        oldest = Math.min(oldest, rawCreatedAt);
        newest = Math.max(newest, rawCreatedAt);
        if (prevShort && rawCreatedAt < prevShort.oldest) olderThanPrev = true;
      }
      if (verified) {
        seen.add(raw.id);
        fresh.push(raw as unknown as T);
      } else {
        seenBad.add(badKey);
        rejected += 1;
      }
    }

    if (prevShort && olderThanPrev) evidencedCap = Math.max(evidencedCap, prevShort.length);

    if (newIds === 0) {
      // A cut-short page with nothing new holds only rows of the cursor second
      // already seen (every row is at or before `until`, every seen row at or
      // after it). Never the end. Cut on an older second, it has read the
      // cursor second whole, so the walk reads on from the cut (`until` drops,
      // so this cannot loop). Cut inside the cursor second, or with no cut
      // point, that second holds more than one page's budget and reading it
      // again returns the same rows: stop.
      if (cutShort) {
        if (cutAt !== undefined && until !== undefined && cutAt < until) {
          until = cutAt;
          continue;
        }
        return done({ complete: false, truncated: true, pages, rejected, stopReason: 'byte_budget' });
      }
      if (opts.matches && batch.length >= opts.pageSize) {
        return done({ complete: false, truncated: true, pages, rejected, stopReason: 'stuck_page' });
      }
      const lies = batch.length > 0 && until !== undefined && batch.every((e) => (e as { created_at?: unknown } | null)?.created_at === until);
      if (lies && evidencedCap > 0 && batch.length >= evidencedCap) {
        return done({ complete: false, truncated: true, pages, rejected, stopReason: 'evidenced_cap' });
      }
      return done({ complete: true, truncated: false, pages, rejected });
    }

    // No usable cursor: cannot continue without risking a loop or a gap.
    if (oldest === Infinity) return done({ complete: false, truncated: true, pages, rejected, stopReason: 'no_cursor' });

    // After a cut-short page, everything newer than where it was cut is in
    // it, so the walk reads on from that second; a second it kept whole is
    // not read again.
    // assertNewestFirst has already checked cutAt <= every kept row.
    const nextUntil = cutShort && cutAt !== undefined ? cutAt : oldest;
    await onPage(fresh, nextUntil, { rejected, offFilter: seenOff.size });

    // A full page entirely inside one second: rows beyond the page share that
    // second and the cursor cannot reach them. Judged over every row in the
    // page, seen or new: a full page of already-seen rows at second S plus a
    // few new rows at S-1 is not saturated, and calling it so would skip the
    // rest of S-1. A second holding exactly pageSize events (or exactly the
    // evidenced cap, below) also reads as truncated: conservative, never a gap.
    if (batch.length >= opts.pageSize && batchOldest === batchNewest) {
      return done({ complete: false, truncated: true, pages, rejected, stopReason: 'saturated_second' });
    }
    // The same for a page cut short by the byte budget inside one second:
    // the rest of that second did not fit, and the next page would start with
    // what this one already holds. Unless it was cut on an older second, in
    // which case this one was read whole.
    if (cutShort && batchOldest === batchNewest && (cutAt === undefined || cutAt >= batchOldest)) {
      return done({ complete: false, truncated: true, pages, rejected, stopReason: 'byte_budget' });
    }

    // A cut-short page is short because of the budget, not the relay, so it is
    // no evidence the relay caps `limit`.
    prevShort = batch.length < opts.pageSize && !cutShort ? { length: batch.length, oldest } : null;
    until = nextUntil;
  }
  return done({ complete: false, truncated: true, pages, rejected, stopReason: 'page_cap' });
}
