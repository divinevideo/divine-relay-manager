// ABOUTME: The wording a moderation action's toast uses when its audit write did not land.
// ABOUTME: One place, so every screen that logs a decision says the same thing.

/** The title of a toast that stands alone for a failed audit write. */
export const AUDIT_NOT_RECORDED = 'Action applied; audit log not recorded';

/** An action's own toast with the failed audit write added to its description. */
export function withAuditNote<T extends { description?: string }>(done: T): T {
  return {
    ...done,
    description: done.description ? `${done.description}; audit log not recorded` : 'Audit log not recorded',
  };
}
