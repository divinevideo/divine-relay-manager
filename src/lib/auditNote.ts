// ABOUTME: Toast title copy for an action whose decision-log write failed
// ABOUTME: The action stands; the title says the audit log missed it

// An action that raises a second toast once its check answers notes a failed
// audit write on both, since the app shows one toast at a time. An earlier
// action's row that was not written (eventAuditQueue carries that failure to
// the next action on the post) is noted in the report pane's words.
export const withAuditNote = (title: string, auditRecorded: boolean, earlierRecorded = true) => [
  title,
  auditRecorded ? '' : 'audit log not recorded',
  earlierRecorded ? '' : 'earlier action not recorded in the audit log',
].filter(Boolean).join('; ');
