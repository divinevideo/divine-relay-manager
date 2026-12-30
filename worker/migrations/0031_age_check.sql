-- Existing cases intentionally remain outside the queue.
ALTER TABLE age_review_cases ADD COLUMN age_check_status TEXT;
ALTER TABLE age_review_cases ADD COLUMN age_check_at TEXT;
CREATE INDEX IF NOT EXISTS idx_age_check_queue ON age_review_cases(age_check_status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_age_check_at ON age_review_cases(age_check_at);
