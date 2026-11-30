// ABOUTME: Pure decision logic for the daily cleanup of stored report copies (report_index).
// ABOUTME: Plans stamps, absence marks and erasures per chunk; parses relay events and ban lists.

import { verifyEvent, type NostrEvent } from 'nostr-tools';
import type { HiddenReason } from './report-index';

// Reporter matching is exact on purpose: funnelcake enforces bans and suspensions
// byte-exact (see readSuspensionEntry), so an entry differing only in case does
// not hide anything and must not explain an absent report.
//
// Chunk size is 250 because the production baseline returned up to 249 events for
// a chunk of 250 ids, so the relay's result cap is at least that.

export const REPORT_CLEANUP_INTERVAL_SECONDS = 86_400;
export const REPORT_CLEANUP_MAX_ROWS_PER_RUN = 2_500;
export const REPORT_CLEANUP_IDS_PER_CHUNK = 250;
export const REPORT_CLEANUP_ERASE_AFTER_SECONDS = 30 * 86_400;

export type AbsentReason = 'reporter_banned' | 'reporter_suspended' | 'unknown';

export interface CleanupRow {
  report_id: string;
  reporter_pubkey: string;
  hidden_reason: HiddenReason | null;
  last_seen_at: number | null;
  indexed_at: number;
}

export interface PubkeyLists {
  banned: ReadonlySet<string>;
  suspended: ReadonlySet<string>;
}

export interface CleanupCounts {
  seen: number;
  cleared: number;
  newlyAbsent: number;
  banned: number;
  suspended: number;
  unknown: number;
  unmarked: number;
  erased: number;
}

export interface CleanupSummary extends CleanupCounts {
  checked: number;
  unconfirmedChunks: number;
  capped: boolean;
}

export interface ChunkPlan {
  /** Every served row. */
  seen: string[];
  /** Absent rows whose hidden_reason changes, minus erase rows. */
  mark: Array<{ reportId: string; reason: AbsentReason }>;
  erase: string[];
  counts: CleanupCounts;
}

export function planChunk(
  rows: readonly CleanupRow[],
  served: ReadonlySet<string>,
  lists: PubkeyLists | null,
  nowSec: number,
): ChunkPlan {
  const plan: ChunkPlan = {
    seen: [],
    mark: [],
    erase: [],
    counts: { seen: 0, cleared: 0, newlyAbsent: 0, banned: 0, suspended: 0, unknown: 0, unmarked: 0, erased: 0 },
  };
  const c = plan.counts;
  for (const r of rows) {
    if (served.has(r.report_id)) {
      plan.seen.push(r.report_id);
      c.seen += 1;
      if (r.hidden_reason !== null) c.cleared += 1;
      continue;
    }
    if (r.hidden_reason === null) c.newlyAbsent += 1;
    if (lists === null) {
      c.unmarked += 1;
      continue;
    }
    // HiddenReason also allows 'reporter_deactivated' and 'reporter_divine_only',
    // which nothing writes today. An absent row carrying either would be re-marked
    // 'unknown' here and become erasable, so a future writer of those values (the
    // planned relay-side report read) must revisit this rule.
    const reason: AbsentReason = lists.banned.has(r.reporter_pubkey)
      ? 'reporter_banned'
      : lists.suspended.has(r.reporter_pubkey)
        ? 'reporter_suspended'
        : 'unknown';
    if (reason === 'reporter_banned') c.banned += 1;
    else if (reason === 'reporter_suspended') c.suspended += 1;
    else c.unknown += 1;

    if (reason === 'unknown' && nowSec - (r.last_seen_at ?? r.indexed_at) > REPORT_CLEANUP_ERASE_AFTER_SECONDS) {
      plan.erase.push(r.report_id);
      c.erased += 1;
    } else if (reason !== r.hidden_reason) {
      plan.mark.push({ reportId: r.report_id, reason });
    }
  }
  return plan;
}

/** Ids of verified kind 1984 events the relay served that we actually asked for. */
export function servedIdsFrom(events: readonly unknown[], asked: ReadonlySet<string>): Set<string> {
  const served = new Set<string>();
  for (const value of events) {
    if (!value || typeof value !== 'object') continue;
    const e = value as Partial<NostrEvent>;
    if (e.kind !== 1984 || typeof e.id !== 'string' || !asked.has(e.id)) continue;
    try {
      if (verifyEvent(value as NostrEvent)) served.add(e.id);
    } catch {
      // Malformed event: not served.
    }
  }
  return served;
}

/**
 * Whole NIP-86 pubkey list, verbatim (no case folding). Null when the result is
 * not a list or any entry has no string pubkey: such an entry could be anyone's,
 * so the list is unreadable (same rule as readPubkeyBan).
 */
export function parsePubkeyList(result: unknown): Set<string> | null {
  if (!Array.isArray(result)) return null;
  const out = new Set<string>();
  for (const entry of result) {
    const listed = typeof entry === 'string' ? entry : (entry as { pubkey?: unknown } | null)?.pubkey;
    if (typeof listed !== 'string') return null;
    out.add(listed);
  }
  return out;
}

export function formatCleanupLog(s: CleanupSummary): string {
  return (
    `[report-cleanup] checked=${s.checked} seen=${s.seen} cleared=${s.cleared} newly_absent=${s.newlyAbsent} ` +
    `banned=${s.banned} suspended=${s.suspended} unknown=${s.unknown} unmarked=${s.unmarked} ` +
    `erased=${s.erased} unconfirmed_chunks=${s.unconfirmedChunks} capped=${s.capped}`
  );
}
