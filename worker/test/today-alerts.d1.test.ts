// Real D1 claims and acknowledgments. No real alert destinations.
import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { acknowledgeTodayAlert, listTodayAlerts, tickTodayAlerts } from '../src/today-alerts';

const primary = 'https://primary.invalid/test-secret';
const backup = 'https://backup.invalid/test-secret';
const minute = 60_000;
const now = Date.parse('2026-12-24T12:00Z');
const actor = 'ab'.repeat(32);
const send = vi.fn<typeof fetch>();
const ok = () => new Response('ok');
let mf: Miniflare;
let db: D1Database;
const env = () => ({ DB: db, SLACK_WEBHOOK_URL: primary, TODAY_BACKUP_WEBHOOK_URL: backup, ENVIRONMENT: 'production' });

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01',
    d1Databases: ['DB'],
  });
  db = await mf.getD1Database('DB') as unknown as D1Database;
});
beforeEach(async () => {
  await db.prepare('DROP TABLE IF EXISTS today_alerts').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS today_snapshot (singleton INTEGER PRIMARY KEY, checked_at INTEGER, alerts_ready INTEGER)').run();
  await db.prepare('INSERT OR REPLACE INTO today_snapshot VALUES (1, ?, 1)').bind(now).run();
  vi.stubGlobal('fetch', send.mockReset().mockImplementation(async () => ok()));
});
afterEach(() => { vi.unstubAllGlobals(); });
afterAll(async () => { await mf?.dispose(); });

describe('Today escalation', () => {
  it('persists before posting, groups signals, sends only safe counts and escalates after 15 minutes', async () => {
    send.mockImplementationOnce(async () => {
      expect(await listTodayAlerts(db)).toHaveLength(2);
      return ok();
    });
    await tickTodayAlerts({ ...env(), ENVIRONMENT: 'private-context' }, { ageDue: 3, sensitive: 1, 'user-text': 1, timers: -1 }, now);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, options] = send.mock.calls[0];
    expect(url).toBe(primary);
    expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(options?.signal).toBeDefined();
    expect(String(options?.body)).toContain('2');
    expect(String(options?.body)).not.toMatch(/sensitive|ageDue|user-text|private-context|test-secret|https:/);
    const initial = await listTodayAlerts(db);
    expect(initial).toHaveLength(2);
    expect(initial).toContainEqual(expect.objectContaining({ signal: 'ageDue', count: 3, openedAt: now, primary: 'sent', backup: 'pending' }));
    await tickTodayAlerts(env(), { ageDue: null, sensitive: 1 }, now + 14 * minute);
    expect(send).toHaveBeenCalledTimes(1);
    await tickTodayAlerts(env(), { ageDue: null, sensitive: 0 }, now + 15 * minute);
    expect(send.mock.calls.map(([url]) => url)).toEqual([primary, backup]);
    expect(await listTodayAlerts(db)).toEqual([expect.objectContaining({ signal: 'ageDue', count: 3, backup: 'sent' })]);
    await tickTodayAlerts(env(), {}, now + 20 * minute);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('escalates on removing the primary without losing the original delivery', async () => {
    await tickTodayAlerts(env(), { urgent: 1 }, now);
    await tickTodayAlerts({ ...env(), SLACK_WEBHOOK_URL: undefined }, { urgent: 1 }, now + 5 * minute);
    expect(send.mock.calls.map(([url]) => url)).toEqual([primary, backup]);
    expect(await listTodayAlerts(db)).toContainEqual(expect.objectContaining({ primary: 'sent', backup: 'sent' }));
  });

  it('reminds each channel after four hours of silence and stops on acknowledgment', async () => {
    await tickTodayAlerts(env(), { urgent: 1 }, now);
    await tickTodayAlerts(env(), { urgent: 1 }, now + 15 * minute);
    const [first] = await listTodayAlerts(db);
    await tickTodayAlerts(env(), { urgent: 1 }, now + 239 * minute);
    expect(send.mock.calls.map(([url]) => url)).toEqual([primary, backup]);
    await tickTodayAlerts(env(), { urgent: 1 }, now + 240 * minute);
    await tickTodayAlerts(env(), { urgent: 1 }, now + 255 * minute);
    expect(send.mock.calls.map(([url]) => url)).toEqual([primary, backup, primary, backup]);
    await db.prepare('UPDATE today_snapshot SET checked_at=?').bind(now + 255 * minute).run();
    expect(await acknowledgeTodayAlert(db, first.id, actor, now + 256 * minute)).toBe(true);
    await tickTodayAlerts(env(), { urgent: 1 }, now + 490 * minute);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('acknowledges a single generation without closing it or returning moderator details', async () => {
    expect(await listTodayAlerts(db)).toEqual([]);
    await tickTodayAlerts(env(), { watcher: 2 }, now);
    const [first] = await listTodayAlerts(db);
    expect(await acknowledgeTodayAlert(db, first.id, actor, now + 1)).toBe(true);
    expect(await acknowledgeTodayAlert(db, first.id, actor, now + 2)).toBe(false);
    await tickTodayAlerts(env(), { watcher: 1 }, now + 20 * minute);
    const rows = await listTodayAlerts(db);
    expect(rows).toEqual([{ ...first, acknowledgedAt: now + 1, count: 1 }]);
    expect(JSON.stringify(rows)).not.toContain(actor);
    expect(send).toHaveBeenCalledTimes(1);
    await tickTodayAlerts(env(), { watcher: 2 }, now + 21 * minute);
    const [next] = await listTodayAlerts(db);
    expect(next.acknowledgedAt).toBeNull();
    expect(next.id).not.toBe(first.id);
    expect(await acknowledgeTodayAlert(db, first.id, actor, now + 22 * minute)).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    await tickTodayAlerts(env(), { watcher: 0 }, now + 30 * minute);
    await tickTodayAlerts(env(), { watcher: 1 }, now + 29 * minute);
    expect(await listTodayAlerts(db)).toEqual([]);
    expect(await acknowledgeTodayAlert(db, next.id, actor, now + 30 * minute)).toBe(false);
    await tickTodayAlerts(env(), { watcher: 1 }, now + 31 * minute);
    expect((await listTodayAlerts(db))[0].id).not.toBe(next.id);
  });

  it('re-arms persistent counts after four hours even if replacement cases leave the total unchanged', async () => {
    await tickTodayAlerts(env(), { sensitive: 1 }, now);
    const [first] = await listTodayAlerts(db);
    await acknowledgeTodayAlert(db, first.id, actor, now + minute);
    await tickTodayAlerts(env(), { sensitive: 1 }, now + 240 * minute);
    expect(send).toHaveBeenCalledTimes(1);
    await tickTodayAlerts(env(), { sensitive: 1 }, now + 241 * minute);
    expect(send).toHaveBeenCalledTimes(2);
    expect((await listTodayAlerts(db))[0].acknowledgedAt).toBeNull();
  });

  it('makes missing destinations visible and delivers after configuration recovers', async () => {
    await tickTodayAlerts({ DB: db }, { coverage: 1 }, now);
    expect(send).not.toHaveBeenCalled();
    expect(await listTodayAlerts(db)).toEqual([expect.objectContaining({ primary: 'unconfigured', backup: 'unconfigured' })]);
    await tickTodayAlerts({ DB: db, TODAY_BACKUP_WEBHOOK_URL: backup }, { coverage: 1 }, now + 5 * minute);
    expect(send.mock.calls.map(([url]) => url)).toEqual([backup]);
    expect((await listTodayAlerts(db))[0].backup).toBe('sent');
  });

  it('remembers immediate backup delivery when a primary retry succeeds after interruption', async () => {
    await tickTodayAlerts(env(), {}, now - 1);
    await db.prepare(`CREATE TRIGGER interrupt_backup BEFORE UPDATE OF backup_state ON today_alerts
      WHEN OLD.primary_state='failed' AND NEW.backup_attempt > 0 BEGIN SELECT RAISE(ABORT, 'test'); END`).run();
    send.mockResolvedValueOnce(new Response('failed', { status: 503 }));
    await expect(tickTodayAlerts(env(), { urgent: 1 }, now)).rejects.toThrow();
    expect(send.mock.calls.map(([url]) => url)).toEqual([primary]);
    await db.prepare('DROP TRIGGER interrupt_backup').run();
    await tickTodayAlerts(env(), { urgent: 1 }, now + 5 * minute);
    expect(send.mock.calls.map(([url]) => url)).toEqual([primary, primary, backup]);
    expect((await listTodayAlerts(db))[0]).toMatchObject({ primary: 'sent', backup: 'sent' });
  });

  it('immediately tries the backup on a failed primary, then retries only failed destinations', async () => {
    send.mockResolvedValueOnce(new Response(null, { status: 503 })).mockRejectedValueOnce(new Error('private-error'));
    await tickTodayAlerts(env(), { privateHandoffs: 3 }, now);
    expect(await listTodayAlerts(db)).toEqual([expect.objectContaining({ primary: 'failed', backup: 'failed' })]);
    await tickTodayAlerts(env(), { privateHandoffs: null }, now + minute);
    expect(send).toHaveBeenCalledTimes(2);
    await tickTodayAlerts(env(), { privateHandoffs: 3 }, now + 5 * minute);
    expect(send.mock.calls.map(([url]) => url)).toEqual([primary, backup, primary, backup]);
    expect(await listTodayAlerts(db)).toEqual([expect.objectContaining({ primary: 'sent', backup: 'sent' })]);
  });

  it('claims a batch only once across concurrent ticks and does not postpone escalation on increases', async () => {
    await Promise.all([1, 2].map(() => tickTodayAlerts(env(), { timers: 1, quarantine: 1 }, now)));
    expect(send).toHaveBeenCalledTimes(1);
    await tickTodayAlerts(env(), { timers: 2, quarantine: 0 }, now + 10 * minute);
    await Promise.all([1, 2].map(() => tickTodayAlerts(env(), { timers: 2 }, now + 15 * minute)));
    expect(send.mock.calls.map(([url]) => url)).toEqual([primary, primary, backup]);
  });

  it('retains urgent incidents when a stale zero arrives after an unavailable read', async () => {
    expect(await acknowledgeTodayAlert(db, crypto.randomUUID(), actor, now)).toBe(false);
    await tickTodayAlerts(env(), { urgent: 1 }, now);
    await tickTodayAlerts(env(), { urgent: null }, now + 10 * minute);
    await tickTodayAlerts(env(), { urgent: 0 }, now + 5 * minute);
    expect(await listTodayAlerts(db)).toEqual([expect.objectContaining({ signal: 'urgent', count: 1 })]);
  });

  it('ignores the result of a superseded send and does not page the backup after acknowledgment', async () => {
    send.mockImplementationOnce(async () => {
      await tickTodayAlerts(env(), { sensitive: 2 }, now + minute);
      const [latest] = await listTodayAlerts(db);
      await acknowledgeTodayAlert(db, latest.id, actor, now + minute + 1);
      return new Response(null, { status: 502 });
    });
    await tickTodayAlerts(env(), { sensitive: 1 }, now);
    await tickTodayAlerts(env(), { sensitive: 2 }, now + 20 * minute);
    expect(send.mock.calls.map(([url]) => url)).toEqual([primary, primary]);
    expect(await listTodayAlerts(db)).toEqual([expect.objectContaining({ primary: 'sent', count: 2, acknowledgedAt: now + minute + 1 })]);
  });

  it('refreshes the backup status when a destination is added before the escalation deadline', async () => {
    await tickTodayAlerts({ DB: db, SLACK_WEBHOOK_URL: primary }, { timers: 1 }, now);
    expect((await listTodayAlerts(db))[0].backup).toBe('unconfigured');
    await tickTodayAlerts(env(), { timers: 1 }, now + 5 * minute);
    expect((await listTodayAlerts(db))[0].backup).toBe('pending');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
