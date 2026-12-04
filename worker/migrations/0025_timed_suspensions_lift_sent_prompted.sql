-- Timed suspensions: when the timer sent a conditional lift for the stored target
-- (lift_sent_at), so only a lift actually sent counts as an earlier lift of it; and when it
-- last asked a moderator to lift by hand while automatic lifting is off (last_prompted_at), so
-- that prompt is throttled apart from the failure alerts. NULL until set. The prompt used to be
-- throttled by last_alerted_at, so that value is copied over once: a row prompted in the last
-- 12 hours is not prompted again. Keep in sync with ensureSchema() in src/db.ts.
ALTER TABLE timed_suspensions ADD COLUMN lift_sent_at TEXT;
ALTER TABLE timed_suspensions ADD COLUMN last_prompted_at TEXT;
UPDATE timed_suspensions SET last_prompted_at = last_alerted_at WHERE last_alerted_at IS NOT NULL;
