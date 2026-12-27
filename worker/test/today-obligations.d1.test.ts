import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureBulkJobsTable } from '../src/bulk-moderate';
import { ensureSchema } from '../src/db';
import { collectToday } from '../src/today';
import { listTodayAlerts } from '../src/today-alerts';
import { readFollowUps, readObligations } from '../src/today-obligations';
import { ensureZendeskTable } from '../src/zendesk-sync';

const now = Date.parse('2026-07-08T12:00:00Z');
const empty = { count: 0, oldestAt: null };
let mf: Miniflare;
let db: D1Database;

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01',
    d1Databases: ['DB', 'PARTIAL'],
  });
  db = await mf.getD1Database('DB') as unknown as D1Database;
  await ensureSchema(db);
  await ensureBulkJobsTable(db);
  await ensureZendeskTable(db);
});
afterAll(async () => { await mf?.dispose(); });

describe('Today follow-up inventory', () => {
  it('keeps unreadable sources unknown without creating tables or losing a real zero', async () => {
    const partial = await mf.getD1Database('PARTIAL') as unknown as D1Database;
    await partial.prepare('CREATE TABLE zendesk_tickets (status TEXT, created_at TEXT)').run();
    await partial.prepare('CREATE TABLE age_review_cases (state TEXT, created_at TEXT)').run();
    expect(await readObligations(partial, now)).toEqual({
      ageReview: empty, ageDue: null, privateHandoffs: null, timers: null,
      notices: null, bulkJobs: null, tickets: empty,
    });
    expect(await partial.prepare("SELECT count(*) FROM sqlite_master WHERE name='bulk_jobs'").first('count(*)')).toBe(0);
  });

  it('keeps an age alert open when an appeal pauses an already due response', async () => {
    // collectToday rejects stale scheduler passes, so date this case relative to the actual tick.
    const tick = Date.now();
    const at = new Date(tick).toISOString();
    const deadline = new Date(tick + 3600000).toISOString();
    await db.prepare(`INSERT INTO age_review_cases (id, pubkey, state, clock_paused, deadline_at, created_at)
      VALUES ('appeal','appeal','restricted_pending_user_response',0,?,?)`).bind(deadline, at).run();
    const due = async (time: number) => {
      await collectToday({ DB: db }, null, time, time);
      return (await listTodayAlerts(db)).find(alert => alert.signal === 'ageDue');
    };
    try {
      const initial = await due(tick);
      expect(initial?.count).toBe(1);
      await db.prepare(`UPDATE age_review_cases SET clock_paused=1, clock_paused_at=?,
        remaining_days_when_paused=1, appeal_deadline_at=? WHERE id='appeal'`).bind(at, deadline).run();
      expect(await due(tick + 1)).toMatchObject({ count: 1, id: initial!.id });
      await db.prepare("UPDATE age_review_cases SET appeal_deadline_at=NULL WHERE id='appeal'").run();
      expect(await due(tick + 2)).toBeUndefined();
    } finally {
      await db.prepare("DELETE FROM age_review_cases WHERE id='appeal'").run();
    }
  });

  it('distinguishes active cases from unpaused deadlines through 48 hours, including overdue follow-up', async () => {
    await db.prepare(`INSERT INTO age_review_cases (id, pubkey, state, clock_paused, deadline_at, created_at) VALUES
      ('a','a','cleared',0,'2026-06-01','2026-05-01'),
      ('b','b','denied_closed',0,'2026-06-01','2026-05-01'),
      ('c','c','needs_follow_up',0,'2026-07-07T16:00:00.123Z','2026-07-01 11:00:00'),
      ('d','d','restricted_pending_support_email',0,'2026-07-10T12:00:00Z','2026-07-02'),
      ('e','e','open_reported',0,'2026-07-10 12:00:01','2026-07-03'),
      ('f','f','submitted_for_review',1,'2026-06-30','2026-06-29'),
      ('g','g','open_reported',0,NULL,'2026-07-04')`).run();
    const { ageReview, ageDue } = await readObligations(db, now);
    expect(ageReview).toEqual({ count: 5, oldestAt: Date.parse('2026-06-29T00:00:00Z') });
    expect(ageDue).toEqual({ count: 2, oldestAt: Date.parse('2026-07-07T16:00:00.123Z') });
  });

  it('counts moderator appeal deadlines even when the response clock is paused', async () => {
    const before = (await readObligations(db, now)).ageDue!;
    await db.prepare(`INSERT INTO age_review_cases
      (id, pubkey, state, clock_paused, deadline_at, clock_paused_at, remaining_days_when_paused, appeal_deadline_at, created_at) VALUES
      ('pa','pa','restricted_pending_user_response',1,'2026-07-12','2026-07-02',10,'2026-07-06 03:00:00','2026-07-01'),
      ('pb','pb','restricted_pending_user_response',1,'2026-07-12','2026-07-02',10,'2026-07-10T12:00:00Z','2026-07-01'),
      ('pc','pc','needs_follow_up',0,'2026-07-03',NULL,NULL,'2026-07-10T12:00:01Z','2026-07-01'),
      ('pd','pd','cleared',0,NULL,NULL,NULL,'2026-07-03','2026-07-01')`).run();
    expect((await readObligations(db, now)).ageDue).toEqual({
      count: before.count + 2, oldestAt: Date.parse('2026-07-06T03:00:00Z'),
    });
  });

  it('flags unknown restricted clocks alongside known deadlines without inventing a due time', async () => {
    const before = (await readObligations(db, now)).ageDue!;
    await db.prepare(`INSERT INTO age_review_cases (id, pubkey, state, clock_paused, deadline_at, created_at) VALUES
      ('bad1','bad1','restricted_pending_user_response',0,NULL,'2026-07-01'),
      ('bad2','bad2','restricted_pending_support_email',0,'bad','2026-07-01'),
      ('bad3','bad3','restricted_pending_parental_consent',1,'2026-07-15','2026-07-01')`).run();
    expect((await readObligations(db, now)).ageDue).toEqual({ count: before.count + 3, oldestAt: before.oldestAt });
  });

  it('counts only unfinished, unredacted handoffs and locally open tickets, with no linked identity', async () => {
    await db.prepare(`INSERT INTO private_report_intake
      (report_id, reported_pubkey, reporter_pubkey, gift_wrap_id, report_type, has_excerpt,
       reported_at, first_received_at, outcome, completed_at, redacted_at) VALUES
      ('1','a','b','g','spam',0,'2026-07-01','2026-07-02',NULL,NULL,NULL),
      ('2','a','b','g','spam',0,'2026-07-01','2026-07-01','queued_in_coop','2026-07-01',NULL),
      ('3','a',NULL,NULL,'spam',0,'2025-07-01','2025-07-01',NULL,NULL,'2026-07-01')`).run();
    await db.prepare(`INSERT INTO zendesk_tickets (ticket_id, status, created_at) VALUES
      (1,'open','2026-07-02 08:00:00'), (2,'resolved','2026-06-01')`).run();
    const { privateHandoffs, tickets } = await readObligations(db, now);
    expect(privateHandoffs).toEqual({ count: 1, oldestAt: Date.parse('2026-07-02T00:00:00Z') });
    expect(tickets).toEqual({ count: 1, oldestAt: Date.parse('2026-07-02T08:00:00Z') });
  });

  it('includes due timers and unsettled lifts, excluding open-ended, future, cancelled and lifted timers', async () => {
    await db.prepare(`INSERT INTO timed_suspensions (pubkey, status, ends_at, set_at) VALUES
      ('a','active','2026-07-08T12:00:00Z','2026-07-01'),
      ('b','active','2026-07-08 12:00:01','2026-07-01'),
      ('c','active',NULL,'2026-07-01'),
      ('d','lifting','2026-07-08T08:00:00Z','2026-07-01'),
      ('e','keycast_pending','2026-07-07 09:00:00','2026-07-01'),
      ('f','cancelled_ban','2026-07-02','2026-07-01'),
      ('g','lifted','2026-07-02','2026-07-01')`).run();
    expect((await readObligations(db, now)).timers).toEqual({
      count: 3, oldestAt: Date.parse('2026-07-07T09:00:00Z'),
    });
  });

  it('keeps a refused login restoration visible after the relay lift and alert delivery', async () => {
    const count = async () => (await readObligations(db, now)).timers!.count;
    const before = await count();
    await db.prepare(`INSERT INTO timed_suspensions (pubkey, status, set_at)
      VALUES ('conflict', 'keycast_pending', '2026-07-01')`).run();
    expect(await count()).toBe(before + 1);
    await db.prepare(`UPDATE timed_suspensions SET status='lifted', last_error='test conflict',
      restore_notice='withheld' WHERE pubkey='conflict'`).run();
    expect(await count()).toBe(before + 1);
    const rows = (await readFollowUps(db, now, 'timers', 0)).rows;
    expect(rows).toContainEqual(expect.objectContaining({ pubkey: 'conflict', state: 'verify login restoration' }));
    await db.prepare("UPDATE timed_suspensions SET last_alerted_at='2026-07-08' WHERE pubkey='conflict'").run();
    expect(await count()).toBe(before + 1);
    await db.prepare("UPDATE timed_suspensions SET last_error=NULL WHERE pubkey='conflict'").run();
    expect(await count()).toBe(before);
  });

  it('bounds notice failures and terminal job issues to seven days, without healing stale jobs on read', async () => {
    await db.prepare(`INSERT INTO account_notices (pubkey, kind, source, state, created_at, state_at) VALUES
      ('a','ACCOUNT_RESTORED','timer','failed','2026-07-01 12:00:00','2026-07-01'),
      ('a','ACCOUNT_RESTORED','timer','unconfirmed','2026-07-03','2026-07-03'),
      ('a','ACCOUNT_RESTORED','timer','sent','2026-07-03','2026-07-03'),
      ('a','ACCOUNT_RESTORED','timer','failed','2026-07-01T11:59:59Z','2026-07-01')`).run();
    await db.prepare(`INSERT INTO bulk_jobs (job_id, pubkey, action, status, created_at, updated_at, failures, failures_dropped) VALUES
      ('a','p','hide','failed','2026-06-01','2026-07-08','[]',0),
      ('b','p','hide','done','2026-06-01','2026-07-07','["warning"]',0),
      ('c','p','hide','done','2026-06-01','2026-07-07','[]',1),
      ('d','p','hide','done','2026-06-01','2026-07-07','[]',0),
      ('e','p','hide','failed','2026-06-01','2026-07-01T11:59:59Z','[]',0),
      ('f','p','hide','running','2026-06-01','2026-07-08T11:30:00Z','[]',0),
      ('g','p','hide','running','2026-06-01','2026-07-08T11:29:59Z','[]',0),
      ('h','p','hide','pending','2026-06-01','2026-06-10','[]',0)`).run();
    const { notices, bulkJobs } = await readObligations(db, now);
    const page = await readFollowUps(db, now, 'bulkJobs', 0);
    expect(page.rows.map(row => row.ref)).toEqual(['h', 'b', 'c', 'a', 'g']);
    expect(JSON.stringify(page)).not.toContain('warning');
    expect((await readFollowUps(db, now, 'bulkJobs', 4)).rows).toHaveLength(1);
    expect((await readFollowUps(db, now, 'notices', 0)).rows).toHaveLength(2);
    expect(notices).toEqual({ count: 2, oldestAt: Date.parse('2026-07-01T12:00:00Z') });
    expect(bulkJobs).toEqual({ count: 5, oldestAt: Date.parse('2026-06-10T00:00:00Z') });
    expect(await db.prepare("SELECT status FROM bulk_jobs WHERE job_id='h'").first('status')).toBe('pending');
    await db.prepare(`INSERT INTO timed_suspensions
      (pubkey, status, set_at, restore_notice, restore_notice_at, restore_notice_attempts) VALUES
      ('missed','lifted','2026-07-01','failed','2026-07-06',1),
      ('recent','lifted','2026-07-01','failed','2026-07-08T11:00:00Z',1),
      ('sent','lifted','2026-07-01','sent','2026-07-06',1)`).run();
    expect((await readObligations(db, now)).notices?.count).toBe(3);
    const page2 = await readFollowUps(db, now, 'notices', 0);
    expect(page2.rows).toContainEqual(expect.objectContaining({ pubkey: 'missed', state: 'failed' }));
  });
});
