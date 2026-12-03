-- Whether the person was told an end date for this suspension, so that a later withdrawal of
-- the end date can be announced. Keep in sync with ensureSchema() in src/db.ts.
ALTER TABLE timed_suspensions ADD COLUMN end_told INTEGER NOT NULL DEFAULT 0;
