-- When the listener finished running its handler on each report it saw (auto-hide and
-- age-review intake), so a report recorded but never processed (the listener was evicted in
-- between) is processed again. Not a moderator's handling. NULL until processed. Reports already
-- seen are marked processed at their arrival: history is not re-run. Keep in sync with
-- ensureSchema() in src/db.ts.
ALTER TABLE report_arrivals ADD COLUMN processed_at INTEGER;
UPDATE report_arrivals SET processed_at = first_seen_at WHERE processed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_report_arrivals_unprocessed ON report_arrivals(first_seen_at) WHERE processed_at IS NULL;
