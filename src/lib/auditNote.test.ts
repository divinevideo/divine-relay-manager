// ABOUTME: Pins the toast title notes for a missing audit row.
// ABOUTME: An earlier action's missing row uses the report pane's words, not "audit log not recorded".

import { describe, expect, it } from 'vitest';
import { withAuditNote } from './auditNote';

describe('withAuditNote', () => {
  it('leaves the title alone when every row was written', () => {
    expect(withAuditNote('Event deleted', true, true)).toBe('Event deleted');
  });

  it("notes this action's missing row", () => {
    expect(withAuditNote('Event deleted', false)).toBe('Event deleted; audit log not recorded');
  });

  it("notes an earlier action's missing row in the report pane's words", () => {
    expect(withAuditNote('Event deleted', true, false)).toBe('Event deleted; earlier action not recorded in the audit log');
  });

  it('notes both when both are missing', () => {
    expect(withAuditNote('Event deleted', false, false))
      .toBe('Event deleted; audit log not recorded; earlier action not recorded in the audit log');
  });
});
