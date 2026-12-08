-- What the moderator told the person when suspending them, one row per suspend_user decision that
-- came with a message. Not columns on moderation_decisions: several reads select every column of
-- it, the Zendesk sidebar's included, and only the account's own history should show the note.
-- Retention deletes the note after a year. Keep in sync with ensureSchema() in src/db.ts.
CREATE TABLE IF NOT EXISTS suspension_messages (
  decision_id INTEGER PRIMARY KEY REFERENCES moderation_decisions(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  qualifier TEXT,
  ban_warning INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
