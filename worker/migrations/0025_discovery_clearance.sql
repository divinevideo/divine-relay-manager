-- Parity copy only: production schema and the retained-clearance repair are
-- applied by ensureSchema(). No retention period or identity is added.
ALTER TABLE age_review_cases ADD COLUMN discovery_clearance_recorded INTEGER NOT NULL DEFAULT 0
  CHECK (discovery_clearance_recorded IN (0, 1));
CREATE INDEX IF NOT EXISTS idx_protected_minor_pubkey_history ON protected_minor_account_bindings(pubkey);
