-- When the listener finished running its handler on each report it saw (auto-hide and
-- age-review intake), so a report recorded but never processed (the listener was evicted in
-- between) is processed again. Not a moderator's handling. NULL until processed. Reports already
-- seen are marked processed at their arrival: history is not re-run. The retry counts its
-- attempts (retry_attempts, retry_last_at) so a report that keeps failing waits its turn and
-- is given up after a few tries, with one alert (retry_alerted_at). Keep in sync with
-- ensureSchema() in src/db.ts.
ALTER TABLE report_arrivals ADD COLUMN processed_at INTEGER;
ALTER TABLE report_arrivals ADD COLUMN retry_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE report_arrivals ADD COLUMN retry_last_at INTEGER;
ALTER TABLE report_arrivals ADD COLUMN retry_alerted_at INTEGER;
UPDATE report_arrivals SET processed_at = first_seen_at WHERE processed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_report_arrivals_unprocessed ON report_arrivals(retry_attempts, first_seen_at) WHERE processed_at IS NULL;
