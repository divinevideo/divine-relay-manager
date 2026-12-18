// ABOUTME: Shows an action's result that may arrive after another action's toast opened.
// ABOUTME: Keeps that toast and its Undo: a plain success gives way, a warning joins it.

import { getToasts, updateToast } from '@/hooks/useToast';

interface ResultToast {
  title: string;
  description?: string;
  variant?: 'default' | 'destructive';
}

/**
 * The app shows one toast at a time, so a result that waited (for its audit
 * row, or for a check) would close any toast that opened meanwhile, and with
 * it that action's Undo. While a toast with an action is open, a plain
 * success is dropped and a warning is added to that toast's description,
 * which keeps its title and action. Otherwise the result shows as usual.
 * `warning` is true when the action applied but something about it needs
 * the moderator's attention (not recorded, relay state uncertain, audit row
 * missing, or an earlier action's row missing).
 */
export function showLateResult(toast: (props: ResultToast) => unknown, result: ResultToast, warning: boolean): void {
  const open = getToasts().find((t) => t.open && t.action);
  if (!open) {
    toast(result);
    return;
  }
  if (!warning) return;
  // Only the report pane's delete toast carries an action, and its
  // description is text.
  updateToast(open.id, {
    description: [open.description, `${result.title}.`, result.description].filter(Boolean).join(' '),
  });
}
