// ABOUTME: A read-only snapshot of indexed report candidates for the five-minute Today check.
// ABOUTME: No relay, label, ban or media requests. Only counts and oldest timestamps leave this module.

import { AGE_REVIEW_DECISION_ACTIONS } from '../../shared/age-review';
import { AUTO_HIDE_ACTION, AUTO_HIDE_STATE_ACTIONS, pendingReviewTargetKeys } from '../../shared/autohide';
import {
  ageReviewDecisionTimes, answeredByAgeReview, handlingByTarget, handlingKeyOf, isBanDecision, isHumanHandling,
  isUnbanDecision, reportStatus, REOPENED_ACTION,
  versionedHandling, versionPairsOf, VERSION_DECISIONS_COUNT_BEFORE, type HandlingRow,
} from '../../shared/handling';
import { parseListAddress } from '../../shared/list-report';
import { agreedReportAuthor, getGroupTarget, getVersionKey, isStringTag, reportTargetKey } from '../../shared/report-target';
import { ageReviewCategory, classifyReport, hasPriorityReason, UNDERAGE_REPORT_CATEGORY } from '../../shared/report-classification';

type Metric = { count: number; oldestAt: number | null };
type ReportMetrics = Record<'reports' | 'sensitive' | 'urgent' | 'later', Metric | null>;
type Inventory = { metrics: ReportMetrics; page: { urgent: number; sensitive: number } | null };
type Indexed = { report_id: string; event_json: string | null; arrived: number };
type Decision = HandlingRow & { id: number };
type Times = Map<string, number | null>;

const MAX_REPORTS = 10_000;
const MAX_DECISIONS = 25_000;
const MAX_BYTES = 8 * 1024 * 1024;
const UNKNOWN: Inventory = { metrics: { reports: null, sensitive: null, urgent: null, later: null }, page: null };

function include(group: Times, key: string, at: number | null) {
  if (!group.has(key) || (at !== null && at < (group.get(key) ?? Infinity))) group.set(key, at);
}

function metric(group: Times): Metric {
  let oldestAt: number | null = null;
  for (const at of group.values()) {
    if (at !== null && (oldestAt === null || at * 1000 < oldestAt)) oldestAt = at * 1000;
  }
  return { count: group.size, oldestAt };
}

function parseReport(row: Indexed) {
  if (!row.event_json || !Number.isSafeInteger(row.arrived)) throw new Error('Missing indexed report');
  const event = JSON.parse(row.event_json);
  if (event?.kind !== 1984 || typeof event.content !== 'string' || !Array.isArray(event.tags)
      || !event.tags.every(isStringTag) || typeof event.id !== 'string' || event.id.toLowerCase() !== row.report_id) throw new Error('Invalid indexed report');
  return { tags: event.tags as string[][], content: event.content as string, id: row.report_id, at: row.arrived };
}

type Parsed = ReturnType<typeof parseReport>;

function targetAuthors(events: Parsed[]) {
  const groups = new Map<string, Parsed[]>();
  const authors = new Map<string, string>();
  for (const event of events) {
    const target = getGroupTarget(event);
    if (!target) continue;
    const key = reportTargetKey(target);
    // A list address names its author outright, matching consolidateReports.
    if (target.type === 'address') {
      const author = parseListAddress(target.value)?.pubkey;
      if (author) authors.set(key, author);
      continue;
    }
    if (target.type !== 'event') continue;
    const group = groups.get(key);
    if (group) group.push(event);
    else groups.set(key, [event]);
  }
  for (const [key, group] of groups) {
    const author = agreedReportAuthor(group);
    if (author) authors.set(key, author);
  }
  return authors;
}

function summarize(events: Parsed[], decisions: Decision[], authors: Map<string, string>): Inventory {
  const ageDecisions = ageReviewDecisionTimes(decisions);
  // The snapshot has no live ban list. Only a dated human ban can answer a
  // post or list via its author. A later unban, allow_user, or reopen cancels
  // it. Other account actions (including suspensions) cannot answer reports
  // against a post or list.
  const bans = handlingByTarget(decisions.flatMap(row => {
    if (row.target_type !== 'pubkey') return [];
    if (row.action === REOPENED_ACTION || isUnbanDecision(row.action)) {
      return [{ ...row, action: REOPENED_ACTION }];
    }
    return row.at !== null && isBanDecision(row.action) && isHumanHandling(row) ? [row] : [];
  }), []);
  const handling = handlingByTarget(decisions, []);
  for (const [key, entry] of versionedHandling(decisions, [], versionPairsOf(events))) handling.set(key, entry);

  // A person's answer to a hold clears that sensitive signal only up to the
  // answer. Reuse the dated handling rule for same-second reports and reopens.
  const answers = handlingByTarget(decisions.flatMap(row => {
    if (row.action === REOPENED_ACTION) return [row];
    if (row.action === AUTO_HIDE_ACTION.confirmed || row.action === AUTO_HIDE_ACTION.restored
        || row.action === AUTO_HIDE_ACTION.reversed) {
      return [{ ...row, action: 'reviewed', moderator_pubkey: null }];
    }
    return [];
  }), []);
  const states = decisions.filter(row => (AUTO_HIDE_STATE_ACTIONS as readonly string[]).includes(row.action))
    .sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || b.id - a.id);
  const pending = pendingReviewTargetKeys(states);
  const sensitive: Times = new Map();
  const reports: Times = new Map();
  const urgent: Times = new Map();
  const later: Times = new Map();

  // A current hold still needs review if the original report has since gone.
  for (const row of states) {
    const key = row.target_type + ':' + row.target_id;
    if (pending.has(key) && !sensitive.has(key)) sensitive.set(key, row.at);
  }
  for (const event of events) {
    const target = getGroupTarget(event);
    // Keep an unkeyed report visible as its own item, as the Reports feed does.
    const key = target ? reportTargetKey(target) : 'report:' + event.id;
    const authorPubkey = authors.get(key);
    let standing = reportStatus(event.at, handling.get(handlingKeyOf(event) ?? ''));
    if (standing !== 'handled' && authorPubkey) {
      const ban = bans.get('pubkey:' + authorPubkey);
      if (ban) standing = reportStatus(event.at, ban);
    }
    const { csamSignal } = classifyReport(event);
    const ageAnswered = !!target && answeredByAgeReview({ target, authorPubkey, tags: event.tags }, ageDecisions, event.at);
    // Age decisions never answer a separate priority reason or sensitive signal.
    const priority = hasPriorityReason(event, csamSignal, ageAnswered);
    if (ageAnswered && !csamSignal && !priority) standing = 'handled';
    if (standing === 'handled' && !pending.has(key)) continue;
    include(reports, key, event.at);
    if (standing === 'handled_before') include(later, key, event.at);
    if (standing === 'handled') continue;
    const unanswered = csamSignal && reportStatus(event.at, answers.get(key)) !== 'handled';
    if (unanswered) include(sensitive, key, event.at);
    // A hold response answers that sensitive signal only. Independent
    // priority categories still require their own handling in Reports.
    if (unanswered || priority) include(urgent, key, event.at);
  }
  // A report without a target has no handling path. Keep it in the
  // visible inventory without permanently pinning a recurring incident.
  const actionable = (items: Times) => [...items.keys()].filter(key =>
    key.startsWith('address:') || /^(event|pubkey):[0-9a-f]{64}$/.test(key)).length;
  return {
    metrics: { reports: metric(reports), sensitive: metric(sensitive), urgent: metric(urgent), later: metric(later) },
    page: { sensitive: actionable(sensitive), urgent: actionable(urgent) },
  };
}

// Only read history for the targets in this snapshot. A list may also
// inherit a decision on its reported version. Derive keys from the reports
// themselves because older index rows can have obsolete target columns.
async function relevantDecisions(
  db: D1Database, events: Parsed[], through: number, holds: Decision[], authors: Map<string, string>,
) {
  const targets = new Map<string, [string, string]>();
  const ageAccounts = new Set<string>();
  for (const author of authors.values()) targets.set('pubkey:' + author, ['pubkey', author]);
  for (const event of events) {
    const target = getGroupTarget(event);
    if (target) {
      const key = reportTargetKey(target);
      targets.set(key, [target.type, target.value]);
      const account = target.type === 'pubkey' ? target.value
        : target.type === 'event' ? authors.get(key) : undefined;
      if (account && ageReviewCategory(event) === UNDERAGE_REPORT_CATEGORY) ageAccounts.add(account.toLowerCase());
    }
    const version = getVersionKey(event);
    if (version) targets.set(version, ['event', version.slice('event:'.length)]);
  }

  // Open holds without a current report still need review. The target
  // queries below supply all relevant transitions for the other holds.
  const rows = holds.filter(row => !targets.has(row.target_type + ':' + row.target_id));
  const keys = [...targets.values()];
  for (let start = 0; start < keys.length; start += 500) {
    // Only the newest occurrence of each kind of decision affects standing.
    // Preserve the list-version cutoff, the automated marker and the row-id
    // tie break. The append-only log's high-water mark pins every chunk.
    const page = await db.prepare(`WITH ranked AS (
      SELECT d.id, d.target_type, d.target_id, d.action, unixepoch(d.created_at) AS at,
        CASE WHEN d.moderator_pubkey = 'auto' THEN 'auto' END AS moderator_pubkey,
        row_number() OVER (PARTITION BY d.target_type, d.target_id, d.action,
          d.moderator_pubkey IS 'auto', COALESCE(unixepoch(d.created_at) >= ?, 0)
          ORDER BY unixepoch(d.created_at) DESC, d.id DESC) AS rank
      FROM json_each(?) k CROSS JOIN moderation_decisions d
      WHERE d.target_type = json_extract(k.value, '$[0]') AND d.target_id = json_extract(k.value, '$[1]')
        AND d.id <= ?
    ) SELECT id, target_type, target_id, action, moderator_pubkey, at FROM ranked WHERE rank=1 LIMIT ?`)
      .bind(VERSION_DECISIONS_COUNT_BEFORE, JSON.stringify(keys.slice(start, start + 500)), through,
        MAX_DECISIONS - rows.length + 1).all<Decision>();
    rows.push(...page.results);
    if (rows.length > MAX_DECISIONS) return null;
  }
  // Age review also recognizes legacy mixed-case decisions and reopens.
  // Read only those actions once, using the same high-water mark. Keep the
  // original spelling so this cannot broaden ordinary handling or bans.
  if (ageAccounts.size) {
    const actions = [...AGE_REVIEW_DECISION_ACTIONS, REOPENED_ACTION];
    const legacy = await db.prepare(`SELECT MAX(id) AS id, target_type, target_id, action, MAX(unixepoch(created_at)) AS at
      FROM moderation_decisions
      WHERE target_type = 'pubkey' AND action IN (${actions.map(() => '?').join(',')})
        AND id <= ? AND target_id <> lower(target_id)
        AND lower(target_id) IN (SELECT value FROM json_each(?))
      GROUP BY target_id, action LIMIT ?`)
      .bind(...actions, through, JSON.stringify([...ageAccounts]), MAX_DECISIONS - rows.length + 1).all<Decision>();
    rows.push(...legacy.results);
    if (rows.length > MAX_DECISIONS) return null;
  }
  return rows;
}

// The signed-in inspection path and the scheduled count must agree,
// including holds with no report left in the feed.
export function openHoldQuery(db: D1Database, limit: number, offset: number): D1PreparedStatement {
  return db.prepare(`WITH states AS (
        SELECT id, target_type, target_id, action, unixepoch(created_at) AS at,
          row_number() OVER (PARTITION BY target_type, target_id ORDER BY unixepoch(created_at) DESC, id DESC) AS rank
        FROM moderation_decisions WHERE target_type IN ('event','pubkey','address')
          AND action IN (${AUTO_HIDE_STATE_ACTIONS.map(() => '?').join(',')})
      ) SELECT id, target_type, target_id, action, at FROM states WHERE rank=1 AND action IN (?,?,?) ORDER BY at, id LIMIT ? OFFSET ?`)
        .bind(...AUTO_HIDE_STATE_ACTIONS, AUTO_HIDE_ACTION.hidden, AUTO_HIDE_ACTION.unresolved,
          AUTO_HIDE_ACTION.restoreFailed, limit, offset);
}

/**
 * Local candidates only. The watcher heartbeat confirms a recent subscription,
 * not a complete historical backfill. Resolution labels and current relay bans
 * may remove more items in Reports. Never turn a failed or partial read into zero.
 */
export async function readTodayReports(env: { DB?: D1Database }, nowMs: number): Promise<Inventory> {
  const db = env.DB;
  if (!db) return UNKNOWN;
  try {
    // Pin reports, holds and the log high-water mark in one snapshot. Bound both result sets and check
    // event bytes inside SQLite before returning any report bodies to JS.
    const [heartbeat, reports, watermark, holds, missing] = await db.batch([
      db.prepare("SELECT value FROM report_index_meta WHERE key = 'watcher_last_alive_at'"),
      db.prepare(`WITH sizes AS (
          SELECT length(CAST(event_json AS BLOB)) AS bytes FROM report_index
          WHERE erased_at IS NULL AND hidden_reason IS NULL LIMIT ?1
        )
        SELECT r.report_id, COALESCE(a.first_seen_at, r.created_at) AS arrived,
               CASE WHEN (SELECT total(bytes) FROM sizes) <= ?2 THEN r.event_json END AS event_json
          FROM report_index r LEFT JOIN report_arrivals a ON a.report_id = r.report_id
         WHERE r.erased_at IS NULL AND r.hidden_reason IS NULL LIMIT ?1`)
        .bind(MAX_REPORTS + 1, MAX_BYTES),
      db.prepare('SELECT COALESCE(MAX(id), 0) AS through_id FROM moderation_decisions'),
      openHoldQuery(db, MAX_DECISIONS + 1, 0),
      // Receipts predate the index. Catch-up skips seen ids, so a drained
      // window cannot rule out an unmatched receipt. Tombstones count as
      // indexed. Never request the original body for a hidden or erased row.
      db.prepare(`SELECT 1 FROM report_arrivals a WHERE NOT EXISTS
        (SELECT 1 FROM report_index r WHERE r.report_id = a.report_id) LIMIT 1`),
    ]);
    const alive = (heartbeat.results[0] as { value: unknown } | undefined)?.value;
    if (typeof alive !== 'number' || !Number.isSafeInteger(alive) || !Number.isFinite(nowMs)
        || nowMs - alive * 1000 > 300_000 || alive * 1000 > nowMs + 60_000
        || reports.results.length > MAX_REPORTS || holds.results.length > MAX_DECISIONS) return UNKNOWN;
    const events = (reports.results as Indexed[]).map(parseReport);
    const through = (watermark.results[0] as { through_id: number }).through_id;
    if (!Number.isSafeInteger(through)) return UNKNOWN;
    const authors = targetAuthors(events);
    const decisions = await relevantDecisions(db, events, through, holds.results as Decision[], authors);
    if (!decisions) return UNKNOWN;
    const inventory = summarize(events, decisions, authors);
    return missing.results.length ? { metrics: UNKNOWN.metrics, page: inventory.page } : inventory;
  } catch {
    return UNKNOWN;
  }
}
