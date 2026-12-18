// ABOUTME: Shows an action's result that may arrive after another action's toast opened.
// ABOUTME: Keeps that toast and its Undo: a plain success gives way, a warning joins it.

import { isValidElement } from 'react';
import { getToasts, updateToast } from '@/hooks/useToast';

interface ResultToast {
  title: string;
  description?: string;
  variant?: 'default' | 'destructive';
  /** Shown only in the result's own toast, such as "Verifying...", which a later toast follows up. */
  standaloneText?: string;
  /**
   * What to add to another toast instead of the title and description, for a
   * second result (a check) whose notes the action's first result added already.
   */
  appended?: { title: string; description?: string };
}

/**
 * The app shows one toast at a time, so a result that waited (for its audit
 * row, or for a check) would close any toast that opened meanwhile, and with
 * it that action's Undo. While a toast with an action is open, a plain
 * success is dropped and a warning is added to that toast's description,
 * which keeps its title and action. Otherwise the result shows as usual.
 * `warning` is true when the action applied but something about it needs
 * the moderator's attention (not recorded, relay state uncertain, audit row
 * missing, or an earlier action's row missing). `eventId` is the result's
 * post: a warning added to another post's toast says so.
 */
export function showLateResult(
  toast: (props: Omit<ResultToast, 'standaloneText' | 'appended'>) => unknown,
  eventId: string,
  result: ResultToast,
  warning: boolean,
): void {
  const { standaloneText, appended, ...shown } = result;
  const open = getToasts().find((t) => t.open && t.action);
  if (!open) {
    toast({ ...shown, description: [shown.description, standaloneText].filter(Boolean).join(' ') || undefined });
    return;
  }
  if (!warning) return;
  // The report pane's Undo names its post (data-event-id). Only that delete
  // toast carries an action, and its description is text.
  const openPost = isValidElement<Record<string, unknown>>(open.action) ? open.action.props['data-event-id'] : undefined;
  const about = openPost === eventId ? '' : 'Another post: ';
  const added = appended ?? shown;
  updateToast(open.id, {
    description: [open.description, `${about}${added.title}.`, added.description].filter(Boolean).join(' '),
  });
}
