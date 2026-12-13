// ABOUTME: When a report counts as handled: only if a person handled its target
// ABOUTME: after the report arrived. Shared so the worker feed and the queue agree.

import { AUTO_HIDE_ACTIONS } from './autohide';
import { isAutomatedDecision } from './automated-decision';
import { getGroupTarget, getVersionKey, reportTargetKey } from './report-target';

// Written when a moderator reopens a target. It ends the handling before it, so
// reports that arrived earlier stop reading as handled.
export const REOPENED_ACTION = 'reopened';

// Stands in for a resolution label in a target's history.
const LABEL_ACTION = 'resolution_label';

// target_type is 'event', 'pubkey' or 'address' (a list's `<kind>:<pubkey>:<d>`
// coordinate); any other type is ignored.
export interface HandlingRow {
  target_type: string;
  target_id: string;
  action: string;
  moderator_pubkey?: string | null;
  // Unix seconds; null for a row written before decisions were timestamped.
  at: number | null;
}

export interface HandlingLabel {
  type: 'event' | 'pubkey';
  value: string;
  at: number;
  // The newest label from before VERSION_DECISIONS_COUNT_BEFORE, present only
  // when `at` is not: a list item counts a version's labels only from before
  // then, so a newer label must not hide the older one that handled the item.
  listAt?: number;
}

export interface HandlingEntry {
  // Unix seconds of the latest handling that counts. null: handled only by a
  // row with no date. It can't be compared with a report's time, so every
  // report on the target reads as handled, as it did before the dated rule
  // (#324), until a dated handling replaces it or a reopen ends it.
  handledAt: number | null;
  // Newest first, undated last. Human decisions, labels and reopens only.
  history: { action: string; at: number | null }[];
}

export type ReportStatus = 'new' | 'handled' | 'handled_before';

// A decision a person made. Reversals (unban, restore) count: undoing an action
// is a person's judgment about the target, so reports before it are answered.
// Automatic entries do not (issue #332): the system acting on a target says
// nothing about whether a person has read its reports. Auto-hide actions are
// excluded here even when the fallback marker is missing from the row.
export function isHumanHandling(row: { action: string; moderator_pubkey?: string | null }): boolean {
  if (row.action === REOPENED_ACTION) return false;
  if ((AUTO_HIDE_ACTIONS as readonly string[]).includes(row.action)) return false;
  return !isAutomatedDecision(row);
}

interface Pending {
  humanDated: number[];
  hasUndatedHuman: boolean;
  reopenDated: number[];
  hasReopen: boolean;
  // Rows in the order they were written, and the label apart from them.
  rowHistory: { action: string; at: number | null }[];
  labelHistory: { action: string; at: number | null }[];
}

function newSlot(): Pending {
  return { humanDated: [], hasUndatedHuman: false, reopenDated: [], hasReopen: false, rowHistory: [], labelHistory: [] };
}

function isHandlingTarget(type: string): boolean {
  return type === 'event' || type === 'pubkey' || type === 'address';
}

function rowKey(row: HandlingRow): string {
  return `${row.target_type}:${row.target_id}`;
}

// Adds a row to a slot if it counts as handling or as a reopen.
function addRow(p: Pending, row: HandlingRow): void {
  if (row.action === REOPENED_ACTION) {
    p.hasReopen = true;
    if (row.at !== null) p.reopenDated.push(row.at);
    p.rowHistory.push({ action: row.action, at: row.at });
  } else if (isHumanHandling(row)) {
    if (row.at === null) p.hasUndatedHuman = true;
    else p.humanDated.push(row.at);
    p.rowHistory.push({ action: row.action, at: row.at });
  }
}

function addLabel(p: Pending, at: number): void {
  p.humanDated.push(at);
  p.labelHistory.push({ action: LABEL_ACTION, at });
}

function entryOf(p: Pending): HandlingEntry | null {
  // Only handling after the latest reopen counts. A reopen also supersedes
  // undated rows, which predate every dated row.
  const reopenedAt = p.reopenDated.length ? Math.max(...p.reopenDated) : -Infinity;
  const after = p.humanDated.filter(at => at > reopenedAt);
  let handledAt: number | null;
  if (after.length) handledAt = Math.max(...after);
  else if (p.hasUndatedHuman && !p.hasReopen) handledAt = null;
  else return null;

  // Rows arrive in the order they were written, and decisions are dated to
  // the second, so within one second the later row is the newer: reversed
  // first, the stable sort lists them newest first. A label goes after the
  // rows, so in the same second it lists as the older entry: dismissing a
  // report publishes its label first, then logs the decision.
  const history = [...p.rowHistory].reverse().concat(p.labelHistory).sort((a, b) => {
    if (a.at === null) return b.at === null ? 0 : 1;
    if (b.at === null) return -1;
    return b.at - a.at;
  });
  return { handledAt, history };
}

// Keys are `${type}:${value}` exactly as stored (see reportTargetKey): a record
// in another spelling must not be re-cased into matching a report. A target
// with nothing that counts is absent, so its reports are 'new'. A decision on
// a list address (type 'address') is keyed like any other target.
export function handlingByTarget(
  rows: readonly HandlingRow[],
  labels: readonly HandlingLabel[],
): Map<string, HandlingEntry> {
  const pending = new Map<string, Pending>();
  const slot = (key: string): Pending => {
    let p = pending.get(key);
    if (!p) {
      p = newSlot();
      pending.set(key, p);
    }
    return p;
  };

  for (const row of rows) {
    if (!isHandlingTarget(row.target_type)) continue;
    addRow(slot(rowKey(row)), row);
  }
  for (const label of labels) addLabel(slot(`${label.type}:${label.value}`), label.at);

  const result = new Map<string, HandlingEntry>();
  for (const [key, p] of pending) {
    const entry = entryOf(p);
    if (entry) result.set(key, entry);
  }
  return result;
}

// Reports on one list address are grouped by that address, but each report
// still names the one version (event) it was filed against. A decision made
// before the address grouping existed is keyed on the version, so a report's
// handling is the address's decisions plus its own version's from before then
// (VERSION_DECISIONS_COUNT_BEFORE), and no other version's. Counting only its
// own version reproduces the handled state the
// report had when it was its own item, and keeps the worker's resolved-history
// page, which sees only one page of reports, consistent with the feed.
//
// The merge is by row, in written order, not by merging two finished entries:
// a reopen on either key cancels what was written before it on both, so a
// Reopen on the address brings back a report an old version decision handled.
export interface VersionPair {
  groupKey: string;
  versionKey: string;
}

// Unix seconds. A decision on a list version counts toward the list's item only
// if it was written before this moment (or undated, which is older still): it
// was made when the report was its own item. From then on, inside a list item
// a version's own actions act on that version alone (option B): the relay
// shows the previous version and the list stays up, so they are event history
// and never handle the item. What handles it is written on the address.
//
// A fixed moment, not a per-row marker: an old version row and a new one are
// the same row (same action, reason, target), so time is the one thing that
// tells them apart. It must not be later than the deploy that starts the
// address grouping, or version actions taken in between would still handle
// items. Earlier is safe: a version decision written in the gap stops counting
// and its report shows as new again. Set it to the deploy day when this ships.
export const VERSION_DECISIONS_COUNT_BEFORE = 1_797_120_000; // 2026-12-13T00:00:00Z

export function countsForList(at: number | null): boolean {
  return at === null || at < VERSION_DECISIONS_COUNT_BEFORE;
}

export function versionPairOf(report: { tags?: unknown }): VersionPair | null {
  const group = getGroupTarget(report);
  const versionKey = getVersionKey(report);
  if (!group || !versionKey) return null;
  return { groupKey: reportTargetKey(group), versionKey };
}

export function versionPairsOf(reports: readonly { tags?: unknown }[]): VersionPair[] {
  const seen = new Map<string, VersionPair>();
  for (const report of reports) {
    const pair = versionPairOf(report);
    if (pair) seen.set(versionedHandlingKey(pair), pair);
  }
  return [...seen.values()];
}

// Collision-free, and never equal to a `type:value` key.
export function versionedHandlingKey(pair: VersionPair): string {
  return JSON.stringify([pair.groupKey, pair.versionKey]);
}

export function versionedHandling(
  rows: readonly HandlingRow[],
  labels: readonly HandlingLabel[],
  pairs: Iterable<VersionPair>,
): Map<string, HandlingEntry> {
  const slots = new Map<string, Pending>();
  const byKey = new Map<string, Pending[]>();
  const index = (key: string, p: Pending) => {
    const list = byKey.get(key);
    if (list) list.push(p);
    else byKey.set(key, [p]);
  };
  for (const pair of pairs) {
    const id = versionedHandlingKey(pair);
    if (slots.has(id)) continue;
    const p = newSlot();
    slots.set(id, p);
    index(pair.groupKey, p);
    index(pair.versionKey, p);
  }

  for (const row of rows) {
    if (!isHandlingTarget(row.target_type)) continue;
    // The group key is always an address (versionPairOf), so any other row
    // reached a slot through its version key.
    if (row.target_type !== 'address' && !countsForList(row.at)) continue;
    for (const p of byKey.get(rowKey(row)) ?? []) addRow(p, row);
  }
  // An address never carries a label: labels name an event or a pubkey, so
  // every label here is on a version. Its newest label from before the cutoff
  // is the one that counts.
  for (const label of labels) {
    const at = countsForList(label.at) ? label.at : label.listAt;
    if (at === undefined) continue;
    for (const p of byKey.get(`${label.type}:${label.value}`) ?? []) addLabel(p, at);
  }

  const result = new Map<string, HandlingEntry>();
  for (const [id, p] of slots) {
    const entry = entryOf(p);
    if (entry) result.set(id, entry);
  }
  return result;
}

// The key a report's handling is stored under: its versioned key when it has a
// version pair, else its group key, else null.
export function handlingKeyOf(report: { tags?: unknown }): string | null {
  const pair = versionPairOf(report);
  if (pair) return versionedHandlingKey(pair);
  const group = getGroupTarget(report);
  return group ? reportTargetKey(group) : null;
}

// When a report reached us: the relay arrival time if known, else the time its
// author stamped on it, which can be set to anything.
export function reportTime(
  report: { id: string; created_at: number },
  arrivals: ReadonlyMap<string, number>,
): number {
  return arrivals.get(report.id) ?? report.created_at;
}

// Handled only if handling came strictly after the report. The same second is
// 'handled_before': a person can't have been answering a report that landed in
// the second they acted, so it is shown rather than presumed covered.
export function reportStatus(time: number, entry: HandlingEntry | undefined): ReportStatus {
  if (!entry) return 'new';
  if (entry.handledAt === null) return 'handled';
  return entry.handledAt > time ? 'handled' : 'handled_before';
}
