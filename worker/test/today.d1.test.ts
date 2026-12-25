import { Miniflare } from 'miniflare';
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { collectToday, readBrief, readToday } from '../src/today';
import { ensureSchema } from '../src/db';
import { ensureBulkJobsTable } from '../src/bulk-moderate';
import { ensureZendeskTable } from '../src/zendesk-sync';
import { metaStatement } from '../src/report-index';
import { acknowledgeTodayAlert, alertsForSnapshot, listTodayAlerts, tickTodayAlerts } from '../src/today-alerts';
import worker from '../src/index';
import { partialEnv } from '../src/test-helpers/partial-env';

const mf = new Miniflare({ modules: true, script: 'export default {}', compatibilityDate: '2024-12-01', d1Databases: ['DB'] });
let DB: D1Database;
beforeAll(async () => {
  DB = await mf.getD1Database('DB') as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => { await mf.dispose(); });

describe('scheduled briefing', () => {
  it('persists a partial snapshot, refuses old ticks, keeps the alarm separate and never sends by default', async () => {
    const now = Date.now();
    const outbound = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected send'));
    try {
      expect((await readBrief(DB, now)).stale).toBe(true);
      await collectToday({ DB, SLACK_WEBHOOK_URL: 'https://example.invalid/' },
        { status: { running: false, connected: false, deliberatelyStoppedAt: now }, quarantine: { count: 3, oldestAt: now } }, now);
      expect(outbound).not.toHaveBeenCalled();
      await collectToday({ DB }, null, now - 1);
      const brief = await readBrief(DB, now + 1);
      expect(brief).toMatchObject({ stale: false, watcher: 'stopped',
        metrics: { quarantine: { count: 3 }, reports: null, ageDue: { count: 0 } } });
      expect((await readBrief(DB, now + 13 * 60000)).stale).toBe(true);
      const incident = (await listTodayAlerts(DB)).find(row => row.signal === 'quarantine');
      expect(incident?.count).toBe(3);
      expect((await readToday({ DB }, now + 1)).alerts).toContainEqual(incident);
      // A failed alert pass must not offer the preceding tick's acknowledgment.
      await DB.prepare('UPDATE today_snapshot SET alerts_ready=0').run();
      expect((await readToday({ DB }, now + 2)).alerts).toBeNull();
      expect(await acknowledgeTodayAlert(DB, incident!.id, 'actor', now + 2)).toBe(false);
      // A duplicate collector cannot finish another run's interrupted delivery.
      await collectToday({ DB }, null, now, now + 2);
      expect((await readToday({ DB }, now + 2)).alerts).toBeNull();
      expect(await acknowledgeTodayAlert(DB, incident!.id, 'actor', now + 2)).toBe(false);
      await DB.prepare('UPDATE today_snapshot SET alerts_ready=1').run();
      expect(await acknowledgeTodayAlert(DB, incident!.id, 'actor', now + 13 * 60000)).toBe(false);
      expect(JSON.stringify(brief)).not.toContain(incident!.id);
      const env = partialEnv<Parameters<typeof worker.fetch>[1]>({ DB, ADMIN_API_KEY: 'human', ALLOWED_ORIGINS: '',
        MODERATOR_LOGIN_URL: 'https://login.example.invalid' });
      const ack = () => worker.fetch(new Request('https://example.invalid/api/today/ack?id=' + incident!.id, {
        method: 'POST', headers: { 'X-Admin-Key': 'human', 'X-Divine-Login-Token': 'test-login' },
      }), env, {} as ExecutionContext);
      outbound.mockImplementation(async () => Response.json({ result: 'ab'.repeat(32) }));
      const details = (lane: string) => worker.fetch(new Request('https://example.invalid/api/today/follow-ups?lane=' + lane, {
        headers: { 'X-Admin-Key': 'human', 'X-Divine-Login-Token': 'test-login' },
      }), env, {} as ExecutionContext);
      expect((await details('arbitrary')).status).toBe(400);
      expect(await (await details('timers')).json()).toEqual({ rows: [], more: false });
      expect((await ack()).status).toBe(200);
      expect((await ack()).status).toBe(409);
      expect((await readBrief(DB, now + 2)).metrics.quarantine?.count).toBe(3);
      expect((await DB.prepare('SELECT COUNT(*) AS n FROM moderation_decisions').first())?.n).toBe(0);
    } finally {
      outbound.mockRestore();
    }
  });

  it('keeps incidents open until catch-up completes and never pages solely for a planned stop', async () => {
    await ensureBulkJobsTable(DB);
    await ensureZendeskTable(DB);
    const now = Date.now() + 10000;
    await metaStatement(DB, 'watcher_last_alive_at', Math.floor(now / 1000)).run();
    const quarantine = { count: 0, oldestAt: null };
    const status = { running: true, connected: true };
    await tickTodayAlerts({ DB }, { urgent: 1 }, now);
    await collectToday({ DB }, { status, quarantine, caughtUp: false }, now + 1, now + 1);
    expect((await readBrief(DB, now + 2)).metrics.reports).toBeNull();
    expect(await listTodayAlerts(DB)).toContainEqual(expect.objectContaining({ signal: 'urgent' }));
    const stoppedDuringRead = { running: false, connected: false, deliberatelyStoppedAt: now + 2 };
    await collectToday({ DB }, { status, quarantine, caughtUp: true,
      confirm: async () => ({ status: stoppedDuringRead, same: false }) }, now + 2, now + 2);
    const previous = await readBrief(DB, now + 2);
    expect(previous.watcher).toBe('stopped');
    expect(previous.metrics.urgent).toBeNull();
    expect(await listTodayAlerts(DB)).toContainEqual(expect.objectContaining({ signal: 'urgent' }));
    // A slow catch-up can span several healthy heartbeats. It must not
    // invalidate the next read or make earlier observations look newer.
    const readAt = now + 90_000;
    await metaStatement(DB, 'watcher_last_alive_at', Math.floor(readAt / 1000)).run();
    await collectToday({ DB }, { status, quarantine, caughtUp: true,
      confirm: async () => ({ status, same: true }) }, now + 3, readAt);
    const fresh = await readBrief(DB, readAt);
    expect(fresh.checkedAt).toBe(now + 3);
    expect(fresh.metrics.reports?.count).toBe(0);
    // A scheduler pass finished between the two steps of an admin read.
    expect(await alertsForSnapshot(DB, previous.checkedAt!)).toBeNull();
    expect(await alertsForSnapshot(DB, fresh.checkedAt!)).toEqual([]);
    expect(await listTodayAlerts(DB)).toEqual([]);
    const stopped = { running: false, connected: false, deliberatelyStoppedAt: now };
    const env = { DB, TODAY_ALERTS_ENABLED: 'true', SLACK_WEBHOOK_URL: 'https://example.invalid/' };
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
    try {
      await collectToday(env, { status: stopped, quarantine }, now + 5, now + 5);
      expect((await readBrief(DB, now + 6)).metrics.sensitive).toBeNull();
      expect(send).not.toHaveBeenCalled();
      await collectToday(env, { status: stopped, quarantine: { count: 1, oldestAt: now } }, now + 7, now + 7);
      expect(send).toHaveBeenCalledTimes(1);
      expect(await listTodayAlerts(DB)).toEqual([expect.objectContaining({ signal: 'quarantine' })]);
      // Fail an incident transition after the inventory statement. Both
      // must roll back together so the old observation is still available.
      await DB.prepare(`CREATE TRIGGER fail_observation BEFORE UPDATE ON today_alerts
        WHEN NEW.signal='quarantine' BEGIN SELECT RAISE(ABORT, 'test'); END`).run();
      await expect(collectToday(env, { status: stopped, quarantine }, now + 8, now + 8)).rejects.toThrow();
      await DB.prepare('DROP TRIGGER fail_observation').run();
      expect((await readBrief(DB, now + 9)).metrics.quarantine?.count).toBe(1);
      // A stale zero cannot clear the prior incident, or send a reminder.
      await collectToday(env, { status: stopped, quarantine }, now + 8, now + 13 * 60_000);
      expect(await listTodayAlerts(DB)).toEqual([expect.objectContaining({ signal: 'quarantine' })]);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
    }
  });
});
