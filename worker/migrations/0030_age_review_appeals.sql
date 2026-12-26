-- Keep in sync with ensureSchema in src/db.ts. A non-null deadline marks an
-- open appeal. Undo resumes only a clock that the appeal itself paused.
ALTER TABLE age_review_cases ADD COLUMN appeal_deadline_at TEXT;
ALTER TABLE age_review_cases ADD COLUMN appeal_pause_from TEXT;
ALTER TABLE age_review_cases ADD COLUMN pending_notice_deadline TEXT;
ALTER TABLE age_review_cases ADD COLUMN alert_claimed_at TEXT;
CREATE TABLE IF NOT EXISTS age_review_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id TEXT NOT NULL REFERENCES age_review_cases(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('appealed', 'note', 'undo')),
    undo_version INTEGER,
    actor TEXT NOT NULL,
    content TEXT,
    created_at TEXT NOT NULL
  );
CREATE INDEX IF NOT EXISTS idx_age_review_activity_case ON age_review_activity(case_id, id);
-- During rollback an older Worker cannot carry the appeal pause across a
-- state change. Allow parent contact and submission to take their own pause.
-- Only an appeal-aware writer may carry or explicitly release ownership.
CREATE TRIGGER IF NOT EXISTS guard_open_age_appeal BEFORE UPDATE OF state, clock_paused ON age_review_cases
    WHEN NEW.appeal_deadline_at IS NOT NULL AND (
      NEW.clock_paused IS NOT 1 OR NEW.state IN ('cleared', 'denied_closed')
      OR (OLD.appeal_pause_from IS NOT NULL AND OLD.appeal_pause_from <> OLD.state
        AND NEW.appeal_pause_from = NEW.state)
      OR (OLD.appeal_pause_from = OLD.state AND NEW.state <> OLD.state
        AND NEW.appeal_pause_from = OLD.state
        AND NEW.state <> 'submitted_for_review'
        AND NOT (OLD.state = 'restricted_pending_user_response'
          AND NEW.state = 'restricted_pending_support_email' AND NEW.parent_contact_email IS NOT NULL)))
    BEGIN SELECT RAISE(ABORT, 'open appeal requires a paused active case'); END;
CREATE TRIGGER IF NOT EXISTS redact_age_review_activity AFTER UPDATE OF redacted_at ON age_review_cases
    WHEN NEW.redacted_at IS NOT NULL
    BEGIN DELETE FROM age_review_activity WHERE case_id = NEW.id; END;

-- Durable, per-appeal delivery. Disconnect the case when resolving so a new
-- appeal cannot overwrite a pending resolution for the previous one.
CREATE TABLE IF NOT EXISTS age_review_appeal_queue (
    key TEXT PRIMARY KEY,
    case_id TEXT UNIQUE REFERENCES age_review_cases(id) ON DELETE CASCADE,
    deadline TEXT,
    observed_at TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT 'today',
    retry_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
CREATE TRIGGER IF NOT EXISTS queue_age_appeal AFTER UPDATE OF appeal_deadline_at ON age_review_cases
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
    END;
