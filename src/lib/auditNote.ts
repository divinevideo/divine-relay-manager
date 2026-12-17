// ABOUTME: Toast title copy for an action whose decision-log write failed
// ABOUTME: The action stands; the title says the audit log missed it

// An action that raises a second toast once its check answers notes a failed
// audit write on both, since the app shows one toast at a time.
export const withAuditNote = (title: string, auditRecorded: boolean) =>
  auditRecorded ? title : `${title}; audit log not recorded`;
