-- Supporting indexes for the five-minute Today queries. Keep in sync with ensureSchema.
CREATE INDEX IF NOT EXISTS idx_today_notice_failures ON account_notices(julianday(created_at))
    WHERE state IN ('failed','unconfirmed');
CREATE INDEX IF NOT EXISTS idx_today_decision_action ON moderation_decisions(action, target_type, target_id);
