// Test-only: an account's own Greenlight application, as the retired start
// route stored it before 2026-12-15. New applications are refused with 410, but
// cases opened before then are still in D1 and still go through moderation.
// Not imported by the worker itself.
export async function seedGreenlightApplication(db: D1Database, pubkey: string, id: string = crypto.randomUUID()): Promise<string> {
  await db.prepare(`INSERT INTO age_review_cases
    (id, pubkey, suspected_age_band, state, allowed_resolution, created_via, greenlight_requested_at)
    VALUES (?, ?, 'age_13_15', 'open_reported', 'parent_video_or_email', 'greenlight_application', datetime('now'))`)
    .bind(id, pubkey).run();
  return id;
}
