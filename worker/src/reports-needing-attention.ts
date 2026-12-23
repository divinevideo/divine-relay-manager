// ABOUTME: Selects the reports a moderator still needs to see, at any age.
// ABOUTME: The worker's half of resolution: decisions and labels. Bans stay client-side.

import { getGroupTarget, reportTargetKey } from '../../shared/report-target';
import { relayPageFetcher } from './relay-profile';
import { pageByUntil } from '../../shared/relay-pager';
import { pendingReviewTargetKeys } from '../../shared/autohide';
import {
  handlingByTarget, handlingKeyOf, reportStatus, reportTime, versionedHandling, versionPairsOf, REOPENED_ACTION,
  type HandlingEntry, type HandlingLabel, type HandlingRow, type ReportStatus,
} from '../../shared/handling';
import { getAutoHideStates, getHandlingRows } from './resolution-state';
import { SIGNER_UNAVAILABLE } from './resolution-labels';
import { readLabelTargets, type LabelSource } from './resolution-label-index';
import { readReportArrivals } from './report-arrivals';
import { REPORT_KIND, REPORTS_MAX_PAGES, REPORTS_PAGE_SIZE } from './reports-filter';

export interface RelayReport {
  id: string;
  created_at: number;
  tags: string[][];
}

// The complement invariant selectReportsNeedingAttention and
// getResolvedReportsPage both rest on: a report is in resolved history -- a
// person handled its target after it arrived, and the target is not still
// pending review -- or it needs attention, never both, never neither.
// Extracted so the two endpoints cannot drift apart.
//
// Pending review is keyed by what was auto-hidden (`event:<id>`), so a list's
// address group is checked only under its own key. A list report's e tag is the
// reporter's word: nothing stored says the hidden event is a version of that
// list (the auto-hide row records only the event id), so a pending hide on it
// must not hold the group, or any report could hold any handled list in the feed.
export function isResolvedForReview(
  status: ReportStatus,
  key: string,
  pendingReview: ReadonlySet<string>,
): boolean {
  return status === 'handled' && !pendingReview.has(key);
}

// A report's standing against its target's handling, by arrival time when the
// watcher saw it arrive and by created_at otherwise. `key` is
// reportTargetKey(getGroupTarget(report)), and the handling map is keyed as
// stored, exactly as the old resolved set was (PR #365). The entry is read at
// handlingKeyOf(report): for a list report that is its versioned key, which
// merges the address's decisions with its own version's (handlingFor).
function statusOf(
  report: RelayReport,
  handling: ReadonlyMap<string, HandlingEntry>,
  arrivals: ReadonlyMap<string, number>,
): ReportStatus {
  return reportStatus(reportTime(report, arrivals), handling.get(handlingKeyOf(report) ?? ''));
}

// Needing attention = not handled OR pending review. The union is load-bearing:
// a target can be both handled and pending review, and dropping it would leave
// the pending-review view with a badge and no rows.
//
// Targets here are GROUP targets: a report on a Divine list groups by the
// list's address, so two versions of one list are one target (getGroupTarget).
//
// A report is handled only when a person handled its target after the report
// arrived (shared/handling.ts). A newer one is 'handled_before': it is kept, and
// its target is listed in handledBefore so the queue can mark it and keep it
// below never-handled work (#324).
//
// Resolution here covers decisions and labels only. Targets resolved by a relay
// ban are returned and filtered client-side, which keeps each ban list's own
// failure handling in the queue (#221).
//
// A target only automation touched has no handling, so its reports are kept.
//
// counts.targets, counts.resolved and counts.handled_before are counts of
// distinct TARGETS, never of report events. counts.resolved is the targets
// whose reports were all dropped; a target with one kept report counts in
// targets instead. A report naming no usable target is kept, as the client
// keeps it, and counted in none. An automation-only target counts in targets,
// not resolved.
export function selectReportsNeedingAttention<T extends RelayReport>(
  reports: readonly T[],
  handling: ReadonlyMap<string, HandlingEntry>,
  pendingReview: ReadonlySet<string>,
  arrivals: ReadonlyMap<string, number> = new Map(),
): {
  events: T[];
  counts: { targets: number; resolved: number; handled_before: number };
  handledBefore: string[];
} {
  const events: T[] = [];
  const keptTargets = new Set<string>();
  const droppedTargets = new Set<string>();
  const handledBefore = new Set<string>();

  for (const report of reports) {
    const target = getGroupTarget(report);
    if (!target) {
      events.push(report);
      continue;
    }
    const key = reportTargetKey(target);
    const status = statusOf(report, handling, arrivals);
    if (isResolvedForReview(status, key, pendingReview)) {
      droppedTargets.add(key);
      continue;
    }
    events.push(report);
    keptTargets.add(key);
    if (status === 'handled_before') handledBefore.add(key);
  }

  let resolved = 0;
  for (const key of droppedTargets) if (!keptTargets.has(key)) resolved += 1;

  return {
    events,
    counts: { targets: keptTargets.size, resolved, handled_before: handledBefore.size },
    handledBefore: [...handledBefore],
  };
}

// The brigading watch (spec decision 6): handled-before targets counted by the
// action that last handled them -- the newest history entry that is not a
// reopen -- so a run of items coming back after "no violation" calls shows up
// in the logs. Keys sorted, so log lines compare across builds.
//
// `handledBefore` holds group keys, and the lookup is by group key. For an
// address group whose handling came only from an old decision on one version
// (a versioned entry), that lookup misses, so the count can be low. Accepted:
// this feeds a log line only, never a moderator's queue.
export function handledBeforeByLastAction(
  handledBefore: readonly string[],
  handling: ReadonlyMap<string, HandlingEntry>,
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const key of handledBefore) {
    const action = handling.get(key)?.history.find(entry => entry.action !== REOPENED_ACTION)?.action;
    if (action === undefined) continue;
    counts.set(action, (counts.get(action) ?? 0) + 1);
  }
  return Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export interface ResolutionKeys {
  // When a person last handled each target, and the history behind it: the
  // dated rule's input (#324). Keyed `${type}:${id}` as stored.
  handling: Map<string, HandlingEntry>;
  // The raw inputs behind `handling`, kept so handlingFor can merge a list
  // report's own version decisions per page of reports.
  handlingRows: HandlingRow[];
  labelTargets: HandlingLabel[];
  pendingReview: Set<string>;
  labelsTruncated: boolean;
}

// Page size and page cap for a walked relay read. Optional so a caller can
// shrink both to exercise truncation against a small fixture; the route never
// passes this, so its behaviour is unchanged.
export interface PagingOptions {
  pageSize?: number;
  maxPages?: number;
}

// Everything the worker knows about which targets are handled: decisions and
// auto-hide states from D1, resolution labels from the source the request
// chose (labelSource: the relay, or Relay Manager's own copy in D1).
// getAutoHideStates returns newest first, which pendingReviewTargetKeys needs.
//
// The handling map comes from the same handlingByTarget the screen runs over
// /api/resolution-state's handling_rows and the label targets, so the feed and
// the queue date every target alike.
export async function readResolutionKeys(
  db: D1Database,
  relayUrl: string,
  labelSigner: string | null,
  labelsPaging?: PagingOptions,
  labelSource: LabelSource = 'relay',
): Promise<ResolutionKeys> {
  const [autoHideStates, labels, handlingRows] = await Promise.all([
    getAutoHideStates(db),
    readLabelTargets(labelSource, db, relayUrl, labelSigner, labelsPaging),
    getHandlingRows(db),
  ]);
  return {
    handling: handlingByTarget(handlingRows, labels.targets),
    handlingRows,
    labelTargets: labels.targets,
    pendingReview: pendingReviewTargetKeys(autoHideStates),
    labelsTruncated: labels.truncated,
  };
}

// The handling map for the reports in hand: keys.handling plus, for each list
// report, an entry under its versioned key. That entry counts the address's
// decisions and only that report's own version's old decisions, never another
// version's. Both endpoints build it from the page they filter, so a
// report is in exactly one of the feed and resolved history.
export function handlingFor(
  keys: ResolutionKeys,
  reports: readonly RelayReport[],
): Map<string, HandlingEntry> {
  const merged = new Map(keys.handling);
  for (const [key, entry] of versionedHandling(keys.handlingRows, keys.labelTargets, versionPairsOf(reports))) {
    merged.set(key, entry);
  }
  return merged;
}

// First-seen times for the reports in hand, and only those: a lookup bounded by
// the page, never a read of the whole table. A report with no row compares by
// its created_at (reportTime).
//
// A failed read throws, failing the request like every other source (#221).
// Falling back to created_at for every report would let a backdated report the
// watcher saw arrive after the handling drop out of the feed unflagged.
function readArrivalsFor(db: D1Database, reports: readonly RelayReport[]): Promise<Map<string, number>> {
  const ids = reports.map(report => report?.id).filter((id): id is string => typeof id === 'string');
  return readReportArrivals(db, ids);
}

// The `report_arrivals` a response carries: first-seen unix seconds by report
// id, for the returned events the watcher saw arrive, and only those. The
// screen compares by these as the worker did; a report absent here compares by
// its created_at.
function arrivalsOf(events: readonly RelayReport[], arrivals: ReadonlyMap<string, number>): Record<string, number> {
  const reportArrivals: Record<string, number> = {};
  for (const event of events) {
    const seenAt = arrivals.get(event.id);
    if (seenAt !== undefined) reportArrivals[event.id] = seenAt;
  }
  return reportArrivals;
}

function failure(status: number, error: unknown) {
  return { status, body: { success: false, error: error instanceof Error ? error.message : String(error) } };
}

// GET /api/reports?needs_attention=1. Every report a moderator still needs to
// see, at any age: those on targets nobody handled, those newer than their
// target's handling (#324), and every report on a target pending review. Any
// failed source -- reports, labels, decisions, auto-hide states or arrivals --
// fails the request: resolution sets are subtractive, so a silent empty makes
// the queue wrong rather than safe (#221).
export async function getReportsNeedingAttention(
  db: D1Database | undefined,
  relayUrl: string,
  // The pubkey resolution labels must be signed by, or null when it could not
  // be resolved (no label is then trusted). See readResolutionLabelTargets.
  labelSigner: string | null,
  opts?: { reportsPaging?: PagingOptions; labelsPaging?: PagingOptions; labelSource?: LabelSource },
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!db) return failure(503, 'Database not configured');
  const reportsPageSize = opts?.reportsPaging?.pageSize ?? REPORTS_PAGE_SIZE;
  const reportsMaxPages = opts?.reportsPaging?.maxPages ?? REPORTS_MAX_PAGES;
  // No signer means no label can be verified: fail now, before any relay walk
  // or data read whose result would be thrown away. The route checks first,
  // ahead of its schema step; this is the backstop for direct callers.
  if (!labelSigner) return failure(502, SIGNER_UNAVAILABLE);
  try {
    // Arrivals need the report ids, so they follow the report walk, alongside
    // the resolution reads rather than after them.
    const [{ reports, arrivals }, keys] = await Promise.all([
      pageByUntil<RelayReport>(
        relayPageFetcher<RelayReport>(relayUrl, { kinds: [REPORT_KIND] }, reportsPageSize),
        { pageSize: reportsPageSize, maxPages: reportsMaxPages },
      ).then(async paged => ({ reports: paged, arrivals: await readArrivalsFor(db, paged.events) })),
      readResolutionKeys(db, relayUrl, labelSigner, opts?.labelsPaging, opts?.labelSource),
    ]);
    const handling = handlingFor(keys, reports.events);
    const { events, counts, handledBefore } = selectReportsNeedingAttention(
      reports.events, handling, keys.pendingReview, arrivals,
    );
    // One line per build, counts only: no target or report ids. An upper
    // bound: the worker leaves relay bans and the banned-author rule to the
    // screen, so some of these targets the screen still hides.
    console.log(
      `[needs-attention] handled before (upper bound, before relay bans): ${handledBefore.length} targets, by last handling ${
        JSON.stringify(handledBeforeByLastAction(handledBefore, handling))}`,
    );
    const reportArrivals = arrivalsOf(events, arrivals);
    return {
      status: 200,
      body: {
        success: true,
        events,
        // counts.handled_before is new beside targets and resolved (#324).
        counts,
        // Keys of the returned targets a person handled before some of their
        // reports arrived (#324). Those reports are returned; older ones are not,
        // so the screen does not count these targets as read in full.
        handled_before: handledBefore,
        // First-seen unix seconds by report id, for the returned events the
        // watcher saw arrive. Absent: compare by created_at.
        report_arrivals: reportArrivals,
        // The report walk stopped early: reports may be missing.
        truncated: reports.truncated,
        // The label walk stopped early: some handled targets may appear.
        resolution_truncated: keys.labelsTruncated,
        oldest_covered: reports.oldestCovered,
        // Which source decided the resolved set, so a switch-on is visible.
        label_source: opts?.labelSource ?? 'relay',
      },
    };
  } catch (error) {
    console.error('Get reports needing attention error:', error);
    return failure(502, error);
  }
}

// GET /api/reports?event= / ?pubkey=. Every report for one target, never
// filtered: these lookups find reports for targets the queue has dropped,
// including resolved ones. Paged, because a 200 cap here was the same silent
// truncation as everywhere else -- an account with more reports had its
// history quietly cut.
//
// `report_arrivals` (#324) is shaped and read as the feed's, so the screen
// dates a deep-linked report as it dates the feed's. Unlike the feed, a failed
// arrival read does not fail the lookup: it also feeds the report pane's
// Related Reports card, and the deep link tells "gone" from "still loading" by
// it. So with the read failed, or no database bound, it answers without
// arrivals, and those reports compare by their created_at, as they did before
// #324.
export async function getReportsForTarget(
  filter: Record<string, unknown>,
  db: D1Database | undefined,
  relayUrl: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const paged = await pageByUntil<RelayReport>(
      relayPageFetcher<RelayReport>(relayUrl, filter, REPORTS_PAGE_SIZE),
      { pageSize: REPORTS_PAGE_SIZE, maxPages: REPORTS_MAX_PAGES },
    );
    const body: Record<string, unknown> = { success: true, events: paged.events, truncated: paged.truncated };
    if (db) {
      try {
        body.report_arrivals = arrivalsOf(paged.events, await readArrivalsFor(db, paged.events));
      } catch (error) {
        console.error('Get reports for target: arrival read failed, answering without arrivals:', error);
      }
    }
    return { status: 200, body };
  } catch (error) {
    console.error('Get reports for target error:', error);
    return failure(502, error);
  }
}

export const RESOLVED_PAGE_DEFAULT = 200;
export const RESOLVED_PAGE_MAX = 500;

/**
 * The resolved page's 400: a cursor that is not whole unix seconds, or is too
 * large to be one exactly (it would reach the relay as `until: null`). The route
 * checks it before choosing the label source, so bad input answers 400 whatever
 * the state of D1; getResolvedReportsPage checks it again for direct callers.
 */
export function resolvedPageInputError(params: URLSearchParams): { status: number; body: Record<string, unknown> } | null {
  const cursorParam = params.get('cursor');
  if (cursorParam !== null && (!/^\d+$/.test(cursorParam) || !Number.isSafeInteger(Number(cursorParam)))) {
    return failure(400, 'cursor must be a unix timestamp in seconds');
  }
  return null;
}

// GET /api/reports/resolved?cursor=<unix seconds>&limit=<n>. One page of
// resolved history, fetched only when a moderator asks for it.
//
// Reads one relay page of `limit` reports ending at `cursor` (`until`,
// inclusive), and returns the ones the worker resolved: a person's decision or
// a label on the target after the report arrived, and the target not pending
// review -- the exact complement of the needs-attention filter. A report newer
// than its target's handling is not here (#324). Targets resolved only by a ban
// are not here either; they arrive in the needs-attention payload and the
// client filters them. Nor are
// targets only the worker's own decisions resolved: no person has handled
// them, and the needs-attention payload carries them instead.
//
// Cursor, not offset: offsets drift as new reports arrive. Because `until` is
// inclusive, the next page repeats the boundary second, and the client
// de-duplicates by event id. If one second fills a whole page, the cursor cannot
// advance; this steps one second back and says so in `skipped_within_second`
// rather than looping forever or pretending nothing was skipped.
export async function getResolvedReportsPage(
  params: URLSearchParams,
  db: D1Database | undefined,
  relayUrl: string,
  labelSigner: string | null,
  // Test-only: lets a fixture shrink the label walk to exercise
  // resolution_truncated without a large corpus. The route never passes this.
  labelsPaging?: PagingOptions,
  labelSource?: LabelSource,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!db) return failure(503, 'Database not configured');

  const inputError = resolvedPageInputError(params);
  if (inputError) return inputError;
  const cursorParam = params.get('cursor');
  // As in getReportsNeedingAttention: fail before any relay walk or data read.
  // The route checks first; this is the backstop for direct callers.
  if (!labelSigner) return failure(502, SIGNER_UNAVAILABLE);
  const cursor = cursorParam === null ? undefined : Number(cursorParam);
  const requested = Number.parseInt(params.get('limit') ?? '', 10);
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, RESOLVED_PAGE_MAX)
    : RESOLVED_PAGE_DEFAULT;

  try {
    const [{ page, arrivals }, keys] = await Promise.all([
      relayPageFetcher<RelayReport>(relayUrl, { kinds: [REPORT_KIND] }, limit)(cursor)
        .then(async fetched => ({ page: fetched, arrivals: await readArrivalsFor(db, fetched) })),
      readResolutionKeys(db, relayUrl, labelSigner, labelsPaging, labelSource),
    ]);

    const handling = handlingFor(keys, page);
    const events = page.filter(report => {
      const target = getGroupTarget(report);
      if (!target) return false;
      const key = reportTargetKey(target);
      return isResolvedForReview(statusOf(report, handling, arrivals), key, keys.pendingReview);
    });

    // Only a whole, non-negative second anchors a cursor: it is sent back
    // as `cursor=<n>` and the whole-seconds check above would reject
    // anything else, ending the walk on an error instead of `done`.
    let oldest = Infinity;
    for (const report of page) {
      const createdAt = report?.created_at;
      if (typeof createdAt === 'number' && Number.isInteger(createdAt) && createdAt >= 0 && createdAt < oldest) {
        oldest = createdAt;
      }
    }

    // A short page is the relay saying there is nothing older.
    const exhausted = page.length < limit;
    let nextCursor: number | null = null;
    let skippedWithinSecond = false;
    let done = exhausted;
    if (!exhausted && oldest !== Infinity) {
      if (cursor !== undefined && oldest === cursor) {
        skippedWithinSecond = true;
        if (oldest === 0) {
          // Nothing is older than second 0: there is no cursor left to step
          // to, but the overflow this second held really was skipped.
          nextCursor = null;
          done = true;
        } else {
          nextCursor = oldest - 1;
        }
      } else {
        nextCursor = oldest;
      }
    }

    return {
      status: 200,
      body: {
        success: true,
        events,
        next_cursor: nextCursor,
        // Only true when the relay ran out, or second 0 leaves nothing older
        // to step to. A full page with no usable created_at leaves no cursor
        // AND is not the end; the screen must say history could not be
        // followed further, not that it ended.
        done,
        skipped_within_second: skippedWithinSecond,
        // The label walk stopped early: a label-resolved target beyond its
        // cap is missing from this page's resolved set.
        resolution_truncated: keys.labelsTruncated,
        // New beside the fields above (#324), shaped as the feed's: the
        // screen dates these rows by the arrival this page was filtered by.
        report_arrivals: arrivalsOf(events, arrivals),
        label_source: labelSource ?? 'relay',
      },
    };
  } catch (error) {
    console.error('Get resolved reports page error:', error);
    return failure(502, error);
  }
}
