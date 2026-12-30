// ABOUTME: Shared D1 schema initialization for worker and Durable Objects
// ABOUTME: Creates moderation_decisions, moderation_targets, age_review_cases,
// ABOUTME: age_review_config, protected-minor registry, and Zendesk DDL on a fresh D1

/**
 * Ensure all moderation tables and indexes exist.
 * Safe to call multiple times (CREATE IF NOT EXISTS / ALTER wrapped in try-catch).
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS moderation_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      action TEXT NOT NULL,
      reason TEXT,
      moderator_pubkey TEXT,
      report_id TEXT,
      reporter_pubkey TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  // Add reporter_pubkey to existing tables that were created without it
  try {
    await db.prepare(`ALTER TABLE moderation_decisions ADD COLUMN reporter_pubkey TEXT`).run();
  } catch (error) {
    if (!String(error).includes('duplicate column name')) throw error;
  }

  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_decisions_target ON moderation_decisions(target_type, target_id)`).run();
  } catch {
    // Index already exists
  }

  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_decisions_report ON moderation_decisions(report_id)`).run();
  } catch {
    // Index already exists
  }

  // Per-target state — separated from the append-only decision log.
  // DEPLOY NOTE: After first deploy, backfill from existing decisions:
  //   wrangler d1 execute <db-name> --remote --config <wrangler.toml> --command "INSERT INTO moderation_targets (target_id, target_type, ever_human_reviewed) SELECT DISTINCT target_id, target_type, 1 FROM moderation_decisions WHERE action != 'auto_hidden' ON CONFLICT(target_id) DO UPDATE SET ever_human_reviewed = 1;"
  //   Staging: done 2026-02-11. Production: pending.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS moderation_targets (
      target_id TEXT PRIMARY KEY,
      target_type TEXT NOT NULL,
      ever_human_reviewed INTEGER DEFAULT 0,
      last_human_action TEXT
    )
  `).run();

  try {
    await db.prepare(`ALTER TABLE moderation_targets ADD COLUMN last_human_action TEXT`).run();
  } catch (error) {
    if (!String(error).includes('duplicate column name')) throw error;
  }

  // Latest versioned projection of this stream's human decisions. The log
  // watermark makes an ambiguous D1 retry atomic and idempotent.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS sexual_quarantine_reviews (
      event_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      logged_revision INTEGER NOT NULL DEFAULT 0,
      action TEXT NOT NULL,
      reason TEXT NOT NULL,
      moderator_pubkey TEXT NOT NULL,
      report_id TEXT NOT NULL,
      reporter_pubkey TEXT NOT NULL
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS age_review_cases (
      id TEXT PRIMARY KEY,
      pubkey TEXT NOT NULL,
      reporter_pubkey TEXT,
      report_id TEXT,
      suspected_age_band TEXT NOT NULL DEFAULT 'age_13_15',
      state TEXT NOT NULL DEFAULT 'open_reported',
      allowed_resolution TEXT NOT NULL DEFAULT 'parent_video_or_email',
      parent_contact_email TEXT,
      deadline_at TEXT,
      clock_paused INTEGER DEFAULT 0,
      clock_paused_at TEXT,
      remaining_days_when_paused REAL,
      moderator_pubkey TEXT,
      resolution_note TEXT,
      last_alerted_at TEXT,
      zendesk_ticket_id INTEGER,
      created_via TEXT DEFAULT 'report',
      greenlight_requested_at TEXT,
      moderation_started_at TEXT,
      claim_link_url TEXT,
      claim_link_expires_at TEXT,
      closed_at TEXT,
      redacted_at TEXT,
      clear_resolution TEXT CHECK (clear_resolution IN ('approved_minor', 'not_minor')),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      version INTEGER NOT NULL DEFAULT 0
    )
  `).run();

  // One submission per case. The lease prevents concurrent requests from
  // creating two Zendesk comments; the token lets a retry resume after a
  // transient Zendesk or D1 failure without re-uploading the clip.
  await db.prepare(`CREATE TABLE IF NOT EXISTS age_review_parent_consent_submissions (
    case_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'processing',
    upload_token TEXT,
    ticket_id INTEGER,
    lease_until INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    receipt_id TEXT,
    object_key TEXT,
    content_type TEXT,
    size_bytes INTEGER,
    disposed_at INTEGER,
    case_version INTEGER,
    ticket_attempt_at INTEGER,
    payload_hash TEXT
  )`).run();

  // Columns added by migrations 0015 and 0018 for deployments whose table predates it.
  for (const column of ['receipt_id TEXT', 'object_key TEXT', 'content_type TEXT', 'size_bytes INTEGER', 'disposed_at INTEGER', 'case_version INTEGER', 'ticket_attempt_at INTEGER', 'payload_hash TEXT']) {
    try {
      await db.prepare(`ALTER TABLE age_review_parent_consent_submissions ADD COLUMN ${column}`).run();
    } catch {
      // Column already exists
    }
  }
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_parent_consent_receipt
    ON age_review_parent_consent_submissions (receipt_id)`).run();

  // Track completed upload attempts independently of the winning submission.
  await db.prepare(`CREATE TABLE IF NOT EXISTS age_review_consent_objects (
    object_key TEXT PRIMARY KEY,
    case_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'deleting'))
  )`).run();

  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_parent_consent_object
    ON age_review_parent_consent_submissions (object_key)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_consent_objects_created
    ON age_review_consent_objects (created_at)`).run();

  // Add columns to existing tables that were created without them
  try {
    await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN zendesk_ticket_id INTEGER`).run();
  } catch {
    // Column already exists
  }

  try {
    await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN created_via TEXT DEFAULT 'report'`).run();
  } catch {
    // Column already exists
  }

  try {
    await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN greenlight_requested_at TEXT`).run();
  } catch {
    // Column already exists.
  }

  try {
    await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN moderation_started_at TEXT`).run();
  } catch (error) {
    if (!String(error).includes('duplicate column name')) throw error;
  }

  try {
    await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN claim_link_url TEXT`).run();
  } catch {
    // Column already exists
  }

  try {
    await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN claim_link_expires_at TEXT`).run();
  } catch {
    // Column already exists
  }

  try {
    await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN version INTEGER NOT NULL DEFAULT 0`).run();
  } catch {
    // Column already exists
  }

  for (const column of [
    `closed_at TEXT`,
    `redacted_at TEXT`,
    `appeal_deadline_at TEXT`,
    `appeal_pause_from TEXT`,
    `pending_notice_deadline TEXT`,
    `alert_claimed_at TEXT`,
    `age_check_status TEXT`,
    `age_check_at TEXT`,
    `age_check_ticket_id INTEGER`,
    `clear_resolution TEXT CHECK (clear_resolution IN ('approved_minor', 'not_minor'))`,
  ]) {
    try {
      await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN ${column}`).run();
    } catch (error) {
      // Only "already exists" is expected; anything else would leave the schema
      // short a column that later writes depend on.
      if (!String(error).includes('duplicate column name')) throw error;
    }
  }
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_age_check_queue ON age_review_cases(age_check_status, created_at, id)').run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_age_check_at ON age_review_cases(age_check_at)').run();
  await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_age_check_ticket ON age_review_cases(age_check_ticket_id)').run();
  // Appeal history follows case redaction, holds and deletion (0030).
  await db.prepare(`CREATE TABLE IF NOT EXISTS age_review_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id TEXT NOT NULL REFERENCES age_review_cases(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('appealed', 'note', 'undo')),
    undo_version INTEGER,
    actor TEXT NOT NULL,
    content TEXT,
    created_at TEXT NOT NULL
  )`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_age_review_activity_case ON age_review_activity(case_id, id)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS age_review_appeal_queue (
    key TEXT PRIMARY KEY,
    case_id TEXT UNIQUE REFERENCES age_review_cases(id) ON DELETE CASCADE,
    deadline TEXT,
    observed_at TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT 'today',
    retry_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`).run();
  await db.prepare(`CREATE TRIGGER IF NOT EXISTS queue_age_appeal AFTER UPDATE OF appeal_deadline_at ON age_review_cases
    WHEN NEW.appeal_deadline_at IS NOT OLD.appeal_deadline_at
    BEGIN
      UPDATE age_review_appeal_queue SET deadline = NEW.appeal_deadline_at,
        case_id = CASE WHEN NEW.appeal_deadline_at IS NOT NULL THEN NEW.id END,
        tier = 'today', retry_at = CURRENT_TIMESTAMP,
        observed_at = max(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', observed_at, '+0.001 seconds'))
        WHERE case_id = NEW.id;
      INSERT INTO age_review_appeal_queue (key, case_id, deadline, observed_at)
        SELECT 'appeals:' || lower(hex(randomblob(16))), NEW.id, NEW.appeal_deadline_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE OLD.appeal_deadline_at IS NULL AND NEW.appeal_deadline_at IS NOT NULL;
    END`).run();
  // Even an older Worker must not resume or close a case with an open appeal.
  await db.prepare(`CREATE TRIGGER IF NOT EXISTS guard_open_age_appeal BEFORE UPDATE OF state, clock_paused ON age_review_cases
    WHEN NEW.appeal_deadline_at IS NOT NULL AND (
      NEW.clock_paused IS NOT 1 OR NEW.state IN ('cleared', 'denied_closed')
      OR (OLD.appeal_pause_from IS NOT NULL AND OLD.appeal_pause_from <> OLD.state
        AND NEW.appeal_pause_from = NEW.state)
      OR (OLD.appeal_pause_from = OLD.state AND NEW.state <> OLD.state
        AND NEW.appeal_pause_from = OLD.state
        AND NEW.state <> 'submitted_for_review'
        AND NOT (OLD.state = 'restricted_pending_user_response'
          AND NEW.state = 'restricted_pending_support_email' AND NEW.parent_contact_email IS NOT NULL)))
    BEGIN SELECT RAISE(ABORT, 'open appeal requires a paused active case'); END`).run();
  await db.prepare(`CREATE TRIGGER IF NOT EXISTS redact_age_review_activity AFTER UPDATE OF redacted_at ON age_review_cases
    WHEN NEW.redacted_at IS NOT NULL
    BEGIN DELETE FROM age_review_activity WHERE case_id = NEW.id; END`).run();
  await db.prepare(`UPDATE age_review_cases SET closed_at = updated_at
    WHERE state IN ('cleared', 'denied_closed') AND closed_at IS NULL`).run();

  // Human-readable identity for the reported account, captured when the case is
  // created. Enforcement hides a suspended account's content from relay queries,
  // so a later lookup returns nothing and the name is unrecoverable -- these
  // columns preserve whatever was visible at the time.
  //
  // identity_captured_at is stamped whenever the lookup reached a confirmed
  // answer -- including a confirmed "this account has no profile". A null means
  // no confirmed answer: never looked, or looked and timed out, errored, or had
  // no relay configured. So a null is never "looked and found nothing", and the
  // backfill uses exactly that to know which rows are worth re-querying.
  for (const column of [
    `account_name TEXT`,
    `account_nip05 TEXT`,
    `account_vine_username TEXT`,
    `identity_captured_at TEXT`,
  ]) {
    try {
      await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN ${column}`).run();
    } catch {
      // Column already exists
    }
  }
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_age_review_pubkey ON age_review_cases(pubkey)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_age_review_state ON age_review_cases(state)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_age_review_deadline ON age_review_cases(deadline_at)`).run();
  } catch {
    // Indexes already exist
  }

  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_age_review_zendesk_ticket ON age_review_cases(zendesk_ticket_id)`).run();
  } catch {
    // Index already exists
  }

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS age_review_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `).run();

  // zendesk_preauth_nonces previously existed only in migrations/0003, which
  // is legacy/manual and not run against fresh D1 instances (this repo's
  // schema path is ensureSchema, not `wrangler d1 migrations apply`).
  // (zendesk_tickets is self-healed separately by ensureZendeskTable() in
  // zendesk-sync.ts — not duplicated here.)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS zendesk_preauth_nonces (
      nonce TEXT PRIMARY KEY,
      pubkey TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      expires_at INTEGER NOT NULL
    )
  `).run();

  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_nonces_expires ON zendesk_preauth_nonces(expires_at)`).run();
  } catch {
    // Index already exists
  }

  // Protected-minor classification belongs to a durable subject, not to the
  // replaceable Keycast account row. Keep this DDL in sync with migration 0012;
  // ensureSchema is the applied production schema path in this repository.
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS protected_minor_subjects (
      subject_id TEXT PRIMARY KEY,
      source_case_id TEXT UNIQUE,
      classification_state TEXT NOT NULL CHECK (classification_state IN ('active', 'cleared')),
      classified_at TEXT NOT NULL,
      cleared_at TEXT,
      cleared_by TEXT,
      clear_reason TEXT,
      clear_reason_class TEXT NOT NULL DEFAULT 'unclassified'
        CHECK (clear_reason_class IN ('false_positive', 'valid_prior', 'unclassified')),
      clear_reason_alerted_at TEXT,
      CHECK (
        (classification_state = 'active' AND cleared_at IS NULL AND cleared_by IS NULL AND clear_reason IS NULL)
        OR (classification_state = 'cleared' AND cleared_at IS NOT NULL AND clear_reason IS NOT NULL)
      )
    )
  `).run();

  for (const column of [
    `clear_reason_class TEXT NOT NULL DEFAULT 'unclassified' CHECK (clear_reason_class IN ('false_positive', 'valid_prior', 'unclassified'))`,
    `clear_reason_alerted_at TEXT`,
  ]) {
    try {
      await db.prepare(`ALTER TABLE protected_minor_subjects ADD COLUMN ${column}`).run();
    } catch (error) {
      if (!String(error).includes('duplicate column name')) throw error;
    }
  }

  // Private DM reports handed over by moderation-service (POST
  // /api/internal/private-reports), one row per reporter and reportId, the
  // idempotency key moderation-service keeps too: a completed row answers a
  // retry with the stored outcome instead of queueing the account twice, and
  // one reporter's row never stands in for another's. Identifiers only; the
  // reported message and the reporter's note stay in moderation-service.
  // A surrogate id rather than a primary key over the pair, because redaction
  // nulls reporter_pubkey; a redacted row then answers a late resend by
  // reportId, account and type.
  // Retention clears the reporter link (reporter_pubkey, gift_wrap_id) on every
  // completed or expired row; the rest of the row is what answers a late retry.
  // - Under-16: retention.ts's private-report-redaction stage clears it once
  //   the row's age-review case is redacted or deleted, legal holds included.
  // - Coop handoff: private-report-coop-redaction clears it a year after the
  //   handoff completed (RETENTION_DAYS.privateReportCoopLink), as moderation-
  //   service deletes its own copy. No legal-hold record type covers these rows.
  // An unfinished row loses its link a year after first receipt, retaining a
  // tombstone which refuses late retries without restoring the reporter.
  // Keep this DDL in sync with migration 0019.
  await db.prepare(`CREATE TABLE IF NOT EXISTS private_report_intake (
    id INTEGER PRIMARY KEY,
    report_id TEXT NOT NULL,
    reported_pubkey TEXT NOT NULL,
    reporter_pubkey TEXT,
    report_type TEXT NOT NULL,
    gift_wrap_id TEXT,
    has_excerpt INTEGER NOT NULL CHECK (has_excerpt IN (0, 1)),
    reported_at TEXT NOT NULL,
    outcome TEXT CHECK (outcome IN ('queued_in_coop', 'age_review_opened', 'age_review_exists')),
    case_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    first_received_at TEXT NOT NULL,
    last_attempt_at TEXT,
    completed_at TEXT,
    redacted_at TEXT,
    CHECK ((outcome IS NULL) = (completed_at IS NULL)),
    CHECK (redacted_at IS NOT NULL OR (reporter_pubkey IS NOT NULL AND gift_wrap_id IS NOT NULL)),
    UNIQUE (reporter_pubkey, report_id)
  )`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_private_report_intake_unredacted_case
    ON private_report_intake (case_id) WHERE redacted_at IS NULL AND case_id IS NOT NULL`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_private_report_intake_unredacted_coop
    ON private_report_intake (completed_at) WHERE redacted_at IS NULL AND outcome = 'queued_in_coop'`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_private_report_intake_unredacted_pending
    ON private_report_intake (first_received_at) WHERE redacted_at IS NULL AND completed_at IS NULL`).run();

  await db.prepare(`UPDATE protected_minor_subjects SET clear_reason_class = CASE
      WHEN clear_reason = 'false_positive' THEN 'false_positive'
      WHEN clear_reason IN ('age_review_denied', 'age_review_expired', 'age_up', 'age_verified') THEN 'valid_prior'
      ELSE 'unclassified' END
    WHERE classification_state = 'cleared'`).run();

  await db.prepare(`CREATE TRIGGER IF NOT EXISTS protected_minor_clear_reason_insert
    BEFORE INSERT ON protected_minor_subjects
    WHEN NEW.classification_state = 'cleared' AND (
      (NEW.clear_reason = 'false_positive' AND NEW.clear_reason_class != 'false_positive') OR
      (NEW.clear_reason IN ('age_review_denied', 'age_review_expired', 'age_up', 'age_verified') AND NEW.clear_reason_class != 'valid_prior') OR
      (NEW.clear_reason NOT IN ('false_positive', 'age_review_denied', 'age_review_expired', 'age_up', 'age_verified') AND NEW.clear_reason_class != 'unclassified')
    ) BEGIN SELECT RAISE(ABORT, 'clear reason classification mismatch'); END`).run();
  await db.prepare(`CREATE TRIGGER IF NOT EXISTS protected_minor_clear_reason_update
    BEFORE UPDATE OF classification_state, clear_reason, clear_reason_class ON protected_minor_subjects
    WHEN NEW.classification_state = 'cleared' AND (
      (NEW.clear_reason = 'false_positive' AND NEW.clear_reason_class != 'false_positive') OR
      (NEW.clear_reason IN ('age_review_denied', 'age_review_expired', 'age_up', 'age_verified') AND NEW.clear_reason_class != 'valid_prior') OR
      (NEW.clear_reason NOT IN ('false_positive', 'age_review_denied', 'age_review_expired', 'age_up', 'age_verified') AND NEW.clear_reason_class != 'unclassified')
    ) BEGIN SELECT RAISE(ABORT, 'clear reason classification mismatch'); END`).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS protected_minor_account_bindings (
      id TEXT PRIMARY KEY,
      subject_id TEXT NOT NULL,
      pubkey TEXT NOT NULL CHECK (length(pubkey) = 64 AND pubkey = lower(pubkey)),
      bound_at TEXT NOT NULL,
      unbound_at TEXT,
      deletion_attempt_id TEXT UNIQUE,
      FOREIGN KEY (subject_id) REFERENCES protected_minor_subjects(subject_id)
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS protected_minor_provisioning_operations (
      provisioning_operation_id TEXT PRIMARY KEY,
      subject_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('onboarding', 'replacement')),
      request_fingerprint TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'complete', 'failed')),
      result_pubkey TEXT CHECK (result_pubkey IS NULL OR (length(result_pubkey) = 64 AND result_pubkey = lower(result_pubkey))),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (subject_id) REFERENCES protected_minor_subjects(subject_id),
      CHECK ((state = 'complete' AND result_pubkey IS NOT NULL AND subject_id IS NOT NULL) OR state != 'complete')
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS protected_minor_projection_jobs (
      subject_id TEXT PRIMARY KEY,
      pubkey TEXT NOT NULL,
      reason TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'complete')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (subject_id) REFERENCES protected_minor_subjects(subject_id)
    )
  `).run();

  // When keycast last refused this job's set because the account has no login
  // credentials (#304). The job is settled, and retried once this is an hour old.
  try {
    await db.prepare(`ALTER TABLE protected_minor_projection_jobs ADD COLUMN unclaimed_at TEXT`).run();
  } catch (error) {
    if (!String(error).includes('duplicate column name')) throw error;
  }

  await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_protected_minor_active_subject_binding
    ON protected_minor_account_bindings(subject_id) WHERE unbound_at IS NULL`).run();
  await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_protected_minor_active_pubkey_binding
    ON protected_minor_account_bindings(pubkey) WHERE unbound_at IS NULL`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_protected_minor_binding_history
    ON protected_minor_account_bindings(subject_id, bound_at)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_protected_minor_operation_subject
    ON protected_minor_provisioning_operations(subject_id, created_at)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_protected_minor_projection_pending
    ON protected_minor_projection_jobs(state, created_at)`).run();

  // Before retention existed, clearing a subject deliberately kept its current
  // binding row but did not stamp an unbinding time. The clearance time is the
  // conservative lifecycle boundary for those legacy rows.
  await db.prepare(`UPDATE protected_minor_account_bindings SET unbound_at = (
      SELECT s.cleared_at FROM protected_minor_subjects s
      WHERE s.subject_id = protected_minor_account_bindings.subject_id)
    WHERE unbound_at IS NULL AND subject_id IN (
      SELECT subject_id FROM protected_minor_subjects WHERE classification_state = 'cleared')`).run();

  // Keep clearance evidence with each case, on that case's existing retention
  // schedule, so deleting registry history cannot revive an old exclusion.
  try {
    await db.prepare(`ALTER TABLE age_review_cases ADD COLUMN discovery_clearance_recorded INTEGER NOT NULL DEFAULT 0 CHECK (discovery_clearance_recorded IN (0, 1))`).run();
  } catch (error) {
    if (!String(error).includes('duplicate column name')) throw error;
  }
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_protected_minor_pubkey_history
    ON protected_minor_account_bindings(pubkey)`).run();
  // Idempotent repair for retained clearances; a newer active lifecycle or a
  // later approval must never inherit an older clearance marker.
  await db.prepare(`UPDATE age_review_cases SET discovery_clearance_recorded = 1
    WHERE discovery_clearance_recorded = 0 AND state = 'cleared'
      AND EXISTS (SELECT 1 FROM protected_minor_account_bindings b
        JOIN protected_minor_subjects s ON s.subject_id = b.subject_id
        WHERE b.pubkey = age_review_cases.pubkey AND s.classification_state = 'cleared'
          AND julianday(s.cleared_at) >= julianday(age_review_cases.updated_at))
      AND NOT EXISTS (SELECT 1 FROM protected_minor_account_bindings b
        JOIN protected_minor_subjects s ON s.subject_id = b.subject_id
        WHERE b.pubkey = age_review_cases.pubkey AND s.classification_state = 'active')`).run();

  await db.prepare(`CREATE TABLE IF NOT EXISTS protected_minor_provisioning_tombstones (
    provisioning_operation_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('onboarding', 'replacement')),
    terminal_outcome TEXT NOT NULL CHECK (terminal_outcome IN ('complete', 'failed')),
    completed_at TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    result_digest TEXT,
    key_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`).run();

  await db.prepare(`CREATE TABLE IF NOT EXISTS retention_legal_holds (
    id TEXT PRIMARY KEY,
    record_type TEXT NOT NULL CHECK (record_type IN ('protected_subject', 'account_binding', 'provisioning_operation', 'projection_job', 'age_review_case')),
    record_key TEXT,
    disposal_stage TEXT NOT NULL DEFAULT 'all' CHECK (disposal_stage IN ('all', 'claim_link', 'redaction', 'compaction', 'deletion', 'consent_video')),
    authorized_role TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    review_at TEXT NOT NULL,
    expires_at TEXT,
    released_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_retention_holds_active
    ON retention_legal_holds(record_type, record_key, disposal_stage, starts_at, released_at, expires_at)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS retention_alert_state (
    alert_type TEXT PRIMARY KEY,
    last_alerted_at TEXT NOT NULL
  )`).run();

  // When the watcher first saw each report (#324). Keep in sync with migration 0020.
  await db.prepare(`CREATE TABLE IF NOT EXISTS report_arrivals (
    report_id TEXT PRIMARY KEY,
    first_seen_at INTEGER NOT NULL
  )`).run();
  // When the listener finished running its handler on each report (#458; not
  // a moderator's handling), so one recorded but never processed is processed
  // again. Keep in sync with migration 0026.
  // Every report seen before the column existed counts as processed (history is
  // never re-run), so the column and its backfill land in one transaction: a
  // failed backfill leaves no column, and the next call tries both again,
  // instead of leaving history unstamped for the retry to re-run.
  // The same shape as the timed-suspension prompt column (PR #471): the
  // steady-state check is a read that starts no write. Only when it fails does
  // the schema (the PRAGMA statement form Cloudflare's D1 documents) decide:
  // column listed, read it again (a concurrent caller may have added it between
  // the two reads), so only a read that fails for another reason throws; column
  // missing, add it. A concurrent caller that added the column after the check
  // fails this batch on the duplicate ALTER; its copy stands, and this batch
  // rolls back with it.
  let processedColumnMissing = false;
  try {
    await db.prepare(`SELECT processed_at FROM report_arrivals LIMIT 0`).run();
  } catch {
    const { results: columns } = await db.prepare(`PRAGMA table_info(report_arrivals)`).all<{ name: string }>();
    if (columns.some(column => column.name === 'processed_at')) {
      // A concurrent caller may have added it between the two reads: read
      // again, and let a failure for another reason throw.
      await db.prepare(`SELECT processed_at FROM report_arrivals LIMIT 0`).run();
    } else {
      processedColumnMissing = true;
    }
  }
  if (processedColumnMissing) {
    try {
      await db.batch([
        db.prepare(`ALTER TABLE report_arrivals ADD COLUMN processed_at INTEGER`),
        // The retry's attempt count, last attempt and give-up alert (see retryUnprocessedReports).
        db.prepare(`ALTER TABLE report_arrivals ADD COLUMN retry_attempts INTEGER NOT NULL DEFAULT 0`),
        db.prepare(`ALTER TABLE report_arrivals ADD COLUMN retry_last_at INTEGER`),
        db.prepare(`ALTER TABLE report_arrivals ADD COLUMN retry_alerted_at INTEGER`),
        db.prepare(`UPDATE report_arrivals SET processed_at = first_seen_at WHERE processed_at IS NULL`),
      ]);
    } catch (upgradeError) {
      if (!String(upgradeError).includes('duplicate column name: processed_at')) throw upgradeError;
    }
  }
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_report_arrivals_unprocessed
    ON report_arrivals(retry_attempts, first_seen_at) WHERE processed_at IS NULL`).run();

  // Timed suspension records and their lift state machine. Keep in sync with migration 0021.
  await db.prepare(`CREATE TABLE IF NOT EXISTS timed_suspensions (
    pubkey TEXT PRIMARY KEY,
    ends_at TEXT,
    status TEXT NOT NULL CHECK (status IN ('active','lifting','keycast_pending','lifted','already_lifted','cancelled_unsuspend','cancelled_ban')),
    set_by TEXT, set_at TEXT NOT NULL,
    changed_by TEXT, changed_at TEXT,
    version INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT, last_attempt_at TEXT, last_alerted_at TEXT, claimed_at TEXT
  )`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_timed_suspensions_due ON timed_suspensions(status, ends_at)`).run();

  // Whether the person was told an end date. Keep in sync with migration 0023.
  try {
    await db.prepare(`ALTER TABLE timed_suspensions ADD COLUMN end_told INTEGER NOT NULL DEFAULT 0`).run();
  } catch (error) {
    if (!String(error).includes('duplicate column name')) throw error;
  }

  // What the moderator told the person when suspending them. Its own table because several reads
  // select every column of moderation_decisions, the Zendesk sidebar's included, and only the
  // account's own history should show the note. Retention deletes the note after a year. Keep in
  // sync with migration 0027.
  await db.prepare(`CREATE TABLE IF NOT EXISTS suspension_messages (
    decision_id INTEGER PRIMARY KEY REFERENCES moderation_decisions(id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    qualifier TEXT,
    ban_warning INTEGER NOT NULL DEFAULT 0,
    note TEXT
  )`).run();

  // The log of messages sent to a person about their account. The state CHECK already lists
  // 'waiting', 'sending' and 'cancelled' for a later change that sends after a delay, because
  // SQLite cannot alter a CHECK without rebuilding the table; this version writes only 'sent',
  // 'failed' and 'unconfirmed'. Keep in sync with migration 0029.
  await db.prepare(`CREATE TABLE IF NOT EXISTS account_notices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pubkey TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('ACCOUNT_SUSPENDED','ACCOUNT_SUSPENSION_CHANGED','ACCOUNT_RESTORED','ACCOUNT_BANNED')),
    source TEXT NOT NULL CHECK (source IN ('moderator','timer')),
    decision_id INTEGER REFERENCES moderation_decisions(id) ON DELETE SET NULL,
    state TEXT NOT NULL CHECK (state IN ('waiting','sending','sent','failed','unconfirmed','cancelled')),
    created_at TEXT NOT NULL,
    state_at TEXT NOT NULL
  )`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_account_notices_pubkey_created ON account_notices (pubkey, created_at)`).run();

  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_today_notice_failures ON account_notices(julianday(created_at))
    WHERE state IN ('failed','unconfirmed')`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_today_decision_action ON moderation_decisions(action, target_type, target_id)`).run();

  // The relay suspension a lift targets, so the lift removes only that one. Keep in sync with migration 0024.
  try {
    await db.prepare(`ALTER TABLE timed_suspensions ADD COLUMN lift_suspended_at TEXT`).run();
  } catch (error) {
    if (!String(error).includes('duplicate column name')) throw error;
  }

  // When the timer sent a conditional lift for the stored target, and when it last prompted a
  // manual lift. Keep in sync with migration 0025 (same columns, same order, same copy).
  try {
    await db.prepare(`ALTER TABLE timed_suspensions ADD COLUMN lift_sent_at TEXT`).run();
  } catch (error) {
    if (!String(error).includes('duplicate column name')) throw error;
  }
  // Check for the column without starting a write transaction on an upgraded database, and without
  // reading error text to decide whether it is missing: every route behind ensureSchemaOnce fails if
  // this throws. The read below succeeds on every call once the column exists. Only when it fails
  // is the column list consulted (PRAGMA table_info, the statement form D1 documents as supported):
  // a missing column is added, and any other failure is raised as it was. The one error text still
  // matched is the duplicate-column swallow for a concurrent upgrade below, and it heals itself: if
  // that wording ever differed, only that call would throw, and the next call's read would find the
  // column the other worker added.
  let promptColumnMissing = false;
  try {
    await db.prepare(`SELECT last_prompted_at FROM timed_suspensions LIMIT 0`).run();
  } catch (probeError) {
    const { results: columns } = await db.prepare(`PRAGMA table_info(timed_suspensions)`).all<{ name: string }>();
    if (columns.some(column => column.name === 'last_prompted_at')) throw probeError;
    promptColumnMissing = true;
  }
  if (promptColumnMissing) {
    // Add and backfill in one transaction so a retry or concurrent caller sees both changes. A
    // concurrent caller that added the column after the check fails this batch on the duplicate
    // ALTER; its own copy then stands, and this batch's copy rolls back with it.
    try {
      await db.batch([
        db.prepare(`ALTER TABLE timed_suspensions ADD COLUMN last_prompted_at TEXT`),
        db.prepare(`UPDATE timed_suspensions SET last_prompted_at = last_alerted_at WHERE last_alerted_at IS NOT NULL`),
      ]);
    } catch (upgradeError) {
      if (!String(upgradeError).includes('duplicate column name: last_prompted_at')) throw upgradeError;
    }
  }

  // What became of the timer's restored message for a lift, and the Keycast status_version the lift
  // was based on. Keep in sync with migration 0028 (same columns, same order, same DDL).
  for (const column of [
    `restore_notice TEXT CHECK (restore_notice IS NULL OR restore_notice IN ('sending','sent','failed','unconfirmed','withheld'))`,
    'restore_notice_attempts INTEGER NOT NULL DEFAULT 0',
    'restore_notice_at TEXT',
    'restore_notice_alerted_at TEXT',
    'lift_keycast_version INTEGER',
  ]) {
    try {
      await db.prepare(`ALTER TABLE timed_suspensions ADD COLUMN ${column}`).run();
    } catch (error) {
      if (!String(error).includes('duplicate column name')) throw error;
    }
  }

  // Relay Manager's own copy of reports, plus resolution labels. Keep in sync with migration 0022.
  await db.prepare(`CREATE TABLE IF NOT EXISTS report_index (
    report_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    reporter_pubkey TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    event_json TEXT,
    source TEXT NOT NULL CHECK (source IN ('live','catchup','incremental','full','backfill')),
    indexed_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    hidden_reason TEXT CHECK (hidden_reason IS NULL OR hidden_reason IN
      ('reporter_banned','reporter_suspended','reporter_deactivated','reporter_divine_only','unknown')),
    erased_at INTEGER,
    erased_reason TEXT CHECK (erased_reason IS NULL OR erased_reason IN
      ('deleted','vanished','unknown_expired','handled_unknown'))
  )`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_report_index_created ON report_index(created_at, report_id)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_report_index_target ON report_index(target_type, target_id)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_report_index_live ON report_index(created_at, report_id) WHERE erased_at IS NULL`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS report_index_refs (
    ref_type TEXT NOT NULL CHECK (ref_type IN ('e','p')),
    ref_value TEXT NOT NULL,
    report_id TEXT NOT NULL,
    PRIMARY KEY (ref_type, ref_value, report_id)
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS report_index_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS resolution_labels (
    label_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    signer_pubkey TEXT NOT NULL,
    target_event TEXT,
    target_pubkey TEXT,
    status TEXT,
    event_json TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('publish','backfill','reconcile')),
    recorded_at INTEGER NOT NULL
  )`).run();
}
