// One aggregate snapshot per scheduled pass. GETs never scan reports, contact
// external systems, initialize tables, or mark anything reviewed.
import { MAX_SNAPSHOT_AGE, publicBrief, readSnapshot, todayKeys, type Snapshot, type Brief, type Today, type WatcherState } from '../../shared/today';
import { readObligations } from './today-obligations';
import { readTodayReports } from './today-reports';
import { tickTodayAlerts, alertsForSnapshot } from './today-alerts';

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
  confirm?: () => Promise<{ status: NonNullable<WatcherCheck['status']>; same: boolean; partial?: boolean }>;
};

function destinations(env: TodayEnv) {
  return env.TODAY_ALERTS_ENABLED === 'true'
    ? { SLACK_WEBHOOK_URL: env.SLACK_WEBHOOK_URL, TODAY_BACKUP_WEBHOOK_URL: env.TODAY_BACKUP_WEBHOOK_URL }
    : {};
}

export async function collectToday(env: TodayEnv, check: WatcherCheck | null, checkedAt: number, readAt = Date.now()): Promise<void> {
  const db = env.DB;
  if (!db) return;
  const state = (status: WatcherCheck['status']): WatcherState => !status ? 'unknown'
    : status.deliberatelyStoppedAt != null ? 'stopped'
    : status.running && status.connected ? 'connected' : 'disconnected';
  let watcher = state(check?.status);
  // A recent heartbeat can precede a completed restart catch-up. An
  // incomplete inventory must never clear an existing report incident.
  // Keep the earliest observation for ordering and freshness. The
  // heartbeat and deadlines need the actual read clock after catch-up.
  const [obligations, candidates] = await Promise.all([
    readObligations(db, readAt),
    watcher === 'connected' && check?.caughtUp === true ? readTodayReports(env, readAt) : null,
  ]);
  // A stop or reconnect between catch-up and the D1 read invalidates
  // report coverage. Never let those counts close an existing incident.
  let reports = null;
  let partial = false;
  if (candidates) {
    const end = await check?.confirm?.().catch(() => null);
    watcher = state(end?.status);
    if (end?.same && watcher === 'connected') {
      reports = candidates;
      // The D1 snapshot itself can also prove a gap (unmatched receipt).
      partial = end.partial === true || reports.metrics.reports === null;
    }
  }
  const snapshot = readSnapshot({ checkedAt, watcher, metrics: { ...obligations, ...(partial ? {} : reports?.metrics), quarantine: check?.quarantine } });
  if (!snapshot) return;
  await db.prepare('CREATE TABLE IF NOT EXISTS today_snapshot (singleton INTEGER PRIMARY KEY CHECK(singleton=1), checked_at INTEGER NOT NULL, payload TEXT NOT NULL, alerts_ready INTEGER NOT NULL DEFAULT 0)').run();
  const save = db.prepare(`INSERT INTO today_snapshot (singleton, checked_at, payload) VALUES (1, ?, ?)
    ON CONFLICT(singleton) DO UPDATE SET checked_at=excluded.checked_at, payload=excluded.payload, alerts_ready=0
    WHERE excluded.checked_at > today_snapshot.checked_at`).bind(checkedAt, JSON.stringify(snapshot));
  // A delayed pass can finish after its oldest observation has expired.
  // Discard it before changing either inventory or incidents.
  if (readAt < checkedAt || Math.max(Date.now(), readAt) - checkedAt > MAX_SNAPSHOT_AGE) return;

  const m = snapshot.metrics;
  // Known positives still need attention. A partial zero cannot resolve
  // an existing incident, and partial totals are never shown as complete.
  const observed = (n?: number | null) => partial && !n ? null : n ?? null;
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
    sensitive: observed(reports?.page?.sensitive),
    urgent: observed(reports?.page?.urgent),
  };
  const completed = await tickTodayAlerts({ DB: db, ENVIRONMENT: env.ENVIRONMENT, ...destinations(env) },
    signals, checkedAt, save, partial);
  if (!completed) return;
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
  if (env.DB && !brief.stale && brief.checkedAt !== null) {
    try {
      alerts = await alertsForSnapshot(env.DB, brief.checkedAt);
    } catch {
      // Alert storage unavailable. The inventory is still useful.
    }
  }
  return { ...brief, alerts, delivery: { primary: !!config.SLACK_WEBHOOK_URL, backup: !!config.TODAY_BACKUP_WEBHOOK_URL } };
}
