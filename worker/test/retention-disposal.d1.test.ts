import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import { clearSubject, createSubjectWithBinding, fingerprintProvisioningRequest, pendingSubjectClears } from '../src/protected-minors';
import { digestProvisioningFingerprint, runRetentionDisposal } from '../src/retention';
import { ensureBulkNotesTable, storeBulkNotes } from '../src/bulk-notes';
import { ageReviewNotesJobId } from '../../shared/bulk-moderation';
import { echoedFragments, MALFORMED_WEBHOOK, rejectLikeWorkersRuntime } from '../src/test-helpers/secret-echo';
import { RETENTION_DAYS } from '../../shared/retention';

const PUBKEY_A = 'a'.repeat(64);
const PUBKEY_B = 'b'.repeat(64);
const OLD_30 = '2020-01-01T00:00:00Z';
const RECENT = new Date().toISOString();
const KEY = 'synthetic-retention-key-for-tests';
// Past the projection job's own window, so a job never keeps a row by itself.
const PAST_PROJECTION = `-${RETENTION_DAYS.projectionComplete + 10} days`;
let mf: Miniflare;
let DB: D1Database;

// Wraps a real D1 binding so that any prepared statement whose SQL contains
// `faultOnSubstring` throws when executed, while every other statement and
// `batch` delegate to the real database. This injects a fault at one disposal
// stage without mocking the function under test: the assertions still read real
// D1 state.
function faultyDb(real: D1Database, faultOnSubstring: string): D1Database {
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (sql.includes(faultOnSubstring)) {
            const thrower = () => { throw new Error(`injected fault: ${faultOnSubstring}`); };
            return { bind() { return this; }, run: thrower, first: thrower, all: thrower } as unknown as D1PreparedStatement;
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01', compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'] });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  await ensureSchema(DB);
});

afterAll(async () => mf.dispose());

beforeEach(async () => {
  vi.restoreAllMocks();
  await DB.prepare('DELETE FROM retention_alert_state').run();
  await DB.prepare('DELETE FROM retention_legal_holds').run();
  await DB.prepare('DELETE FROM protected_minor_projection_jobs').run();
  await DB.prepare('DELETE FROM protected_minor_provisioning_operations').run();
  await DB.prepare('DELETE FROM protected_minor_provisioning_tombstones').run();
  await DB.prepare('DELETE FROM protected_minor_account_bindings').run();
  await DB.prepare('DELETE FROM protected_minor_subjects').run();
  await DB.prepare('DELETE FROM age_review_parent_consent_submissions').run();
  await DB.prepare('DELETE FROM age_review_cases').run();
  await ensureBulkNotesTable(DB);
  await DB.prepare('DELETE FROM bulk_job_notes').run();
});

async function noteJobs(): Promise<string[]> {
  const rows = await DB.prepare('SELECT DISTINCT job_id FROM bulk_job_notes ORDER BY job_id').all<{ job_id: string }>();
  return rows.results.map((row) => row.job_id);
}

describe('protected-record retention on real D1', () => {
  it('enforces false-positive classification at the schema boundary', async () => {
    await expect(DB.prepare(`INSERT INTO protected_minor_subjects
      (subject_id, classification_state, classified_at, cleared_at, clear_reason, clear_reason_class)
      VALUES ('bad', 'cleared', ?, ?, 'false_positive', 'unclassified')`)
      .bind(OLD_30, OLD_30).run()).rejects.toThrow(/clear reason classification mismatch/);

    const { subjectId } = await createSubjectWithBinding(DB, 'case-a', PUBKEY_A, OLD_30);
    await clearSubject(DB, PUBKEY_A, undefined, 'false_positive');
    const subject = await DB.prepare(`SELECT clear_reason_class FROM protected_minor_subjects WHERE subject_id = ?`)
      .bind(subjectId).first();
    expect(subject).toEqual({ clear_reason_class: 'false_positive' });
  });

  it('redacts closed case detail at 30 days and deletes the minimized case at one year', async () => {
    await DB.prepare(`INSERT INTO age_review_cases
      (id, pubkey, reporter_pubkey, state, parent_contact_email, resolution_note, claim_link_url,
       account_name, account_nip05, account_vine_username, identity_captured_at, closed_at)
      VALUES ('case-redact', ?, ?, 'cleared', 'parent@example.test', 'private narrative', 'https://claim.test/token',
        'Synthetic Name', 'synthetic@example.test', 'synthetic-user', ?, datetime('now', '-31 days')),
       ('case-delete', ?, NULL, 'cleared', NULL, NULL, NULL, NULL, NULL, NULL, NULL, datetime('now', '-366 days'))`)
      .bind(PUBKEY_A, PUBKEY_B, RECENT, PUBKEY_B).run();
    await DB.prepare("UPDATE age_review_cases SET age_check_ticket_id = 123 WHERE id = 'case-redact'").run();
    await DB.prepare(`INSERT INTO age_review_activity (case_id, kind, actor, created_at)
      VALUES ('case-redact', 'appealed', 'service', CURRENT_TIMESTAMP),
             ('case-redact', 'undo', 'moderator', CURRENT_TIMESTAMP)`).run();

    const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });
    // An already-finally-expired row is minimized before deletion in the same
    // idempotent run, so a deletion hold introduced between stages cannot leave
    // its detailed fields behind.
    expect(result.casesRedacted).toBe(2);
    expect(result.casesDeleted).toBe(1);
    const redacted = await DB.prepare(`SELECT age_check_ticket_id, parent_contact_email, resolution_note, claim_link_url,
      account_name, account_nip05, account_vine_username, identity_captured_at, reporter_pubkey, redacted_at
      FROM age_review_cases WHERE id = 'case-redact'`).first<Record<string, unknown>>();
    expect(redacted).toMatchObject({ age_check_ticket_id: null, parent_contact_email: null, resolution_note: null, claim_link_url: null,
      account_name: null, account_nip05: null, account_vine_username: null, identity_captured_at: null,
      reporter_pubkey: null });
    expect(redacted?.redacted_at).not.toBeNull();
  });

  it('compacts terminal operations before dependency-safe subject disposal', async () => {
    const { subjectId } = await createSubjectWithBinding(DB, 'case-a', PUBKEY_A, OLD_30);
    await clearSubject(DB, PUBKEY_A, undefined, 'false_positive');
    await DB.prepare(`UPDATE protected_minor_subjects SET cleared_at = ? WHERE subject_id = ?`).bind(OLD_30, subjectId).run();
    await DB.prepare(`UPDATE protected_minor_account_bindings SET unbound_at = ? WHERE subject_id = ?`).bind(OLD_30, subjectId).run();
    await DB.prepare(`UPDATE protected_minor_projection_jobs SET state = 'complete', updated_at = ? WHERE subject_id = ?`)
      .bind(OLD_30, subjectId).run();
    const fingerprint = await fingerprintProvisioningRequest({ kind: 'replacement', username: 'synthetic-user' });
    await DB.prepare(`INSERT INTO protected_minor_provisioning_operations
      (provisioning_operation_id, subject_id, kind, request_fingerprint, state, result_pubkey, created_at, updated_at)
      VALUES ('op-a', ?, 'replacement', ?, 'complete', ?, ?, ?)`)
      .bind(subjectId, fingerprint, PUBKEY_B, OLD_30, OLD_30).run();

    const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });
    expect(result).toMatchObject({ projectionsDeleted: 1, operationsCompacted: 1, bindingsDeleted: 1, subjectsDeleted: 1 });
    expect(await DB.prepare(`SELECT subject_id FROM protected_minor_subjects WHERE subject_id = ?`).bind(subjectId).first()).toBeNull();
    const tombstone = await DB.prepare(`SELECT request_digest, result_digest, terminal_outcome
      FROM protected_minor_provisioning_tombstones WHERE provisioning_operation_id = 'op-a'`).first<{
        request_digest: string; result_digest: string; terminal_outcome: string;
      }>();
    expect(tombstone?.request_digest).toBe(await digestProvisioningFingerprint(KEY, fingerprint, subjectId));
    expect(tombstone?.result_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(tombstone?.terminal_outcome).toBe('complete');
    const retry = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });
    expect(retry).toMatchObject({ operationsCompacted: 0, bindingsDeleted: 0, subjectsDeleted: 0 });
  });

  // PR #430. A refused onboarding operation ('failed') may hold the pubkey of
  // the existing account it collided with, which is another family's. Its
  // tombstone must not keep even a digest of that: only a completed
  // operation's result is this operation's own.
  it('keeps no result digest for a terminal operation that did not complete', async () => {
    const fingerprint = await fingerprintProvisioningRequest({ kind: 'onboarding', username: 'synthetic-user' });
    await DB.prepare(`INSERT INTO protected_minor_provisioning_operations
      (provisioning_operation_id, kind, request_fingerprint, state, result_pubkey, created_at, updated_at)
      VALUES ('op-refused', 'onboarding', ?, 'failed', ?, ?, ?)`)
      .bind(fingerprint, PUBKEY_B, OLD_30, OLD_30).run();

    const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

    expect(result).toMatchObject({ operationsCompacted: 1 });
    const tombstone = await DB.prepare(`SELECT result_digest, terminal_outcome
      FROM protected_minor_provisioning_tombstones WHERE provisioning_operation_id = 'op-refused'`)
      .first<{ result_digest: string | null; terminal_outcome: string }>();
    expect(tombstone).toEqual({ result_digest: null, terminal_outcome: 'failed' });
  });

  it('retains eligible operation detail when tombstone key material is unavailable', async () => {
    await DB.prepare(`INSERT INTO protected_minor_provisioning_operations
      (provisioning_operation_id, kind, request_fingerprint, state, created_at, updated_at)
      VALUES ('op-no-key', 'onboarding', 'synthetic', 'failed', ?, ?)`)
      .bind(OLD_30, OLD_30).run();
    const result = await runRetentionDisposal({ DB });
    expect(result.operationsCompacted).toBe(0);
    expect(await DB.prepare(`SELECT 1 FROM protected_minor_provisioning_operations
      WHERE provisioning_operation_id = 'op-no-key'`).first()).not.toBeNull();
    expect(await DB.prepare(`SELECT 1 FROM protected_minor_provisioning_tombstones
      WHERE provisioning_operation_id = 'op-no-key'`).first()).toBeNull();
  });

  // Three conditions decide when a false-positive record goes: the binding's
  // unbound_at and its subject's cleared_at, both checked when deleting the
  // binding, and the subject's cleared_at, checked when deleting the subject. A row
  // that met all three at once let each cover for the others, so loosening any one
  // went unnoticed. Here each condition gets a row just inside the window, which
  // must be kept, and a row just past it, which must be deleted, with every other
  // value far past. A condition moved either way fails its own row.
  it('honors the false-positive boundary on both sides of 30 days, one condition at a time', async () => {
    // The policy under test, written out rather than read from RETENTION_DAYS so a
    // change to the constant fails here instead of moving the test along with it.
    const boundary = '-30 days';
    // Modifiers for datetime('now', ?, ?). Retention compares against datetime('now'),
    // in whole seconds, and the clock moves between this setup and the disposal run.
    // A one-second margin inside the window was crossed whenever it ticked over
    // (#308), so inside rows sit a minute in. Just-past rows stay a second out: time
    // only moves them further past.
    const inside = [boundary, '+1 minute'] as const;
    const justPast = [boundary, '-1 second'] as const;
    const farPast = [boundary, '-10 days'] as const;
    const bindings = 'protected_minor_account_bindings';
    const subjects = 'protected_minor_subjects';
    // unbound: null removes the binding, so only the subject's own cleared_at decides.
    const rows = [
      { name: 'binding kept by subject cleared_at', cleared: inside, unbound: farPast, table: bindings, kept: true },
      { name: 'binding deleted past subject cleared_at', cleared: justPast, unbound: farPast, table: bindings, kept: false },
      { name: 'binding kept by unbound_at', cleared: farPast, unbound: inside, table: bindings, kept: true },
      { name: 'binding deleted past unbound_at', cleared: farPast, unbound: justPast, table: bindings, kept: false },
      { name: 'subject kept by cleared_at', cleared: inside, unbound: null, table: subjects, kept: true },
      { name: 'subject deleted past cleared_at', cleared: justPast, unbound: null, table: subjects, kept: false },
    ] as const;
    const subjectIds: string[] = [];
    for (const [i, row] of rows.entries()) {
      const pubkey = String(i + 1).repeat(64);
      const { subjectId } = await createSubjectWithBinding(DB, `case-${i + 1}`, pubkey, OLD_30);
      await clearSubject(DB, pubkey, undefined, 'false_positive');
      await DB.prepare(`UPDATE protected_minor_subjects SET cleared_at = datetime('now', ?, ?) WHERE subject_id = ?`)
        .bind(...row.cleared, subjectId).run();
      if (row.unbound) {
        await DB.prepare(`UPDATE protected_minor_account_bindings SET unbound_at = datetime('now', ?, ?) WHERE subject_id = ?`)
          .bind(...row.unbound, subjectId).run();
      } else {
        await DB.prepare('DELETE FROM protected_minor_account_bindings WHERE subject_id = ?').bind(subjectId).run();
      }
      await DB.prepare(`UPDATE protected_minor_projection_jobs SET state = 'complete', updated_at = datetime('now', ?) WHERE subject_id = ?`)
        .bind(PAST_PROJECTION, subjectId).run();
      subjectIds.push(subjectId);
    }

    await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });
    const exists = async (table: typeof bindings | typeof subjects, subjectId: string) =>
      (await DB.prepare(`SELECT 1 FROM ${table} WHERE subject_id = ?`).bind(subjectId).first()) !== null;
    for (const [i, row] of rows.entries()) {
      expect(await exists(row.table, subjectIds[i]), row.name).toBe(row.kept);
    }
  });

  // Latest decision wins (#192): an approval that reused an active subject is the
  // only record that an older denial of it was overruled. Deleting it while the
  // denial survives would turn the denial back into a clear retry.
  describe('approval of a reused subject', () => {
    async function closedCase(id: string, state: string, resolution: string | null, daysAgo: number) {
      await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, clear_resolution, updated_at, closed_at)
        VALUES (?, ?, ?, ?, datetime('now', ?), datetime('now', ?))`)
        .bind(id, PUBKEY_A, state, resolution, `-${daysAgo} days`, `-${daysAgo} days`).run();
    }

    it('keeps the approval while an older held denial of the still-active subject survives', async () => {
      await createSubjectWithBinding(DB, 'original-approval', PUBKEY_A, OLD_30);
      await closedCase('original-approval', 'cleared', 'approved_minor', 500);
      await closedCase('held-denial', 'denied_closed', null, 450); // its subject clear failed: S stays active
      await closedCase('later-approval', 'cleared', 'approved_minor', 400); // reused S
      await DB.prepare(`INSERT INTO retention_legal_holds
        (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
        VALUES ('hold-denial', 'age_review_case', 'held-denial', 'deletion', 'privacy/legal', ?, ?)`)
        .bind(OLD_30, '2099-01-01T00:00:00Z').run();
      expect(await pendingSubjectClears(DB)).toEqual([]);

      await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

      expect(await DB.prepare("SELECT id FROM age_review_cases WHERE id = 'later-approval'").first()).not.toBeNull();
      expect(await pendingSubjectClears(DB)).toEqual([]);
    });

    it('deletes the approval on schedule once no older denial survives', async () => {
      await createSubjectWithBinding(DB, 'original-approval', PUBKEY_A, OLD_30);
      await closedCase('original-approval', 'cleared', 'approved_minor', 500);
      await closedCase('later-approval', 'cleared', 'approved_minor', 400);

      await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

      expect(await DB.prepare("SELECT id FROM age_review_cases WHERE id = 'later-approval'").first()).toBeNull();
      expect(await DB.prepare("SELECT id FROM age_review_cases WHERE id = 'original-approval'").first()).not.toBeNull();
    });
  });

  it('keeps active and held records and resumes the original clock after release', async () => {
    const active = await createSubjectWithBinding(DB, 'active-case', PUBKEY_A, OLD_30);
    const held = await createSubjectWithBinding(DB, 'held-case', PUBKEY_B, OLD_30);
    await clearSubject(DB, PUBKEY_B, undefined, 'false_positive');
    await DB.prepare(`UPDATE protected_minor_subjects SET cleared_at = ? WHERE subject_id = ?`).bind(OLD_30, held.subjectId).run();
    await DB.prepare(`UPDATE protected_minor_account_bindings SET unbound_at = ? WHERE subject_id = ?`).bind(OLD_30, held.subjectId).run();
    await DB.prepare(`UPDATE protected_minor_projection_jobs SET state = 'complete', updated_at = ? WHERE subject_id = ?`)
      .bind(OLD_30, held.subjectId).run();
    await DB.prepare(`INSERT INTO retention_legal_holds
      (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
      VALUES ('hold-a', 'protected_subject', ?, 'deletion', 'privacy/legal', ?, ?),
             ('hold-b', 'account_binding', NULL, 'deletion', 'privacy/legal', ?, ?)`)
      .bind(held.subjectId, OLD_30, RECENT, OLD_30, RECENT).run();

    await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });
    expect(await DB.prepare('SELECT subject_id FROM protected_minor_subjects WHERE subject_id = ?').bind(active.subjectId).first()).not.toBeNull();
    expect(await DB.prepare('SELECT subject_id FROM protected_minor_subjects WHERE subject_id = ?').bind(held.subjectId).first()).not.toBeNull();

    await DB.prepare(`UPDATE retention_legal_holds SET released_at = datetime('now')`).run();
    const resumed = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });
    expect(resumed.bindingsDeleted).toBe(1);
    expect(resumed.subjectsDeleted).toBe(1);
  });

  it('alerts on unknown reasons and overdue pending work without exposing identifiers', async () => {
    await DB.prepare(`INSERT INTO protected_minor_subjects
      (subject_id, classification_state, classified_at, cleared_at, clear_reason, clear_reason_class)
      VALUES ('unknown-subject', 'cleared', ?, ?, 'legacy narrative', 'unclassified')`).bind(OLD_30, OLD_30).run();
    await DB.prepare(`INSERT INTO protected_minor_provisioning_operations
      (provisioning_operation_id, kind, request_fingerprint, state, created_at, updated_at)
      VALUES ('pending-op', 'onboarding', 'synthetic', 'pending', ?, ?)`)
      .bind(OLD_30, OLD_30).run();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY, SLACK_WEBHOOK_URL: 'https://hooks.test' });
    expect(result).toMatchObject({ unknownReasonsAlerted: 1, pendingOperationsOverdue: 1 });
    const payload = JSON.stringify(fetchMock.mock.calls);
    expect(payload).not.toContain('unknown-subject');
    expect(payload).not.toContain('pending-op');
    vi.unstubAllGlobals();
  });

  it('keeps the webhook URL out of the log when an alert fails', async () => {
    await DB.prepare(`INSERT INTO protected_minor_subjects
      (subject_id, classification_state, classified_at, cleared_at, clear_reason, clear_reason_class)
      VALUES ('unknown-subject', 'cleared', ?, ?, 'legacy narrative', 'unclassified')`).bind(OLD_30, OLD_30).run();
    const fetchMock = rejectLikeWorkersRuntime();
    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // beforeEach restores spies but not global stubs; unstub even on failure.
    try {
      const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY, SLACK_WEBHOOK_URL: MALFORMED_WEBHOOK });
      expect(result.unknownReasonsAlerted).toBe(1);
      expect(fetchMock).toHaveBeenCalledWith(MALFORMED_WEBHOOK, expect.anything());
      expect(errorSpy).toHaveBeenCalled();
      expect(echoedFragments(errorSpy.mock.calls.flat(), MALFORMED_WEBHOOK)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('logs the status of a non-OK alert response and records no alert state', async () => {
    await DB.prepare(`INSERT INTO protected_minor_provisioning_operations
      (provisioning_operation_id, kind, request_fingerprint, state, created_at, updated_at)
      VALUES ('pending-op', 'onboarding', 'synthetic', 'pending', ?, ?)`)
      .bind(OLD_30, OLD_30).run();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY, SLACK_WEBHOOK_URL: 'https://hooks.test' });
      expect(result.pendingOperationsOverdue).toBe(1);
      expect(fetchMock).toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith('[retention] alert delivery returned 500');
      const state = await DB.prepare('SELECT COUNT(*) AS n FROM retention_alert_state').first<{ n: number }>();
      expect(state?.n).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('isolates a failing disposal stage so later stages still dispose eligible records', async () => {
    const { subjectId } = await createSubjectWithBinding(DB, 'case-iso', PUBKEY_A, OLD_30);
    await clearSubject(DB, PUBKEY_A, undefined, 'false_positive');
    await DB.prepare(`UPDATE protected_minor_subjects SET cleared_at = ? WHERE subject_id = ?`).bind(OLD_30, subjectId).run();
    await DB.prepare(`UPDATE protected_minor_account_bindings SET unbound_at = ? WHERE subject_id = ?`).bind(OLD_30, subjectId).run();
    await DB.prepare(`UPDATE protected_minor_projection_jobs SET state = 'complete', updated_at = ? WHERE subject_id = ?`)
      .bind(OLD_30, subjectId).run();

    // Fault the case-redaction stage, which runs before binding/subject disposal.
    // The `parent_contact_email = NULL` clause appears only in that stage's UPDATE.
    const faulty = faultyDb(DB, 'parent_contact_email = NULL');
    await runRetentionDisposal({ DB: faulty, PROTECTED_MINOR_TOMBSTONE_KEY: KEY }).catch(() => undefined);

    // The subject and its binding are eligible and unheld; a failure in an
    // earlier stage must not leave them undisposed.
    expect(await DB.prepare('SELECT 1 FROM protected_minor_account_bindings WHERE subject_id = ?').bind(subjectId).first()).toBeNull();
    expect(await DB.prepare('SELECT 1 FROM protected_minor_subjects WHERE subject_id = ?').bind(subjectId).first()).toBeNull();
  });

  it('retains a binding when projection disposal fails while continuing independent later stages', async () => {
    const { subjectId } = await createSubjectWithBinding(DB, 'case-dependent', PUBKEY_A, OLD_30);
    await clearSubject(DB, PUBKEY_A, undefined, 'false_positive');
    await DB.prepare(`UPDATE protected_minor_subjects SET cleared_at = ? WHERE subject_id = ?`).bind(OLD_30, subjectId).run();
    await DB.prepare(`UPDATE protected_minor_account_bindings SET unbound_at = ? WHERE subject_id = ?`).bind(OLD_30, subjectId).run();
    await DB.prepare(`UPDATE protected_minor_projection_jobs SET state = 'complete', updated_at = ? WHERE subject_id = ?`)
      .bind(OLD_30, subjectId).run();
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
      VALUES ('case-independent', ?, 'cleared', datetime('now', '-366 days'))`).bind(PUBKEY_B).run();

    const faulty = faultyDb(DB, 'DELETE FROM protected_minor_projection_jobs');
    await runRetentionDisposal({ DB: faulty, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

    expect(await DB.prepare('SELECT 1 FROM protected_minor_projection_jobs WHERE subject_id = ?').bind(subjectId).first()).not.toBeNull();
    expect(await DB.prepare('SELECT 1 FROM protected_minor_account_bindings WHERE subject_id = ?').bind(subjectId).first()).not.toBeNull();
    expect(await DB.prepare("SELECT 1 FROM age_review_cases WHERE id = 'case-independent'").first()).toBeNull();
  });

  // A case's kept bulk results (#299) name the case, its step, file hashes,
  // other accounts' pubkeys and the subject's pubkey: they go with the case,
  // under the same hold, and nothing else's do.
  it("deletes a case's kept bulk results with the case, and keeps a held case's, a younger case's and a queued job's", async () => {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
      VALUES ('case-gone', ?, 'denied_closed', datetime('now', '-366 days')),
             ('case-held', ?, 'denied_closed', datetime('now', '-366 days')),
             ('case-young', ?, 'cleared', datetime('now', '-30 days')),
             ('case-gone-2', ?, 'cleared', datetime('now', '-400 days'))`)
      .bind(PUBKEY_A, PUBKEY_B, PUBKEY_A, PUBKEY_B).run();
    await DB.prepare(`INSERT INTO retention_legal_holds
      (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
      VALUES ('hold-notes', 'age_review_case', 'case-held', 'deletion', 'privacy/legal', '2020-01-01T00:00:00Z', '2030-01-01T00:00:00Z')`).run();
    const note = [{ kind: 'not-owned' as const, sha256: 'c'.repeat(64), owner: PUBKEY_B }];
    for (const [caseId, version, state] of [
      ['case-gone', 3, 'restricted_pending_user_response'], ['case-gone', 4, 'denied_closed'],
      ['case-held', 2, 'denied_closed'], ['case-young', 2, 'cleared'], ['case-gone-2', 2, 'cleared'],
    ] as const) {
      await storeBulkNotes(DB, ageReviewNotesJobId(caseId, version, state), note, [`enumeration:${PUBKEY_A}:x`]);
    }
    // A case id that is a prefix of another must not take the other's rows.
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at) VALUES ('case-gone-20', ?, 'cleared', datetime('now', '-30 days'))`).bind(PUBKEY_A).run();
    await storeBulkNotes(DB, ageReviewNotesJobId('case-gone-20', 1, 'cleared'), note);
    await storeBulkNotes(DB, 'queued-job-1', note);

    const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

    expect(result.casesDeleted).toBe(2);
    expect(await noteJobs()).toEqual([
      'age-review:case-gone-20:1:cleared',
      'age-review:case-held:2:denied_closed',
      'age-review:case-young:2:cleared',
      'queued-job-1',
    ]);
  });

  it("leaves a case and its kept results together when deleting the results fails", async () => {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
      VALUES ('case-gone', ?, 'denied_closed', datetime('now', '-366 days'))`).bind(PUBKEY_A).run();
    await storeBulkNotes(DB, ageReviewNotesJobId('case-gone', 4, 'denied_closed'), [{ kind: 'still-hidden', sha256: 'c'.repeat(64) }]);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await runRetentionDisposal({ DB: faultyDb(DB, 'DELETE FROM bulk_job_notes'), PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

    expect(await DB.prepare("SELECT 1 FROM age_review_cases WHERE id = 'case-gone'").first()).not.toBeNull();
    expect(await noteJobs()).toEqual(['age-review:case-gone:4:denied_closed']);
  });

  // One batch: a case delete that fails leaves its results too, so neither
  // outlives the other.
  it('leaves a case\'s kept results when deleting the case fails', async () => {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
      VALUES ('case-gone', ?, 'denied_closed', datetime('now', '-366 days'))`).bind(PUBKEY_A).run();
    await storeBulkNotes(DB, ageReviewNotesJobId('case-gone', 4, 'denied_closed'), [{ kind: 'still-hidden', sha256: 'c'.repeat(64) }]);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await runRetentionDisposal({ DB: faultyDb(DB, 'DELETE FROM age_review_cases'), PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

    expect(await DB.prepare("SELECT 1 FROM age_review_cases WHERE id = 'case-gone'").first()).not.toBeNull();
    expect(await noteJobs()).toEqual(['age-review:case-gone:4:denied_closed']);
  });

  // A hold placed after the case was found due, before the delete runs, keeps
  // the case and its results both.
  it('keeps a case and its kept results when a hold lands after the case was found due', async () => {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
      VALUES ('case-raced', ?, 'denied_closed', datetime('now', '-366 days'))`).bind(PUBKEY_A).run();
    await storeBulkNotes(DB, ageReviewNotesJobId('case-raced', 4, 'denied_closed'), [{ kind: 'still-hidden', sha256: 'c'.repeat(64) }]);
    const racing = new Proxy(DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.startsWith('SELECT c.id FROM age_review_cases c')) return statement;
            return new Proxy(statement, {
              get(st, key, rcv) {
                if (key !== 'all') return Reflect.get(st, key, rcv);
                return async () => {
                  const found = await st.all();
                  await target.prepare(`INSERT INTO retention_legal_holds
                    (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
                    VALUES ('hold-raced', 'age_review_case', 'case-raced', 'deletion', 'privacy/legal', '2020-01-01T00:00:00Z', '2030-01-01T00:00:00Z')`).run();
                  return found;
                };
              },
            });
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const result = await runRetentionDisposal({ DB: racing as D1Database, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

    expect(result.casesDeleted).toBe(0);
    expect(await DB.prepare("SELECT 1 FROM age_review_cases WHERE id = 'case-raced'").first()).not.toBeNull();
    expect(await noteJobs()).toEqual(['age-review:case-raced:4:denied_closed']);
  });

  // An id the notes key cannot hold never had results kept under it: the case
  // is still deleted.
  it('still deletes a due case whose id could hold no kept results', async () => {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
      VALUES ('legacy_case', ?, 'cleared', datetime('now', '-366 days'))`).bind(PUBKEY_A).run();
    const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });
    expect(result.casesDeleted).toBe(1);
    expect(await DB.prepare("SELECT 1 FROM age_review_cases WHERE id = 'legacy_case'").first()).toBeNull();
  });

  it('counts a deleted case once when its activity also cascades', async () => {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
      VALUES ('cascade-test', ?, 'cleared', datetime('now', '-366 days'))`).bind(PUBKEY_A).run();
    await DB.prepare(`INSERT INTO age_review_activity (case_id, kind, actor, created_at)
      VALUES ('cascade-test', 'note', 'service', CURRENT_TIMESTAMP)`).run();
    // Simulate an interrupted redaction stage.
    await DB.prepare(`CREATE TRIGGER interrupt_redaction BEFORE UPDATE OF redacted_at ON age_review_cases
      WHEN OLD.id = 'cascade-test' BEGIN SELECT RAISE(IGNORE); END`).run();
    try {
      const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });
      expect(result.casesDeleted).toBe(1);
    } finally {
      await DB.prepare('DROP TRIGGER interrupt_redaction').run();
    }
  });

  // The stage deletes from bulk_job_notes in the same batch as the cases, so on
  // a database no bulk path has touched yet (a fresh D1, or a fresh isolate
  // after a deploy) it must create the table first, or no case is deleted.
  it('still deletes a due case on a database that has no notes table yet', async () => {
    const fresh = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } };',
      compatibilityDate: '2024-12-01',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
    });
    try {
      const empty = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await ensureSchema(empty);
      expect(await empty.prepare("SELECT name FROM sqlite_master WHERE name = 'bulk_job_notes'").first()).toBeNull();
      await empty.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
        VALUES ('case-gone', ?, 'cleared', datetime('now', '-366 days'))`).bind(PUBKEY_A).run();
      // A fresh module, so the table-ready flag is cold as in a new isolate.
      vi.resetModules();
      const { runRetentionDisposal: freshDisposal } = await import('../src/retention');

      const result = await freshDisposal({ DB: empty, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

      expect(result.casesDeleted).toBe(1);
      expect(await empty.prepare("SELECT 1 FROM age_review_cases WHERE id = 'case-gone'").first()).toBeNull();
    } finally {
      await fresh.dispose();
    }
  });

  it('deletes a consent clip 120 days after closure and respects a legal hold', async () => {
    const closedLongAgo = new Date(Date.now() - 121 * 864e5).toISOString();
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, state, closed_at)
      VALUES ('case-clip', ?, 'denied_closed', ?), ('case-clip-held', ?, 'denied_closed', ?)`)
      .bind(PUBKEY_A, closedLongAgo, PUBKEY_B, closedLongAgo).run();
    await DB.prepare(`INSERT INTO age_review_parent_consent_submissions
      (case_id, status, lease_until, created_at, receipt_id, object_key)
      VALUES ('case-clip', 'commented', 0, unixepoch(), 'r-clip', 'obj-clip'),
             ('case-clip-held', 'commented', 0, unixepoch(), 'r-held', 'obj-held')`).run();
    await DB.prepare(`INSERT INTO retention_legal_holds
      (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
      VALUES ('hold-clip', 'age_review_case', 'case-clip-held', 'consent_video', 'privacy/legal', '2020-01-01T00:00:00Z', '2030-01-01T00:00:00Z')`).run();
    const deleted: string[] = [];
    const bucket = { delete: async (key: string) => { deleted.push(key); } } as unknown as R2Bucket;
    const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY, CONSENT_VIDEO_BUCKET: bucket });
    expect(deleted).toEqual(['obj-clip']);
    expect(result.consentVideosDeleted).toBe(1);
    const held = await DB.prepare("SELECT disposed_at FROM age_review_parent_consent_submissions WHERE case_id = 'case-clip-held'").first<{ disposed_at: unknown }>();
    expect(held?.disposed_at).toBeNull();
  });
});

describe('private-report intake retention', () => {
  const REPORTER = 'b2'.repeat(32);
  const GIFT_WRAP = 'c3'.repeat(32);

  beforeEach(async () => {
    await DB.prepare('DELETE FROM private_report_intake').run();
  });

  const daysAgo = (days: number) => new Date(Date.now() - days * 864e5).toISOString();

  async function intake(reportId: string, caseId: string | null, outcome: string | null, reportType = 'underage_user',
    reporter = REPORTER, completedAt: string | null = OLD_30) {
    await DB.prepare(`INSERT INTO private_report_intake
      (report_id, reported_pubkey, reporter_pubkey, report_type, gift_wrap_id, has_excerpt, reported_at,
       outcome, case_id, attempts, first_received_at, completed_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 1, ?, ?)`)
      .bind(reportId, PUBKEY_A, reporter, reportType, GIFT_WRAP, OLD_30, outcome, caseId, OLD_30, completedAt).run();
  }

  async function intakeRow(reportId: string) {
    return DB.prepare(`SELECT reported_pubkey, reporter_pubkey, report_type, gift_wrap_id, outcome, case_id, redacted_at
      FROM private_report_intake WHERE report_id = ?`).bind(reportId).first<Record<string, unknown>>();
  }

  async function closedCase(id: string, closedDaysAgo: number) {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, reporter_pubkey, state, created_via, closed_at)
      VALUES (?, ?, ?, 'cleared', 'private_report', datetime('now', ?))`)
      .bind(id, PUBKEY_A, REPORTER, `-${closedDaysAgo} days`).run();
  }

  it('clears the reporter link when its case is redacted, and keeps what idempotency needs', async () => {
    await closedCase('case-private', RETENTION_DAYS.ageReviewDetail + 1);
    await intake('report-redact', 'case-private', 'age_review_opened');

    const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });

    expect(result.casesRedacted).toBe(1);
    expect(result.privateReportsRedacted).toBe(1);
    const row = await intakeRow('report-redact');
    expect(row).toMatchObject({
      reporter_pubkey: null, gift_wrap_id: null,
      reported_pubkey: PUBKEY_A, report_type: 'underage_user', outcome: 'age_review_opened', case_id: 'case-private',
    });
    expect(row?.redacted_at).not.toBeNull();
  });

  it('clears the reporter link when its case has already been deleted', async () => {
    await intake('report-orphan', 'case-deleted-earlier', 'age_review_exists');
    const result = await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY });
    expect(result.privateReportsRedacted).toBe(1);
    expect(await intakeRow('report-orphan')).toMatchObject({ reporter_pubkey: null, gift_wrap_id: null });
  });

  it('keeps the link while its case is open or closed too recently', async () => {
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, reporter_pubkey, state, created_via)
      VALUES ('case-open', ?, ?, 'open_reported', 'private_report')`).bind(PUBKEY_A, REPORTER).run();
    await closedCase('case-recent', RETENTION_DAYS.ageReviewDetail - 1);
    await intake('report-open', 'case-open', 'age_review_opened');
    await intake('report-recent', 'case-recent', 'age_review_opened');

    expect((await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY })).privateReportsRedacted).toBe(0);
    for (const id of ['report-open', 'report-recent']) {
      expect(await intakeRow(id)).toMatchObject({ reporter_pubkey: REPORTER, gift_wrap_id: GIFT_WRAP, redacted_at: null });
    }
  });

  it('keeps the link while a legal hold keeps the case detail', async () => {
    await closedCase('case-held', RETENTION_DAYS.ageReviewDetail + 1);
    await DB.prepare(`INSERT INTO retention_legal_holds
      (id, record_type, record_key, disposal_stage, authorized_role, starts_at, review_at)
      VALUES ('hold-private', 'age_review_case', 'case-held', 'redaction', 'privacy/legal', ?, ?)`)
      .bind(OLD_30, '2099-01-01T00:00:00Z').run();
    await intake('report-held', 'case-held', 'age_review_opened');

    expect((await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY })).privateReportsRedacted).toBe(0);
    expect(await intakeRow('report-held')).toMatchObject({ reporter_pubkey: REPORTER, redacted_at: null });
  });

  it('redacts only the due row when another reporter used the same reportId', async () => {
    const other = 'e5'.repeat(32);
    await closedCase('case-shared-id', RETENTION_DAYS.ageReviewDetail + 1);
    await intake('report-shared', 'case-shared-id', 'age_review_opened');
    await intake('report-shared', null, 'queued_in_coop', 'csam', other, daysAgo(1));

    expect((await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY })).privateReportsRedacted).toBe(1);
    const rows = await DB.prepare(`SELECT reporter_pubkey, outcome FROM private_report_intake
      WHERE report_id = 'report-shared' ORDER BY outcome`).all<Record<string, unknown>>();
    expect(rows.results).toEqual([
      { reporter_pubkey: null, outcome: 'age_review_opened' },
      { reporter_pubkey: other, outcome: 'queued_in_coop' },
    ]);
  });

  it('clears a Coop handoff\'s reporter link a year after it completed', async () => {
    await intake('report-coop-old', null, 'queued_in_coop', 'csam', REPORTER, daysAgo(RETENTION_DAYS.privateReportCoopLink + 1));

    expect((await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY })).privateReportsRedacted).toBe(1);
    const row = await intakeRow('report-coop-old');
    expect(row).toMatchObject({
      reporter_pubkey: null, gift_wrap_id: null, reported_pubkey: PUBKEY_A, report_type: 'csam', outcome: 'queued_in_coop',
    });
    expect(row?.redacted_at).not.toBeNull();
  });

  it('keeps a Coop handoff\'s link inside its year, and a recently received unfinished handoff\'s link', async () => {
    await intake('report-coop-recent', null, 'queued_in_coop', 'csam', REPORTER, daysAgo(RETENTION_DAYS.privateReportCoopLink - 1));
    // Still being delivered: moderation-service retries it, and nothing has queued it yet.
    await intake('report-coop-pending', null, null, 'csam', REPORTER, null);
    await DB.prepare('UPDATE private_report_intake SET first_received_at = ? WHERE report_id = ?')
      .bind(daysAgo(RETENTION_DAYS.privateReportPendingLink - 1), 'report-coop-pending').run();

    expect((await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY })).privateReportsRedacted).toBe(0);
    for (const id of ['report-coop-recent', 'report-coop-pending']) {
      expect(await intakeRow(id)).toMatchObject({ reporter_pubkey: REPORTER, gift_wrap_id: GIFT_WRAP, redacted_at: null });
    }
  });

  it('expires an unfinished handoff a year after first receipt, bounded independently of completion', async () => {
    await intake('report-pending-old', null, null, 'csam', REPORTER, null);
    await DB.prepare('UPDATE private_report_intake SET first_received_at = ? WHERE report_id = ?')
      .bind(daysAgo(RETENTION_DAYS.privateReportPendingLink + 1), 'report-pending-old').run();

    expect((await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY })).privateReportsRedacted).toBe(1);
    expect(await intakeRow('report-pending-old')).toMatchObject({ reporter_pubkey: null, gift_wrap_id: null, outcome: null });
    expect((await intakeRow('report-pending-old'))?.redacted_at).not.toBeNull();
    expect((await runRetentionDisposal({ DB, PROTECTED_MINOR_TOMBSTONE_KEY: KEY })).privateReportsRedacted).toBe(0);
  });
});

describe('suspension note retention', () => {
  const NOTE = 'PRIVATE-NOTE';

  beforeEach(async () => {
    await DB.prepare('DELETE FROM moderation_decisions').run();
  });

  // A suspension whose decision is `age` old, as SQLite date modifiers.
  async function suspension(age: string[], reason = 'harassment_dms') {
    await DB.batch([
      DB.prepare(`INSERT INTO moderation_decisions (target_type, target_id, action, reason, created_at)
        VALUES ('pubkey', ?, 'suspend_user', 'Suspended by moderator', datetime('now'${age.map(a => `, '${a}'`).join('')}))`).bind(PUBKEY_A),
      DB.prepare(`INSERT INTO suspension_messages (decision_id, reason, qualifier, ban_warning, note)
        VALUES (last_insert_rowid(), ?, 'more_serious', 1, ?)`).bind(reason, NOTE),
    ]);
  }
  const YEAR = `-${RETENTION_DAYS.suspensionNote} days`;
  const notes = async () => (await DB.prepare('SELECT note FROM suspension_messages ORDER BY decision_id')
    .all<{ note: string | null }>()).results.map(r => r.note);

  it('deletes only the note, a year after the suspension', async () => {
    expect(RETENTION_DAYS.suspensionNote).toBe(365);
    await suspension([YEAR, '-1 minute'], 'other');
    await suspension([YEAR, '+1 minute']);

    // No key, bucket or webhook: nothing else has to be configured for it to run.
    expect((await runRetentionDisposal({ DB })).suspensionNotesDeleted).toBe(1);
    const { results } = await DB.prepare(`SELECT d.action, d.reason AS decision_reason, m.reason, m.qualifier, m.ban_warning, m.note
      FROM moderation_decisions d JOIN suspension_messages m ON m.decision_id = d.id ORDER BY d.id`).all();
    const kept = { action: 'suspend_user', decision_reason: 'Suspended by moderator', qualifier: 'more_serious', ban_warning: 1 };
    expect(results).toEqual([
      { ...kept, reason: 'other', note: null },
      { ...kept, reason: 'harassment_dms', note: NOTE },
    ]);
    expect((await runRetentionDisposal({ DB })).suspensionNotesDeleted).toBe(0);
  });

  it('deletes at most 100 a run, and the rest on the next', async () => {
    for (let i = 0; i < 101; i++) await suspension([YEAR, '-1 day']);
    expect((await runRetentionDisposal({ DB })).suspensionNotesDeleted).toBe(100);
    expect((await runRetentionDisposal({ DB })).suspensionNotesDeleted).toBe(1);
    expect(new Set(await notes())).toEqual(new Set([null]));
  });

  it('runs when an earlier stage fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await suspension([YEAR, '-1 day']);
    await runRetentionDisposal({ DB: faultyDb(DB, 'private_report_intake') });
    expect(await notes()).toEqual([null]);
  });

  it('logs its own failure and is retried', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await suspension([YEAR, '-1 day']);
    await expect(runRetentionDisposal({ DB: faultyDb(DB, 'UPDATE suspension_messages') })).resolves.toMatchObject({ suspensionNotesDeleted: 0 });
    expect(errors.mock.calls.map(c => c[0])).toEqual(['[retention] disposal stage suspension-note-delete failed:']);
    expect((await runRetentionDisposal({ DB })).suspensionNotesDeleted).toBe(1);
  });
});
