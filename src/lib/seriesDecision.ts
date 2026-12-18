// ABOUTME: Records a moderator's action on a list's address as well as on the version it was
// ABOUTME: taken in, and reads the handling that results. The queue groups a list by address.

import type { ModeratorApi } from '@/hooks/useAdminApi';
import type { BulkJob, ModerationDecision } from '@/lib/adminApi';
import { AUTO_HIDE_ACTION, AUTO_HIDE_ACTIONS } from '@/lib/constants';
import { REOPENED_ACTION, VERSION_DECISIONS_COUNT_BEFORE, isHumanHandling } from '../../shared/handling';
import { toUtcIso } from '../../shared/age-review';
import { withAuditNote } from '@/lib/auditToast';

// Every auto-hide action except the three that leave the report waiting for a
// moderator: a skipped, failed or pending hide records history without handling
// anything, and must not stand in for the moderator's action when it lands later.
const PANE_HANDLING_AUTO_HIDE_ACTIONS: readonly string[] = AUTO_HIDE_ACTIONS.filter(
  action => action !== AUTO_HIDE_ACTION.skipped
    && action !== AUTO_HIDE_ACTION.failed
    && action !== AUTO_HIDE_ACTION.pending,
);

/**
 * The newest decision that handled the report, from rows newest first. Only
 * what came after the newest `reopened` row counts (#324), and the worker's own
 * decisions do not. The pane counts auto-hide actions the queue does not.
 */
export function latestHandlingSinceReopen<T extends { action: string; moderator_pubkey?: string | null }>(
  rowsNewestFirst: readonly T[] | undefined,
): T | undefined {
  if (!rowsNewestFirst) return undefined;
  const reopenIndex = rowsNewestFirst.findIndex(d => d.action === REOPENED_ACTION);
  const sinceReopen = reopenIndex === -1 ? rowsNewestFirst : rowsNewestFirst.slice(0, reopenIndex);
  return sinceReopen.find(d => isHumanHandling(d) || PANE_HANDLING_AUTO_HIDE_ACTIONS.includes(d.action));
}

/**
 * What handled a list's report item, from the list address's decisions and the
 * version's own from before the address grouping began, as the queue reads
 * them (versionedHandling in shared/handling.ts): a version's own action since
 * then acts on that version only. A reopen on the address ends the handling
 * written before it, version rows included. A reopen on the version, at any
 * date, ends only the version's own older handling: the address's decisions
 * stand. Merged newest first by time, then by id (one table, one sequence).
 */
export function latestHandlingAcross(
  versionRows: readonly ModerationDecision[],
  addressRows: readonly ModerationDecision[],
): ModerationDecision | undefined {
  const at = (row: ModerationDecision) => {
    const iso = toUtcIso(row.created_at);
    const ms = iso ? Date.parse(iso) : NaN;
    return Number.isNaN(ms) ? 0 : ms;
  };
  const newestFirst = (list: readonly ModerationDecision[]) => [...list].sort((a, b) => at(b) - at(a) || b.id - a.id);
  // An unreadable date reads as 0, the oldest, as the worker reads an undated row.
  const before = VERSION_DECISIONS_COUNT_BEFORE * 1000;
  const fromAddress = latestHandlingSinceReopen(newestFirst(addressRows));
  const fromVersion = latestHandlingSinceReopen(newestFirst([
    ...versionRows.filter((row) => row.action === REOPENED_ACTION || at(row) < before),
    ...addressRows.filter((row) => row.action === REOPENED_ACTION),
  ]));
  if (!fromAddress || !fromVersion) return fromAddress ?? fromVersion;
  return newestFirst([fromAddress, fromVersion])[0];
}

/** The one toast a failed address write shows. */
export const SERIES_NOT_MARKED_HANDLED = "Action applied; the list's report item was not marked handled";

/**
 * A toast saying the list's report item was not marked handled, carrying what
 * the action itself showed. The app shows one toast at a time, so this stands in
 * for the action's toast rather than replacing it: the action's title and
 * description follow in the description, and its severity is kept.
 */
export function listNotMarkedToast<T extends { title: string; description?: string }>(shown: T): T {
  return {
    ...shown,
    title: SERIES_NOT_MARKED_HANDLED,
    description: [shown.title, shown.description].filter(Boolean).join('. '),
  };
}

/**
 * The toast for a list's report item that was not marked handled, when the
 * action showed no toast of its own to carry it. Where the audit write also
 * failed, the one toast says both.
 */
export function listNotMarkedAloneToast(auditFailed: boolean): { title: string; description?: string } {
  return { title: SERIES_NOT_MARKED_HANDLED, ...(auditFailed && withAuditNote({})) };
}

/** Per account, its latest list bulk job and whether that job's writes have settled. */
export type BulkWrites = Record<string, { jobId: string; settled: boolean }>;

/**
 * Marks an account's list bulk writes settled, only while they are still the
 * settling job's: an older job settling leaves a newer one's hold in place.
 */
export function settleBulkWrites(writes: BulkWrites, pubkey: string, jobId: string): BulkWrites {
  return writes[pubkey]?.jobId === jobId ? { ...writes, [pubkey]: { jobId, settled: true } } : writes;
}

/**
 * Whether a bulk job got anywhere, whatever its status: a write landed, or a
 * file was already in the requested state (mediaSkipped, which is the job
 * reaching its end, not a failure: Matt). A job whose every write failed has
 * nothing to mark the list's item handled for. The counters mean different
 * things per action (worker/src/bulk-moderate.ts): eventsProcessed counts
 * successful bans for a delete, but only the videos enumerated for a
 * media-only action, so there mediaProcessed (files changed) is the measure.
 */
export function bulkJobLanded(job: Pick<BulkJob, 'action' | 'eventsProcessed' | 'mediaProcessed' | 'mediaSkipped'>): boolean {
  if ((job.mediaSkipped ?? 0) > 0) return true;
  switch (job.action) {
    case 'delete-kind':
      return job.eventsProcessed > 0;
    case 'delete-all':
      return job.eventsProcessed > 0 || job.mediaProcessed > 0;
    default:
      return job.mediaProcessed > 0;
  }
}

/**
 * Writes the action a moderator just took on the address of the list the report
 * is about. It never rejects: the action it follows already succeeded, so a
 * failure is handed to `onFailed` for a toast instead.
 */
export async function recordOnSeries(
  act: ModeratorApi,
  seriesAddress: string,
  decision: { action: string; reason?: string; reportId?: string },
  done: { onRecorded: () => void; onFailed: (e: unknown) => void },
): Promise<void> {
  try {
    await act.logDecision({ targetType: 'address', targetId: seriesAddress, ...decision });
  } catch (e) {
    done.onFailed(e);
    return;
  }
  done.onRecorded();
}
