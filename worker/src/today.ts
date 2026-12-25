// One aggregate snapshot per scheduled pass. GETs never scan reports, contact
// external systems, initialize tables, or mark anything reviewed.
import { publicBrief, readSnapshot, todayKeys, type Snapshot, type Brief, type Today } from '../../shared/today';
import { readObligations } from './today-obligations';
import { readTodayReports } from './today-reports';
import { tickTodayAlerts, listTodayAlerts } from './today-alerts';

type TodayEnv = {
  DB?: D1Database;
  TODAY_ALERTS_ENABLED?: string;
  SLACK_WEBHOOK_URL?: string;
  TODAY_BACKUP_WEBHOOK_URL?: string;
  ENVIRONMENT?: string;
};
export type WatcherCheck = {
  status?: { running: boolean; connected: boolean; deliberatelyStoppedAt?: number | null };
  quarantine?: unknown;
  caughtUp?: boolean;
};

function destinations(env: TodayEnv) {
  return env.TODAY_ALERTS_ENABLED === 'true'
    ? { SLACK_WEBHOOK_URL: env.SLACK_WEBHOOK_URL, TODAY_BACKUP_WEBHOOK_URL: env.TODAY_BACKUP_WEBHOOK_URL }
    : {};
}

export async function collectToday(env: TodayEnv, check: WatcherCheck | null, checkedAt: number): Promise<void> {
  const db = env.DB;
  if (!db) return;
  const status = check?.status;
  const watcher = !status ? 'unknown' : status.deliberatelyStoppedAt != null ? 'stopped'
    : status.running && status.connected ? 'connected' : 'disconnected';
  // A recent heartbeat can precede a completed restart catch-up. An
  // incomplete inventory must never clear an existing report incident.
  const [obligations, reports] = await Promise.all([
    readObligations(db, checkedAt),
    watcher === 'connected' && check?.caughtUp === true ? readTodayReports(env, checkedAt) : null,
  ]);
  const snapshot = readSnapshot({ checkedAt, watcher, metrics: { ...obligations, ...reports, quarantine: check?.quarantine } });
  if (!snapshot) return;
  await db.prepare('CREATE TABLE IF NOT EXISTS today_snapshot (singleton INTEGER PRIMARY KEY CHECK(singleton=1), checked_at INTEGER NOT NULL, payload TEXT NOT NULL, alerts_ready INTEGER NOT NULL DEFAULT 0)').run();
  const result = await db.prepare(`INSERT INTO today_snapshot (singleton, checked_at, payload) VALUES (1, ?, ?)
    ON CONFLICT(singleton) DO UPDATE SET checked_at=excluded.checked_at, payload=excluded.payload, alerts_ready=0
    WHERE excluded.checked_at > today_snapshot.checked_at`).bind(checkedAt, JSON.stringify(snapshot)).run();
  if (!result.meta.changes) return;

  const m = snapshot.metrics;
  const signals: Record<string, number | null> = {
    watcher: watcher === 'connected' || watcher === 'stopped' ? 0 : 1,
    // A planned stop has its own reminder policy. Keep missing report
    // counts visible without paging solely because intake was stopped.
    coverage: todayKeys.filter(key => !m[key] && !(watcher === 'stopped'
      && ['reports', 'urgent', 'sensitive', 'later'].includes(key))).length,
    ageDue: m.ageDue?.count ?? null,
    timers: m.timers?.count ?? null,
    quarantine: m.quarantine?.count ?? null,
    privateHandoffs: m.privateHandoffs?.count ?? null,
    sensitive: m.sensitive?.count ?? null,
    urgent: m.urgent?.count ?? null,
  };
  await tickTodayAlerts({ DB: db, ENVIRONMENT: env.ENVIRONMENT, ...destinations(env) }, signals, checkedAt);
  await db.prepare('UPDATE today_snapshot SET alerts_ready=1 WHERE checked_at=?').bind(checkedAt).run();
}

export async function readBrief(db: D1Database | undefined, now: number): Promise<Brief> {
  let snapshot: Snapshot | null = null;
  try {
    const row = await db?.prepare('SELECT payload FROM today_snapshot WHERE singleton=1').first<{ payload: string }>();
    if (row) snapshot = readSnapshot(JSON.parse(row.payload));
  } catch {
    // An uninitialized database or unreadable row is never a healthy empty queue.
  }
  return publicBrief(snapshot, now);
}

export async function readToday(env: TodayEnv, now: number): Promise<Today> {
  const config = destinations(env);
  const brief = await readBrief(env.DB, now);
  let alerts: Today['alerts'] = null;
  if (env.DB && !brief.stale) {
    try {
      const items = await listTodayAlerts(env.DB);
      // The counts can survive an interrupted alert pass. Only use alert
      // records if that exact pass finished and is still the current one.
      const ready = await env.DB.prepare('SELECT 1 FROM today_snapshot WHERE checked_at=? AND alerts_ready=1')
        .bind(brief.checkedAt).first();
      if (ready) alerts = items;
    } catch {
      // Alert storage unavailable. The inventory is still useful.
    }
  }
  return { ...brief, alerts, delivery: { primary: !!config.SLACK_WEBHOOK_URL, backup: !!config.TODAY_BACKUP_WEBHOOK_URL } };
}
