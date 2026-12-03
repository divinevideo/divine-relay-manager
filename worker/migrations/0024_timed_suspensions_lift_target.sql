-- Timed suspensions: the relay suspension the timer read and means to lift, so the lift
-- removes only that suspension. NULL until a lift records it. Keep in sync with ensureSchema()
-- in src/db.ts.
ALTER TABLE timed_suspensions ADD COLUMN lift_suspended_at TEXT;
