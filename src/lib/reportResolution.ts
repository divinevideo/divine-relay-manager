// ABOUTME: Whether the queue counts a report as handled: the dated rule (#324), which
// ABOUTME: compares a report's arrival with when a person last handled its target.

import { AUTO_HIDE_ACTION, type AutoHideStateRowLike } from '../../shared/autohide';
import { reportTargetKey, type ReportTarget } from '../../shared/report-target';
import {
  handlingByTarget,
  handlingKeyOf,
  isHumanHandling,
  REOPENED_ACTION,
  reportStatus,
  reportTime,
  type HandlingEntry,
  type HandlingLabel,
  type HandlingRow,
  type ReportStatus,
} from '../../shared/handling';
import { AGE_REVIEW_DECISION_ACTIONS } from '../../shared/age-review';
import { ageReviewCategory } from '../../shared/report-classification';
import { UNDERAGE_REPORT_CATEGORY } from './constants';

export interface ResolvableReport {
  target: ReportTarget;
  // The reported author (the report's `p` tag), when present. Optional because an
  // `e`-tagged report need not carry one: NIP-56's own blob-report example is
  // `x` + `e` + `server` with no `p` at all, and the caller also leaves this
  // undefined when a group's reports disagree about the author.
  authorPubkey?: string;
}

// The relay-banned author whose ban the queue's author rule applies to a
// post's report, lowercased; undefined when the rule does not apply (an
// account report, no agreed author, or an author the relay does not ban).
// The dated rule reads it, and so does the report pane's Reopen (Reports.tsx),
// so the pane offers Reopen by the queue's own answer (#432).
//
// `banpubkey` purges the account's events without registering each in
// `listbannedevents`, so a post's own key never appears among the banned
// events and its report would linger even though the account is gone. This
// cross-resolution bridges that gap. Bulk "Delete All Content" does not need
// it: it `banevent`s each event.
//
// Keying on `bannedPubkeys` (not the decision log) is deliberate: suspension
// lives on a separate list, so a reversible holding action never
// cross-resolves.
//
// Only the report's side is lowercased. authorPubkey comes from a
// reporter-authored `p` tag; consolidateReports lowercases it, and this is a
// backstop for any other caller. The relay's side is kept
// as written on purpose (Reports.tsx `bannedPubkeySet`): funnelcake stores what
// `banpubkey` was handed but matches bans exactly, so an uppercase entry never
// banned the lowercase account, and the reports on its posts still need a
// person. Lowercasing the set would let such a ban clear them.
export function bannedAuthor(
  report: ResolvableReport,
  bannedPubkeys: ReadonlySet<string>,
): string | undefined {
  if (report.target.type === 'pubkey' || !report.authorPubkey) return undefined;
  const author = report.authorPubkey.toLowerCase();
  return bannedPubkeys.has(author) ? author : undefined;
}

// What the dated rule reads. `handling` is handlingByTarget over the worker's
// handling_rows and the dated label targets, keyed as stored. `arrivals` are
// the feed's first-seen times by report id. The ban lists are the relay's, as
// written: the relay matches a ban exactly (see bannedAuthor).
export interface HandlingContext {
  handling: ReadonlyMap<string, HandlingEntry>;
  arrivals: ReadonlyMap<string, number>;
  bannedPubkeys: ReadonlySet<string>;
  bannedEvents: ReadonlySet<string>;
  // Targets the decision log has a dated human row or a reopen for, keyed as
  // `handling` is. A relay ban on one of these is not undated: the log dates
  // it, so it counts only through `handling`.
  logged: ReadonlySet<string>;
  // confirmedAutoHideTargets: when a person last confirmed each target's
  // auto-hide, after any reopen. While the relay still bans the target, that
  // confirm dates the ban (see withConfirmedBan). Absent: no confirms known.
  confirmedAutoHide?: ReadonlyMap<string, number | null>;
  // ageReviewDecisionTimes: when a person last decided each account's age-review
  // case, after any reopen. It answers the account's under-16 reports only.
  // Absent: no age-review decisions known.
  ageReviewDecided?: ReadonlyMap<string, number>;
}

export interface DatedReport extends ResolvableReport {
  id: string;
  created_at: number;
  // Where this report's own handling is stored, when that is not its target's
  // key: a list report on one version reads the address's decisions and its own
  // version's (handlingKeyOf). Absent: the target's key.
  handlingKey?: string;
  // The report's tags, for its category: an under-16 report is also answered by
  // an age-review decision on the account it is about (ageReviewDecided).
  tags?: unknown;
}

function isUnderageReport(report: DatedReport): boolean {
  return report.tags !== undefined && ageReviewCategory({ tags: report.tags }) === UNDERAGE_REPORT_CATEGORY;
}

// An under-16 report is about the account, though it usually names a post: a
// person's age-review decision on that account (an account report's target, or
// a post report's author) after the report answers it. Only under-16 reports:
// any other report on the account or its posts keeps its own handling
// (isHumanHandling leaves these decisions out of every target's entry).
function answeredByAgeReview(report: DatedReport, ctx: HandlingContext, time: number): boolean {
  const account = report.target.type === 'pubkey' ? report.target.value
    : report.target.type === 'event' ? report.authorPubkey : undefined;
  if (!account || !isUnderageReport(report)) return false;
  const decidedAt = ctx.ageReviewDecided?.get(account.toLowerCase());
  return decidedAt !== undefined && decidedAt > time;
}

// Whether an age-review decision on a post's author keeps this report handled
// whatever the post's own handling says: a Reopen of the post cannot bring it
// back, so the pane does not offer one, as for an author ban (#432). Read apart
// from the report's status, which its own handling may already settle.
export function keptByAgeReview(report: DatedReport, ctx: HandlingContext): boolean {
  return report.target.type === 'event' && answeredByAgeReview(report, ctx, reportTime(report, ctx.arrivals));
}

type AutoHideTimingRow = { target_type: string; target_id: string; action: string; at: number | null };

// Each target with a row of one of `actions`, keyed as stored, with the
// unix-seconds time of the latest such row. null: no such row has a date,
// because it predates timestamps (an undated row predates every dated one, as
// in handlingByTarget).
//
// A reopen cancels the rows before it, as it cancels any handling. Pass the
// decision log's handling rows to apply that; without them nothing is
// cancelled.
export function latestAutoHideAtByTarget(
  states: readonly AutoHideStateRowLike[],
  actions: readonly string[],
  handlingRows: readonly AutoHideTimingRow[] = [],
): Map<string, number | null> {
  const reopened = new Map<string, number | null>();
  for (const row of handlingRows) {
    if (row.action !== REOPENED_ACTION) continue;
    const key = `${row.target_type}:${row.target_id}`;
    const prev = reopened.get(key);
    // An undated reopen still cancels every undated row; any dated one wins.
    reopened.set(key, row.at === null ? (prev ?? null) : Math.max(prev ?? -Infinity, row.at));
  }

  const latest = new Map<string, number | null>();
  for (const row of states) {
    if (!actions.includes(row.action)) continue;
    // A malformed date is skipped, as parseHandlingRows skips a human row's:
    // read as undated it would answer every report. Dropping it shows more
    // reports, never fewer.
    if (row.at !== null && !(typeof row.at === 'number' && Number.isFinite(row.at))) continue;
    const key = `${row.target_type}:${row.target_id}`;
    const at = typeof row.at === 'number' ? row.at : null;
    if (reopened.has(key)) {
      // Only a dated row after the latest dated reopen survives it.
      const reopenedAt = reopened.get(key) ?? -Infinity;
      if (at === null || at <= reopenedAt) continue;
    }
    const prev = latest.get(key);
    latest.set(key, at === null ? (prev ?? null) : Math.max(prev ?? -Infinity, at));
  }
  return latest;
}

// When a person last confirmed each target's auto-hide (#324). Auto-hide bans a
// post on the relay, and Confirm hide records only an auto_hide_confirmed row
// and leaves the ban in place. Auto-hide rows are not handling (spec: "Auto-hide
// rows stay out"), so without this the ban would read as undated and hide every
// later report on the post for good.
export function confirmedAutoHideTargets(
  states: readonly AutoHideStateRowLike[],
  handlingRows: readonly AutoHideTimingRow[] = [],
): Map<string, number | null> {
  return latestAutoHideAtByTarget(states, [AUTO_HIDE_ACTION.confirmed], handlingRows);
}

// A relay-banned target's handling with its confirmed auto-hide folded in: the
// confirm dates the ban, so it answers the reports before it and not the ones
// after. Only while the relay bans the target: a restored post is unbanned, and
// a confirm alone is not handling. An undated confirm adds nothing; an undated
// ban on a target the log does not date already keeps its reports handled.
function withConfirmedBan(
  entry: HandlingEntry | undefined,
  banned: boolean,
  key: string,
  ctx: HandlingContext,
): HandlingEntry | undefined {
  const confirmedAt = banned ? ctx.confirmedAutoHide?.get(key) : undefined;
  if (typeof confirmedAt !== 'number') return entry;
  const confirm = { action: AUTO_HIDE_ACTION.confirmed, at: confirmedAt };
  if (!entry) return { handledAt: confirmedAt, history: [confirm] };
  if (entry.handledAt === null) return entry;
  // Newest first, undated last, as handlingByTarget orders history. On a tie
  // the confirm goes first.
  const at = (e: { at: number | null }) => (e.at === null ? -Infinity : e.at);
  const index = entry.history.findIndex(e => at(e) <= confirmedAt);
  const history = index === -1
    ? [...entry.history, confirm]
    : [...entry.history.slice(0, index), confirm, ...entry.history.slice(index)];
  return { handledAt: Math.max(entry.handledAt, confirmedAt), history };
}

// A relay ban that the decision log has no dated row for, and no reopen
// (spec decision 4: "a ban the decision log has no row for ... until a dated
// human decision exists"). It keeps the target's reports handled, as it always
// did. Once the log dates the target, the ban counts only through the target's
// handling entry, so a Reopen, which takes the entry away, takes the ban's
// hiding away with it: Reopen never makes a report less visible.
function isUndatedBan(banned: boolean, key: string, ctx: HandlingContext): boolean {
  return banned && !ctx.logged.has(key);
}

// A report's standing, and for 'handled_before' the handling it came after,
// whose history the report pane lists. Read in the same pass as the status,
// so the pane and the queue row cannot disagree about it.
//
// For 'handled_before' it also says whose history `entry` is (`via`: the
// target's own, or the banned author's), and, when the account is relay-banned
// now, since when (`ban`, spec decisions 3 and 5): the queue labels and sorts
// those items lowest, and the pane names the ban.
export interface HandlingVerdict {
  status: ReportStatus;
  entry?: HandlingEntry;
  via?: 'own' | 'author';
  ban?: HandledBeforeBan;
}

// A relay ban on the account a handled-before report names: the account
// itself, or a post's author. `since` is the latest dated ban decision in
// that account's handling history; null when the log dates none.
export interface HandledBeforeBan {
  kind: 'account' | 'author';
  since: number | null;
}

// The decision rows that record an account ban. UserActions, UserManagement
// and DebugPanel log `ban_user`; `ban` is an older spelling. EventDetail and
// Labels ban without a decision row (EventDetail logs only its `unban_user`),
// and so do the relay call (`banpubkey`) and the moderate route's `ban_pubkey`.
const BAN_DECISION_ACTIONS: readonly string[] = ['ban_user', 'ban'];
const UNBAN_DECISION_ACTION = 'unban_user';

export function isBanDecision(action: string): boolean {
  return BAN_DECISION_ACTIONS.includes(action);
}

// History is newest first and undated last (shared/handling.ts), so the first
// ban is the latest dated one, or undated only when no ban is dated. An unban
// newer than it means the ban the relay lists now came later, by a path that
// writes no row (see BAN_DECISION_ACTIONS), so its date is unknown.
function latestBanAt(entry: HandlingEntry): number | null {
  const latest = entry.history.find(h => isBanDecision(h.action) || h.action === UNBAN_DECISION_ACTION);
  return latest && latest.action !== UNBAN_DECISION_ACTION ? latest.at : null;
}

// Spec decisions 3 and 5: a handled-before item on a banned account, or on a
// banned author's post, sorts below the other handled-before items.
export function sortsLowest(v: HandlingVerdict | undefined): boolean {
  return v?.status === 'handled_before' && v.ban !== undefined;
}

// What the report pane shows for a handled-before report: the history it
// came after, whose it is, and the ban it carries. Undefined otherwise.
export interface HandledBeforeView {
  history: HandlingEntry['history'];
  via: 'own' | 'author';
  ban?: HandledBeforeBan;
}

export function handledBeforeView(v: HandlingVerdict | undefined): HandledBeforeView | undefined {
  if (v?.status !== 'handled_before' || !v.entry) return undefined;
  return { history: v.entry.history, via: v.via ?? 'own', ...(v.ban ? { ban: v.ban } : {}) };
}

// The queue row's and the pane card's label for a handled-before ban. Dates
// as the pane's history card dates its entries.
export function handledBeforeBanText(ban: HandledBeforeBan): string {
  const who = ban.kind === 'account' ? 'Banned' : 'Author banned';
  return ban.since === null
    ? `${who}, date unknown`
    : `${who} since ${new Date(ban.since * 1000).toLocaleDateString()}`;
}

// One report against its target, by the dated rule (#324): handled only when a
// person handled the target after the report arrived.
//
// A post whose author is relay-banned is also compared with the author's
// handling (spec decision 3): the author's dated ban if the decision log has
// one, else an undated ban, which keeps it handled (decision 4). Either
// handling coming after the report answers it, the post's own or the
// author's: banning the account purges its posts, so a report filed before the
// ban was answered by it, whatever the post's own history says. An author ban
// the log dates but a reopen has since cancelled answers nothing.
//
// The entry a 'handled_before' verdict carries is the target's own when the
// report came after it, else the banned author's: the pane shows the history
// of the item the moderator opened whenever it has one that counts.
export function reportHandling(report: DatedReport, ctx: HandlingContext): HandlingVerdict {
  const time = reportTime(report, ctx.arrivals);
  const key = report.handlingKey ?? reportTargetKey(report.target);
  // A relay bans an event or a pubkey, never a list address.
  const banned = report.target.type === 'pubkey'
    ? ctx.bannedPubkeys.has(report.target.value)
    : report.target.type === 'event' && ctx.bannedEvents.has(report.target.value);
  const entry = withConfirmedBan(ctx.handling.get(key), banned, key, ctx);
  const own: ReportStatus = entry
    ? reportStatus(time, entry)
    : isUndatedBan(banned, key, ctx) ? 'handled' : 'new';
  if (own === 'handled') return { status: own };
  // An age-review decision on the account answers its under-16 reports, as an
  // author's ban does below (keptByAgeReview says when that holds on a post).
  if (answeredByAgeReview(report, ctx, time)) return { status: 'handled' };
  // 'handled_before' on its own comes only from an entry.
  const ownVerdict = (): HandlingVerdict => {
    if (own !== 'handled_before' || !entry) return { status: own };
    const accountBanned = report.target.type === 'pubkey' && banned;
    return accountBanned
      ? { status: own, entry, via: 'own', ban: { kind: 'account', since: latestBanAt(entry) } }
      : { status: own, entry, via: 'own' };
  };

  const author = bannedAuthor(report, ctx.bannedPubkeys);
  if (!author) return ownVerdict();
  const authorKey = `pubkey:${author}`;
  const authorEntry = ctx.handling.get(authorKey);
  if (authorEntry) {
    const status = reportStatus(time, authorEntry);
    if (status !== 'handled_before') return { status };
    // The report came after the author's ban too: label it (decision 3).
    const ban: HandledBeforeBan = { kind: 'author', since: latestBanAt(authorEntry) };
    return own === 'handled_before'
      ? { status, entry, via: 'own', ban }
      : { status, entry: authorEntry, via: 'author', ban };
  }
  return isUndatedBan(true, authorKey, ctx) ? { status: 'handled' } : ownVerdict();
}

export function reportHandlingStatus(report: DatedReport, ctx: HandlingContext): ReportStatus {
  return reportHandling(report, ctx).status;
}

// A target's group of reports: handled before if any report is (a report no
// one has answered yet), handled if all are, otherwise new. A handled-before
// group carries the entry of its first report no one has answered.
export function consolidatedHandling(
  c: ResolvableReport & { reports: readonly { id: string; created_at: number; tags?: unknown }[] },
  ctx: HandlingContext,
): HandlingVerdict {
  let allHandled = c.reports.length > 0;
  for (const report of c.reports) {
    const v = reportHandling(
      {
        target: c.target,
        authorPubkey: c.authorPubkey,
        id: report.id,
        created_at: report.created_at,
        handlingKey: handlingKeyOf(report) ?? undefined,
        tags: report.tags,
      },
      ctx,
    );
    if (v.status === 'handled_before') return v;
    if (v.status !== 'handled') allHandled = false;
  }
  return { status: allHandled ? 'handled' : 'new' };
}

export function consolidatedStatus(
  c: ResolvableReport & { reports: readonly { id: string; created_at: number; tags?: unknown }[] },
  ctx: HandlingContext,
): ReportStatus {
  return consolidatedHandling(c, ctx).status;
}

// The group's report that reached us last, by reportTime: its arrival, else
// its created_at. A reporter's clock can stamp an old report in the future, so
// the largest created_at (`latestReport`) is not always the newest. A group is
// handled before when any of its reports is, and the one that arrived last is
// then one of them, so opening it shows the pane what the row's tag is about.
// Ties keep `latestReport`.
export function newestReport<R extends { id: string; created_at: number }>(
  c: { reports: readonly R[]; latestReport: R },
  arrivals: ReadonlyMap<string, number>,
): R {
  let newest = c.latestReport;
  let newestTime = reportTime(newest, arrivals);
  for (const report of c.reports) {
    const time = reportTime(report, arrivals);
    if (time > newestTime) {
      newest = report;
      newestTime = time;
    }
  }
  return newest;
}

// The dated rule's reading of the decision log and the labels, apart from the
// arrivals and ban lists so the screen rebuilds it only when those two reads
// change, not on every feed or ban-list poll.
export interface DatedHandling {
  handling: Map<string, HandlingEntry>;
  logged: Set<string>;
  // ageReviewDecisionTimes.
  ageReviewDecided: Map<string, number>;
}

// When a person last decided each account's age-review case (restrict, clear or
// deny), by the account's pubkey in lower case (reportHandling looks it up so),
// unix seconds. Only a decision after
// the account's latest dated reopen counts: a reopen ends what came before it,
// as it does for every other handling. An undated row predates every dated one,
// so an undated decision never counts and an undated reopen ends none.
export function ageReviewDecisionTimes(rows: readonly HandlingRow[]): Map<string, number> {
  const decided = new Map<string, number>();
  const reopened = new Map<string, number>();
  for (const row of rows) {
    if (row.target_type !== 'pubkey' || row.at === null) continue;
    const latest = row.action === REOPENED_ACTION ? reopened
      : AGE_REVIEW_DECISION_ACTIONS.includes(row.action) ? decided : null;
    const pubkey = row.target_id.toLowerCase();
    if (latest) latest.set(pubkey, Math.max(latest.get(pubkey) ?? -Infinity, row.at));
  }
  for (const [pubkey, at] of decided) {
    if (at <= (reopened.get(pubkey) ?? -Infinity)) decided.delete(pubkey);
  }
  return decided;
}

export function datedHandling(
  handlingRows: readonly HandlingRow[],
  labelTargets: readonly HandlingLabel[],
): DatedHandling {
  // Same row classes handlingByTarget dates by: a reopen, or a person's
  // decision with a date. Keyed as stored, as handlingByTarget keys them.
  // Labels need no entry here: a labelled target is in `handling` unless a
  // reopen cancelled the label, and that reopen is logged.
  const logged = new Set<string>();
  for (const row of handlingRows) {
    if (row.target_type !== 'event' && row.target_type !== 'pubkey' && row.target_type !== 'address') continue;
    if (row.action === REOPENED_ACTION || (row.at !== null && isHumanHandling(row))) {
      logged.add(`${row.target_type}:${row.target_id}`);
    }
  }
  return { handling: handlingByTarget(handlingRows, labelTargets), logged, ageReviewDecided: ageReviewDecisionTimes(handlingRows) };
}

// What the queue's verdicts read: the dated rule's context, built from the
// decision log and labels (`dated`) and the feed's arrivals and relay ban lists.
export function queueResolution(args: {
  dated: DatedHandling;
  // versionedHandling: a list report's own reading (the address plus its
  // version), keyed by versionedHandlingKey. Merged into `handling`.
  versioned?: ReadonlyMap<string, HandlingEntry>;
  arrivals: ReadonlyMap<string, number>;
  bannedPubkeys: ReadonlySet<string>;
  bannedEvents: ReadonlySet<string>;
  // confirmedAutoHideTargets.
  confirmedAutoHide?: ReadonlyMap<string, number | null>;
}): HandlingContext {
  const handling = args.versioned && args.versioned.size > 0
    ? new Map([...args.dated.handling, ...args.versioned])
    : args.dated.handling;
  return {
    handling,
    logged: args.dated.logged,
    arrivals: args.arrivals,
    bannedPubkeys: args.bannedPubkeys,
    bannedEvents: args.bannedEvents,
    confirmedAutoHide: args.confirmedAutoHide,
    ageReviewDecided: args.dated.ageReviewDecided,
  };
}
