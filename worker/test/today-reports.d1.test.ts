import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensureSchema } from '../src/db';
import { indexReports, metaStatement, type SignedReport } from '../src/report-index';
import { readFollowUps } from '../src/today-obligations';
import { collectToday, readBrief } from '../src/today';
import { acknowledgeTodayAlert, listTodayAlerts } from '../src/today-alerts';
import { readTodayReports } from '../src/today-reports';

let mf: Miniflare;
let DB: D1Database;
const NOW = 1_900_000_000;
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const empty = { count: 0, oldestAt: null };
const unknown = { reports: null, urgent: null, sensitive: null, later: null };

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01', d1Databases: ['DB'],
  });
  DB = await mf.getD1Database('DB') as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => { await mf?.dispose(); });
beforeEach(async () => {
  await DB.batch(['moderation_decisions', 'report_arrivals', 'report_index', 'report_index_refs']
    .map(table => DB.prepare('DELETE FROM ' + table)));
  await metaStatement(DB, 'watcher_last_alive_at', NOW).run();
});

function report(id: number, tags: string[][], age: number, content = ''): SignedReport {
  return { id: id.toString(16).padStart(64, '0'), kind: 1984, created_at: NOW - age,
    tags, content, pubkey: 'e'.repeat(64), sig: 'f'.repeat(128) };
}

async function action(target: string, type: string, action: string, age: number) {
  await DB.prepare(`INSERT INTO moderation_decisions(target_id, target_type, action, created_at)
    VALUES (?, ?, ?, datetime(?, 'unixepoch'))`).bind(target, type, action, NOW - age).run();
}

const read = async () => (await readTodayReports({ DB }, NOW * 1000)).metrics;
const metric = (count: number, age: number) => ({ count, oldestAt: (NOW - age) * 1000 });

describe('Today indexed report candidates', () => {
  it('distinguishes an empty snapshot from missing or stale coverage', async () => {
    expect(await read()).toEqual({ reports: empty, urgent: empty, sensitive: empty, later: empty });
    expect((await readTodayReports({}, NOW * 1000)).metrics).toEqual(unknown);
    await metaStatement(DB, 'watcher_last_alive_at', NOW - 301).run();
    expect(await read()).toEqual(unknown);
    await DB.exec('DELETE FROM report_index_meta');
    expect(await read()).toEqual(unknown);
  });

  it('groups by target, dates new evidence by arrival and includes unhidden signals without exposing any data', async () => {
    const later = report(1, [['e', A]], 1000, 'sensitive fixture: CSAM');
    await indexReports(DB, [
      later, report(2, [['e', A.toUpperCase()]], 10),
      report(3, [['p', B], ['report', 'NS-underageUser']], 60),
      report(4, [['p', C]], 120),
      report(5, [['e', A], ['report', 'csam']], 90),
    ], 'live', NOW);
    await DB.prepare('INSERT INTO report_arrivals(report_id,first_seen_at) VALUES (?,?)').bind(later.id, NOW - 20).run();
    await action(A, 'event', 'dismissed', 20);
    await action(C, 'pubkey', 'dismissed', 40);
    expect(await read()).toEqual({
      reports: metric(2, 60), urgent: metric(2, 60), sensitive: metric(1, 20), later: metric(1, 20),
    });
  });

  it('closes a priority post only for a later dated author ban that still stands', async () => {
    await indexReports(DB, [
      report(1, [['e', A, 'credible_threats'], ['p', B.toUpperCase()]], 90),
      report(2, [['e', A], ['p', B]], 80),
    ], 'live', NOW);
    const inventory = () => readTodayReports({ DB }, NOW * 1000);
    await action(B, 'pubkey', 'suspend_user', 70);
    expect((await inventory()).page?.urgent).toBe(1);
    await action(B, 'pubkey', 'ban_user', 60);
    expect(await inventory()).toMatchObject({ page: { urgent: 0 }, metrics: { reports: empty, urgent: empty } });
    await action(B, 'pubkey', 'unban_user', 50);
    expect((await inventory()).page?.urgent).toBe(1);
    await action(B, 'pubkey', 'ban', 40);
    expect((await inventory()).page?.urgent).toBe(0);
    await action(B, 'pubkey', 'reopened', 30);
    expect((await inventory()).page?.urgent).toBe(1);
    await action(B, 'pubkey', 'ban_user', 20);
    await DB.prepare('INSERT INTO report_arrivals(report_id,first_seen_at) VALUES (?,?)')
      .bind(report(1, [], 0).id, NOW - 20).run();
    expect((await inventory()).metrics).toMatchObject({ urgent: metric(1, 20), later: metric(1, 20) });
  });

  it('requires a consistent post author and ignores automated or unrelated account actions', async () => {
    await indexReports(DB, [
      report(1, [['e', A, 'credible_threats'], ['p', B]], 90),
      report(2, [['e', A], ['p', C]], 80),
      report(3, [['e', B, 'NS-underageUser'], ['p', B]], 70),
      report(4, [['e', B]], 60),
      report(5, [['e', C, 'credible_threats'], ['p', C]], 50),
    ], 'live', NOW);
    await action(B, 'pubkey', 'ban_user', 30);
    await action(B, 'pubkey', 'age_review_cleared', 20);
    await action(C, 'pubkey', 'dismissed', 10);
    await action(C, 'pubkey', 'ban_user', 9);
    await DB.prepare("UPDATE moderation_decisions SET moderator_pubkey = 'auto' WHERE target_id = ? AND action = 'ban_user'").bind(C).run();
    expect((await read()).urgent).toEqual(metric(3, 90));
  });

  it.each(['age_review_restricted', 'age_review_cleared', 'age_review_denied'])(
    'uses %s for earlier underage reports only, respecting receipt time and reopen', async decision => {
      await indexReports(DB, [
        report(1, [['e', A], ['p', B], ['l', 'NS-underageUser', 'social.nos.ontology']], 100),
        report(2, [['p', B], ['report', 'NS-underageUser']], 90),
        report(3, [['e', C], ['p', B], ['report', 'csam']], 80),
      ], 'live', NOW);
      await action(B, 'pubkey', decision, 70);
      expect(await readTodayReports({ DB }, NOW * 1000)).toMatchObject({
        metrics: { urgent: metric(1, 80), reports: metric(1, 80), sensitive: metric(1, 80) },
        page: { urgent: 1, sensitive: 1 },
      });
      await DB.prepare('INSERT INTO report_arrivals(report_id,first_seen_at) VALUES (?,?)')
        .bind(report(1, [], 0).id, NOW - 70).run();
      expect((await read()).urgent?.count).toBe(2);
      await action(B.toUpperCase(), 'pubkey', 'reopened', 60);
      expect((await read()).urgent?.count).toBe(3);
    });

  it('keeps mixed sensitive and independent priority reasons after a post age decision', async () => {
    await indexReports(DB, [
      report(1, [['e', A], ['p', B], ['report', 'NS-underageUser']], 90, 'Reason: csam'),
      report(2, [['e', C, 'credible_threats'], ['p', B], ['report', 'NS-underageUser']], 80),
      report(3, [['e', B], ['p', B], ['report', 'NS-underageUser']], 70),
    ], 'live', NOW);
    await action(B.toUpperCase(), 'pubkey', 'age_review_denied', 60);
    expect(await readTodayReports({ DB }, NOW * 1000)).toMatchObject({ page: { urgent: 2, sensitive: 1 } });
  });

  it('keeps pending holds without a report, respects same-second state ordering, restores and reopens', async () => {
    await indexReports(DB, [report(1, [['e', A], ['report', 'csam']], 100)], 'live', NOW);
    await action(A, 'event', 'auto_hidden', 60);
    await action(A, 'event', 'auto_hide_restored', 60);
    await action(B, 'event', 'auto_hide_restore_failed', 40);
    expect((await read()).sensitive).toEqual(metric(1, 40));
    await action(A, 'event', 'reopened', 30);
    expect((await read()).sensitive).toEqual(metric(2, 100));
  });

  it('keeps an independent threat open after a hold restoration and exposes orphan holds only on inspection', async () => {
    await indexReports(DB, [report(1, [['e', A], ['report', 'csam']], 90),
      report(2, [['e', A, 'credible_threats']], 70)], 'live', NOW);
    await action(A, 'event', 'auto_hidden', 60);
    await action(B, 'event', 'auto_hidden', 50);
    const status = { running: true, connected: true };
    const check = { status, caughtUp: true, confirm: async () => ({ status, same: true }) };
    await collectToday({ DB }, check, NOW * 1000, NOW * 1000);
    const prior = (await listTodayAlerts(DB)).find(row => row.signal === 'urgent');
    expect(prior?.count).toBe(1);
    await action(A, 'event', 'auto_hide_restored', 40);
    expect(await read()).toMatchObject({ urgent: metric(1, 70), sensitive: metric(1, 50) });
    await collectToday({ DB }, check, NOW * 1000 + 1, NOW * 1000 + 1);
    expect(await listTodayAlerts(DB)).toContainEqual(prior);
    expect((await readFollowUps(DB, NOW * 1000, 'sensitive', 0)).rows)
      .toEqual([expect.objectContaining({ eventId: B, state: 'auto_hidden' })]);
  });

  it('keeps target-tag priority outside the separate sensitive switch and ignores automatic rows', async () => {
    await indexReports(DB, [report(1, [['e', A, 'csam']], 100), report(2, [], 90)], 'live', NOW);
    await DB.prepare(`INSERT INTO moderation_decisions(target_id, target_type, action, moderator_pubkey, created_at)
      VALUES (?, 'event', 'age_review_opened', 'auto', datetime(?, 'unixepoch'))`).bind(A, NOW).run();
    expect(await read()).toEqual({ reports: metric(2, 100), sensitive: empty, urgent: metric(1, 100), later: empty });
  });

  it('keeps unlinked signals in the manual queue without a permanent page', async () => {
    await indexReports(DB, [report(1, [['report','csam']], 32)], 'live', NOW);
    const status = { running: true, connected: true };
    const check = { status, caughtUp: true, confirm: async () => ({ status, same: true }) };
    const now = NOW * 1000 + 300;
    await collectToday({ DB }, check, now, now);
    expect(await read()).toMatchObject({ sensitive: metric(1, 32), urgent: metric(1, 32) });
    const pages = async () => (await listTodayAlerts(DB)).filter(a => ['urgent','sensitive'].includes(a.signal));
    expect(await pages()).toEqual([]);
    await indexReports(DB, [report(2, [['e', A], ['report', 'csam']], 28)], 'live', NOW);
    await collectToday({ DB }, check, now + 1, now + 1);
    expect((await pages()).map(a => a.count)).toEqual([1, 1]);
    await action(A, 'event', 'dismissed', 3);
    await collectToday({ DB }, check, now + 2, now + 2);
    expect(await pages()).toEqual([]);
  });

  it('retains other priority tags after a hold answer and pages only reachable targets', async () => {
    await indexReports(DB, [
      report(1, [['e', A, 'credible_threats'], ['report', 'csam']], 80),
      report(2, [['e', ''], ['report', 'csam']], 60),
      report(3, [['p', 'malformed'], ['report', 'csam']], 50),
    ], 'live', NOW);
    await action(A, 'event', 'auto_hide_restored', 40);
    expect(await readTodayReports({ DB }, NOW * 1000)).toMatchObject({
      metrics: { urgent: metric(3, 80), sensitive: metric(2, 60) },
      page: { urgent: 1, sensitive: 0 },
    });
  });

  it('uses only the category tags eligible in the linked reports queue', async () => {
    await indexReports(DB, [report(1, [['e', A, 'spam'], ['e', B, 'credible_threats']], 20)], 'live', NOW);
    expect((await read()).urgent).toEqual(empty);
  });

  it('alerts for known priority work during a gap but never treats a partial zero as clearance', async () => {
    const status = { running: true, connected: true };
    const check = { status, caughtUp: true, confirm: async () => ({ status, same: true, partial: true }) };
    await indexReports(DB, [report(1, [['e', A], ['report','csam']], 50)], 'live', NOW);
    const now = NOW * 1000 + 1000;
    await collectToday({ DB }, check, now, now);
    expect((await readBrief(DB, now)).metrics.sensitive).toBeNull();
    expect(await listTodayAlerts(DB)).toContainEqual(expect.objectContaining({ signal: 'sensitive', count: 1 }));
    await action(A, 'event', 'dismissed', 1);
    await collectToday({ DB }, check, now + 1, now + 1);
    expect(await listTodayAlerts(DB)).toContainEqual(expect.objectContaining({ signal: 'sensitive', count: 1 }));
    await collectToday({ DB }, { ...check, confirm: async () => ({ status, same: true }) }, now + 2, now + 2);
    expect((await readBrief(DB, now + 2)).metrics.sensitive?.count).toBe(0);
    expect((await listTodayAlerts(DB)).some(a => a.signal === 'sensitive')).toBe(false);
  });

  it('keeps counts unknown for unmatched receipts and still pages for indexed work', async () => {
    const missing = report(8, [['e', B]], 100);
    await DB.prepare('INSERT INTO report_arrivals(report_id,first_seen_at) VALUES (?,?)').bind(missing.id, NOW - 100).run();
    expect(await read()).toEqual(unknown);
    const status = { running: true, connected: true };
    const check = { status, caughtUp: true, confirm: async () => ({ status, same: true }) };
    await indexReports(DB, [report(1, [['e', A], ['report', 'credible_threats']], 50)], 'live', NOW);
    const now = NOW * 1000 + 2000;
    const urgent = () => listTodayAlerts(DB).then(rows => rows.find(row => row.signal === 'urgent'));
    await collectToday({ DB }, check, now, now);
    expect((await readBrief(DB, now)).metrics.urgent).toBeNull();
    expect(await urgent()).toMatchObject({ count: 1 });
    await action(A, 'event', 'dismissed', 1);
    await collectToday({ DB }, check, now + 1, now + 1);
    expect(await urgent()).toMatchObject({ count: 1 });
    await indexReports(DB, [missing], 'catchup', NOW);
    await DB.prepare('UPDATE report_index SET erased_at = ?, event_json = NULL WHERE report_id = ?').bind(NOW, missing.id).run();
    await collectToday({ DB }, check, now + 2, now + 2);
    expect(await urgent()).toBeUndefined();
    expect(await read()).toEqual({ reports: empty, urgent: empty, sensitive: empty, later: empty });
  });

  it('keeps an acknowledged high-water count until a complete snapshot establishes a decrease', async () => {
    const status = { running: true, connected: true };
    const tick = (at: number, partial: boolean) => collectToday({ DB }, {
      status, caughtUp: true, confirm: async () => ({ status, same: true, partial }),
    }, at, at);
    const now = NOW * 1000 + 3000;
    const get = async () => (await listTodayAlerts(DB)).find(x => x.signal === 'urgent')!;
    await indexReports(DB, [A, B, C].map((key, i) => report(i + 1, [['e', key], ['report', 'credible_threats']], 50)), 'live', NOW);
    await tick(now, false);
    const initial = await get();
    expect(initial.count).toBe(3);
    expect(await acknowledgeTodayAlert(DB, initial.id, 'actor', now + 1)).toBe(true);
    await DB.prepare('UPDATE report_index SET hidden_reason = ? WHERE target_id <> ?').bind('unknown', A).run();
    await tick(now + 2, true);
    expect(await get()).toMatchObject({ id: initial.id, acknowledgedAt: now + 1, count: 3 });
    await DB.prepare('UPDATE report_index SET hidden_reason = NULL').run();
    await tick(now + 3, false);
    expect(await get()).toMatchObject({ id: initial.id, acknowledgedAt: now + 1, count: 3 });
    await DB.prepare('UPDATE report_index SET hidden_reason = ? WHERE target_id <> ?').bind('unknown', A).run();
    await tick(now + 4, false);
    expect((await get()).count).toBe(1);
    await DB.prepare('UPDATE report_index SET hidden_reason = NULL').run();
    await tick(now + 5, true);
    expect(await get()).toMatchObject({ count: 3, acknowledgedAt: null });
  });

  it('treats each series as one target and skips erased and hidden copies', async () => {
    const address = '30005:' + A + ':example';
    await indexReports(DB, [
      report(1, [['a', address], ['e', A]], 25), report(2, [['a', address], ['e', B]], 20),
      report(3, [['e', C, 'csam']], 50), report(4, [['p', B, 'credible_threats']], 60),
    ], 'live', NOW);
    await DB.prepare('UPDATE report_index SET erased_at = ?, event_json = NULL WHERE target_id = ?').bind(NOW, C).run();
    await DB.prepare("UPDATE report_index SET hidden_reason = 'unknown' WHERE target_type = 'pubkey'").run();
    expect(await read()).toEqual({ reports: metric(1, 25), sensitive: empty, urgent: empty, later: empty });
    await action(address, 'address', 'dismissed', 2);
    expect((await read()).reports).toEqual(empty);
  });

  it('cancels an author ban on allow_user and applies dated author bans to list reports', async () => {
    const address = '30005:' + B + ':curated';
    await indexReports(DB, [
      report(1, [['e', A, 'credible_threats'], ['p', B]], 80),
      report(2, [['a', address], ['e', C], ['report', 'credible_threats']], 70),
    ], 'live', NOW);
    expect(await readTodayReports({ DB }, NOW * 1000)).toMatchObject({
      metrics: { reports: metric(2, 80), urgent: metric(2, 80) },
      page: { urgent: 2, sensitive: 0 },
    });
    await action(B, 'pubkey', 'ban_user', 50);
    expect(await readTodayReports({ DB }, NOW * 1000)).toMatchObject({
      metrics: { reports: empty, urgent: empty },
      page: { urgent: 0, sensitive: 0 },
    });
    await action(B, 'pubkey', 'allow_user', 40);
    expect(await readTodayReports({ DB }, NOW * 1000)).toMatchObject({
      metrics: { reports: metric(2, 80), urgent: metric(2, 80) },
      page: { urgent: 2, sensitive: 0 },
    });
  });

  it('refuses corrupt data and keeps new reports visible past 25,000 historical decisions', async () => {
    await indexReports(DB, [report(1, [['e', A]], 100)], 'live', NOW);
    await DB.exec("UPDATE report_index SET event_json = '{}'");
    expect(await read()).toEqual(unknown);
    await DB.exec('DELETE FROM report_index');
    // Keep each setup write short enough for the local Miniflare connection.
    const insert = DB.prepare(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 2500)
      INSERT INTO moderation_decisions(target_id,target_type,action) SELECT i,'event','dismissed' FROM ids`);
    for (let chunk = 0; chunk < 10; chunk++) await insert.run();
    await action(A, 'event', 'dismissed', 1);
    await indexReports(DB, [report(2, [['e', A]], 10), report(3, [['e', B], ['report', 'csam']], 8)], 'live', NOW);
    expect(await read()).toEqual({ reports: metric(1, 8), sensitive: metric(1, 8), urgent: metric(1, 8), later: empty });
  });
});
