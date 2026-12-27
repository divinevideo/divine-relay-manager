// ABOUTME: What an action's late audit writes left unrecorded, said on one toast.
// ABOUTME: Its own row, an earlier action's row on the post, and a list item left unmarked.

import { AUDIT_NOT_RECORDED, withAuditNote } from '@/lib/auditToast';
import { listNotMarkedAloneToast, listNotMarkedToast } from '@/lib/seriesDecision';

/** What an action's writes left unrecorded, which its toast must say. */
export interface AuditGaps {
  /** The action's own decision row. */
  auditFailed: boolean;
  /** An earlier action's row on the same post, carried forward by eventAuditQueue. */
  earlierFailed: boolean;
  /** The list's report item was not marked handled (the address write failed). */
  listNotMarked: boolean;
}

export const EARLIER_NOT_RECORDED = 'Earlier action not recorded in the audit log';

export const hasGaps = (gaps: AuditGaps): boolean =>
  gaps.auditFailed || gaps.earlierFailed || gaps.listNotMarked;

/** An action's toast with an earlier action's missing row added to its description. */
export function withEarlierNote<T extends { description?: string }>(done: T): T {
  return {
    ...done,
    description: done.description
      ? `${done.description}; earlier action not recorded in the audit log`
      : EARLIER_NOT_RECORDED,
  };
}

/** The action's own toast, carrying every gap. A list item left unmarked leads. */
export function withGaps<T extends { title: string; description?: string }>(shown: T, gaps: AuditGaps): T {
  const audited = gaps.auditFailed ? withAuditNote(shown) : shown;
  const noted = gaps.earlierFailed ? withEarlierNote(audited) : audited;
  return gaps.listNotMarked ? listNotMarkedToast(noted) : noted;
}

/** A toast of its own for the gaps, when the action's toast is gone. */
export function gapsAloneToast(gaps: AuditGaps): { title: string; description?: string } {
  if (gaps.listNotMarked) {
    const alone = listNotMarkedAloneToast(gaps.auditFailed);
    return gaps.earlierFailed ? withEarlierNote(alone) : alone;
  }
  if (gaps.auditFailed) {
    return gaps.earlierFailed ? { title: AUDIT_NOT_RECORDED, description: EARLIER_NOT_RECORDED } : { title: AUDIT_NOT_RECORDED };
  }
  return { title: EARLIER_NOT_RECORDED };
}
