-- Timed suspensions: what became of the "your account is restored" message the timer sends after
-- a lift. restore_notice: NULL (none attempted for this lift), 'sending' (claimed, outcome not yet
-- written: a crash leaves it here, and it is treated as unconfirmed once stale), 'sent'
-- (moderation-service confirmed it), 'failed' (certainly not sent), 'unconfirmed' (it may or may
-- not have gone out: a timeout, a network error, an unexpected answer) or 'withheld' (the resend's
-- re-check found the account banned, suspended again or under age review, so it was not resent).
-- restore_notice_attempts: send requests made for this lift (the first, plus at most one resend).
-- restore_notice_at: when the latest 'sending' claim was made. restore_notice_alerted_at: when a
-- person was told the message needs a hand send.
-- lift_keycast_version: Keycast's status_version as read by the tick whose relay lift this is, so a
-- later retry of the Keycast step is refused if anything else changed the account there since. NULL
-- when Keycast returned none, and on rows from before this column.
-- All five reset with the other lift columns when a moderator re-suspends or starts a new period.
-- Keep in sync with ensureSchema() in src/db.ts.
ALTER TABLE timed_suspensions ADD COLUMN restore_notice TEXT CHECK (restore_notice IS NULL OR restore_notice IN ('sending','sent','failed','unconfirmed','withheld'));
ALTER TABLE timed_suspensions ADD COLUMN restore_notice_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE timed_suspensions ADD COLUMN restore_notice_at TEXT;
ALTER TABLE timed_suspensions ADD COLUMN restore_notice_alerted_at TEXT;
ALTER TABLE timed_suspensions ADD COLUMN lift_keycast_version INTEGER;
