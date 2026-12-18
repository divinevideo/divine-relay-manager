-- The log of messages sent to a person about their account: one row per message, with whether it
-- went out and when. kind is what the message was about; source is who triggered it (a moderator's
-- action, or the suspension timer). state: 'sent' (moderation-service confirmed it), 'failed'
-- (certainly not sent) or 'unconfirmed' (it may or may not have gone out: a timeout, a network
-- error, an unexpected answer). 'waiting', 'sending' and 'cancelled' are for a later change that
-- sends after a delay; they are listed now because SQLite cannot alter a CHECK without rebuilding
-- the table. decision_id is the moderation decision behind the message, NULL where none is known.
-- created_at and state_at are ISO-8601 UTC strings bound from code.
-- Keep in sync with ensureSchema() in src/db.ts.
CREATE TABLE IF NOT EXISTS account_notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pubkey TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ACCOUNT_SUSPENDED','ACCOUNT_SUSPENSION_CHANGED','ACCOUNT_RESTORED','ACCOUNT_BANNED')),
  source TEXT NOT NULL CHECK (source IN ('moderator','timer')),
  decision_id INTEGER REFERENCES moderation_decisions(id) ON DELETE SET NULL,
  state TEXT NOT NULL CHECK (state IN ('waiting','sending','sent','failed','unconfirmed','cancelled')),
  created_at TEXT NOT NULL,
  state_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_account_notices_pubkey_created ON account_notices (pubkey, created_at);
