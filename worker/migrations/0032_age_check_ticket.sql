-- A possible reply must never become a parent ticket or receive case updates.
ALTER TABLE age_review_cases ADD COLUMN age_check_ticket_id INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS idx_age_check_ticket ON age_review_cases(age_check_ticket_id);
