import { MAX_SNAPSHOT_AGE } from '../../shared/today';

// One durable, aggregate incident per signal. Acknowledgment silences this generation
// without deciding a report. Only a fresh zero clears the incident.
const SIGNALS = ['ageDue', 'privateHandoffs', 'timers', 'watcher', 'quarantine', 'sensitive', 'urgent', 'coverage'] as const;
type Delivery = 'pending' | 'sent' | 'failed' | 'unconfigured';
type Channel = 'primary' | 'backup';

export interface TodayAlert {
  id: string;
  signal: typeof SIGNALS[number];
  count: number;
  openedAt: number;
  acknowledgedAt: number | null;
  primary: Delivery;
  backup: Delivery;
}

interface AlertEnv {
  DB: D1Database;
  ENVIRONMENT?: string;
  SLACK_WEBHOOK_URL?: string;
  TODAY_BACKUP_WEBHOOK_URL?: string;
}

const ESCALATE_MS = 15 * 60_000;
// With aggregate counts a new case can replace an old one without a rise.
const ACK_WINDOW_MS = 4 * 60 * 60_000;
const RETRY_MS = 5 * 60_000;

async function hasStore(db: D1Database): Promise<boolean> {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='today_alerts'").first());
}

function openAlerts(db: D1Database): D1PreparedStatement {
  return db.prepare(`
    SELECT id, signal, item_count AS count, opened_at AS openedAt, acknowledged_at AS acknowledgedAt,
           primary_state AS "primary", backup_state AS backup
    FROM today_alerts WHERE item_count > 0 ORDER BY opened_at, signal
  `);
}

export async function listTodayAlerts(db: D1Database): Promise<TodayAlert[]> {
  if (!await hasStore(db)) return [];
  return (await openAlerts(db).all<TodayAlert>()).results;
}

// Both statements must see the same D1 snapshot. A pass that completes
// while the page is loading cannot lend its ready flag to older incidents.
export async function alertsForSnapshot(db: D1Database, checkedAt: number): Promise<TodayAlert[] | null> {
  const [ready, incidents] = await db.batch([
    db.prepare('SELECT 1 FROM today_snapshot WHERE singleton=1 AND checked_at=? AND alerts_ready=1').bind(checkedAt),
    openAlerts(db),
  ]);
  return ready.results.length ? incidents.results as TodayAlert[] : null;
}

/** The caller supplies the verified moderator identity, never an actor from the request body. */
export async function acknowledgeTodayAlert(
  db: D1Database, id: string, moderator: string, nowMs: number,
): Promise<boolean> {
  if (!await hasStore(db)) return false;
  const result = await db.prepare(`
    UPDATE today_alerts SET acknowledged_at = ?, acknowledged_by = ?
    WHERE id = ? AND item_count > 0 AND acknowledged_at IS NULL
      AND EXISTS (SELECT 1 FROM today_snapshot WHERE singleton=1 AND alerts_ready=1
                  AND checked_at BETWEEN ? AND ?)
  `).bind(nowMs, moderator, id, nowMs - MAX_SNAPSHOT_AGE, nowMs).run();
  return result.meta.changes === 1;
}

async function observe(db: D1Database, signals: Record<string, number | null>, now: number,
  snapshot?: D1PreparedStatement, partialReports = false): Promise<boolean> {
  // Keep zero-count rows as watermarks so a slow older tick cannot resurrect a closed incident.
  await db.prepare(`CREATE TABLE IF NOT EXISTS today_alerts (
    signal TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, item_count INTEGER NOT NULL,
    opened_at INTEGER NOT NULL, observed_at INTEGER NOT NULL, acknowledged_at INTEGER, acknowledged_by TEXT,
    primary_state TEXT NOT NULL DEFAULT 'pending', primary_attempt INTEGER,
    backup_state TEXT NOT NULL DEFAULT 'pending', backup_attempt INTEGER
  )`).run();

  // Snapshot and incident watermarks advance together, before webhook I/O.
  // An unknown first observation also needs a watermark so an older pass
  // cannot subsequently open a superseded incident.
  const updates: D1PreparedStatement[] = snapshot ? [snapshot] : [];
  for (const signal of SIGNALS) {
    const count = signals[signal];
    if (count == null || !Number.isSafeInteger(count) || count < 0) {
      // Unknown keeps the previous count and escalation alive. It is still a
      // newer observation than a stale tick reporting an earlier zero.
      updates.push(db.prepare(`
        INSERT INTO today_alerts (signal, id, item_count, opened_at, observed_at) VALUES (?, ?, 0, ?, ?)
        ON CONFLICT(signal) DO UPDATE SET observed_at=excluded.observed_at
        WHERE observed_at < excluded.observed_at
      `).bind(signal, crypto.randomUUID(), now, now));
      continue;
    }
    // A partial inventory establishes a lower bound only. Decreasing it
    // would make recovery look like new work, cancelling an acknowledgment.
    const lowerBound = partialReports && (signal === 'sensitive' || signal === 'urgent');
    // The two statements are in the same D1 transaction. A rise re-arms both
    // channels, preserving the escalation clock if nobody had acknowledged yet.
    updates.push(db.prepare(`
      INSERT INTO today_alerts (signal, id, item_count, opened_at, observed_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(signal) DO UPDATE SET
        id = excluded.id, observed_at = excluded.observed_at,
        item_count = ${lowerBound ? 'MAX(item_count, excluded.item_count)' : 'excluded.item_count'},
        opened_at = CASE WHEN item_count > 0 AND acknowledged_at IS NULL THEN opened_at ELSE excluded.opened_at END,
        acknowledged_at = NULL, acknowledged_by = NULL,
        primary_state = 'pending', primary_attempt = NULL, backup_state = 'pending', backup_attempt = NULL
      WHERE excluded.observed_at > observed_at AND (excluded.item_count > item_count OR excluded.item_count = 0
        OR acknowledged_at <= excluded.observed_at - ?)
    `).bind(signal, crypto.randomUUID(), count, now, now, ACK_WINDOW_MS));
    updates.push(db.prepare(`
      UPDATE today_alerts SET item_count = ${lowerBound ? 'MAX(item_count, ?)' : '?'}, observed_at = ?
      WHERE signal = ? AND observed_at < ?
    `).bind(count, now, signal, now));
  }
  const result = await db.batch(updates);
  return !snapshot || result[0].meta.changes === 1;
}

// All notices deliberately omit signal names, individual counts, incident IDs, identities and URLs.
async function post(url: string, environment: string | undefined, count: number, channel: Channel): Promise<Delivery> {
  const scope = environment === 'production' || environment === 'staging' || environment === 'local'
    ? environment : 'unknown';
  const prefix = channel === 'backup' ? 'Escalation' : 'Review needed';
  try {
    if (new URL(url).protocol !== 'https:') return 'failed';
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
      body: JSON.stringify({
        text: `[${scope}] ${prefix}. ${count} unacknowledged alert${count === 1 ? '' : 's'} in this notification. Open Today for the full queue.`,
      }),
    });
    await response.body?.cancel();
    return response.ok ? 'sent' : 'failed';
  } catch {
    // A thrown fetch error can contain the destination secret.
    return 'failed';
  }
}

async function deliver(env: AlertEnv, channel: Channel, now: number): Promise<void> {
  const url = channel === 'primary' ? env.SLACK_WEBHOOK_URL : env.TODAY_BACKUP_WEBHOOK_URL;
  // Only the internal Channel union supplies SQL identifiers.
  const state = `${channel}_state`;
  const attempt = `${channel}_attempt`;
  const active = 'item_count > 0 AND acknowledged_at IS NULL AND observed_at <= ?';
  // A zero backup attempt means due now with no prior claim. Persist
  // this in the primary outcome update so an interruption followed by a
  // successful retry cannot cancel the fallback. Preserve existing leases.
  const fallback = ', backup_attempt = COALESCE(backup_attempt, 0)';
  if (!url) {
    const pending = channel === 'primary'
      ? ', primary_attempt = NULL' + (env.TODAY_BACKUP_WEBHOOK_URL ? fallback : '')
      : '';
    await env.DB.prepare(`
      UPDATE today_alerts SET ${state} = 'unconfigured'${pending}
      WHERE ${active} AND ${state} != 'sent'
    `).bind(now).run();
    return;
  }

  // A newly configured backup may still be waiting for its deadline.
  if (channel === 'backup') {
    await env.DB.prepare(`
      UPDATE today_alerts SET backup_state = 'pending' WHERE ${active} AND backup_state = 'unconfigured'
    `).bind(now).run();
  }

  // Claim before I/O. If the Worker dies before recording the result, the next
  // tick can retry after the lease. Webhook delivery is at least once.
  const backupDue = channel === 'backup' && env.SLACK_WEBHOOK_URL
    ? "AND (primary_state IN ('failed','unconfigured') OR backup_attempt IS NOT NULL OR opened_at <= ?)"
    : '';
  // A successful post only pauses reminders for this channel. Keep
  // the same incident id and the original escalation deadline.
  const args = [now, now, now - ACK_WINDOW_MS, now - RETRY_MS];
  if (backupDue) args.push(now - ESCALATE_MS);
  const { results } = await env.DB.prepare(`
    UPDATE today_alerts SET ${attempt} = ?, ${state} = 'pending'
    WHERE ${active} AND (${state} != 'sent' OR ${attempt} <= ?)
      AND (${attempt} IS NULL OR ${attempt} <= ?) ${backupDue}
    RETURNING id
  `).bind(...args).all<{ id: string }>();
  if (results.length === 0) return;
  const outcome = await post(url, env.ENVIRONMENT, results.length, channel);
  // A slow response must not overwrite a later claim or a new generation.
  await env.DB.prepare(`
    UPDATE today_alerts SET ${state} = ?${channel === 'primary' && outcome === 'failed' ? fallback : ''}
    WHERE ${attempt} = ? AND id IN (${results.map(() => '?').join(',')})
  `).bind(outcome, now, ...results.map(row => row.id)).run();
}

export async function tickTodayAlerts(
  env: AlertEnv, signals: Record<string, number | null>, nowMs: number, snapshot?: D1PreparedStatement,
  partialReports = false,
): Promise<boolean> {
  if (!await observe(env.DB, signals, nowMs, snapshot, partialReports)) return false;
  await deliver(env, 'primary', nowMs);
  await deliver(env, 'backup', nowMs);
  return true;
}
