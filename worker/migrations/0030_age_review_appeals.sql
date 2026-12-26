-- Keep in sync with ensureSchema in src/db.ts. A non-null deadline marks an
-- open appeal. Undo resumes only a clock that the appeal itself paused.
ALTER TABLE age_review_cases ADD COLUMN appeal_deadline_at TEXT;
ALTER TABLE age_review_cases ADD COLUMN appeal_owns_pause INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS age_review_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id TEXT NOT NULL REFERENCES age_review_cases(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('appealed', 'note', 'undo')),
    actor TEXT NOT NULL,
    content TEXT,
    created_at TEXT NOT NULL
  );
CREATE INDEX IF NOT EXISTS idx_age_review_activity_case ON age_review_activity(case_id, id);
CREATE TRIGGER IF NOT EXISTS guard_open_age_appeal BEFORE UPDATE OF state, clock_paused ON age_review_cases
    WHEN NEW.appeal_deadline_at IS NOT NULL AND (NEW.clock_paused IS NOT 1 OR NEW.state IN ('cleared', 'denied_closed'))
    BEGIN SELECT RAISE(ABORT, 'open appeal requires a paused active case'); END;
CREATE TRIGGER IF NOT EXISTS redact_age_review_activity AFTER UPDATE OF redacted_at ON age_review_cases
    WHEN NEW.redacted_at IS NOT NULL
    BEGIN DELETE FROM age_review_activity WHERE case_id = NEW.id; END;
