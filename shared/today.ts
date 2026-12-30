// Only fixed keys and numeric aggregates may cross the briefing boundary.
// Timestamps are UTC epoch milliseconds. Unknown and empty are different states.
export const todayKeys = [
  'sensitive', 'urgent', 'quarantine', 'ageDue', 'privateHandoffs', 'timers',
  'reports', 'later', 'ageReview', 'notices', 'bulkJobs', 'tickets',
] as const;
export type TodayKey = typeof todayKeys[number];
export type TodayMetric = { count: number; oldestAt: number | null };
export type TodayMetrics = Record<TodayKey, TodayMetric | null>;
export type WatcherState = 'connected' | 'disconnected' | 'stopped' | 'unknown';
export interface Snapshot {
  checkedAt: number;
  metrics: TodayMetrics;
  watcher: WatcherState;
}
export interface Brief {
  checkedAt: number | null;
  metrics: TodayMetrics;
  watcher: WatcherState;
  stale: boolean;
}

export type DeliveryState = 'pending' | 'failed' | 'unconfigured' | 'sent';
export interface Incident {
  id: string;
  signal: 'ageDue' | 'privateHandoffs' | 'timers' | 'watcher' | 'quarantine' | 'sensitive' | 'urgent' | 'coverage';
  count: number;
  openedAt: number;
  acknowledgedAt: number | null;
  primary: DeliveryState;
  backup: DeliveryState;
}
export interface Today extends Brief {
  alerts: Incident[] | null;
  delivery: { primary: boolean; backup: boolean };
}

function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function readMetric(value: unknown): TodayMetric | null {
  if (!value || typeof value !== 'object') return null;
  const { count, oldestAt } = value as Partial<TodayMetric>;
  if (!nonnegative(count) || (oldestAt !== null && !nonnegative(oldestAt))) return null;
  return { count, oldestAt };
}

export function readSnapshot(value: unknown): Snapshot | null {
  if (!value || typeof value !== 'object') return null;
  const { checkedAt, watcher, metrics } = value as Partial<Snapshot>;
  if (!nonnegative(checkedAt)) return null;
  const result = {} as TodayMetrics;
  for (const key of todayKeys) result[key] = readMetric(metrics?.[key]);
  return { checkedAt, metrics: result,
    watcher: watcher === 'connected' || watcher === 'disconnected' || watcher === 'stopped' ? watcher : 'unknown' };
}

export const MAX_SNAPSHOT_AGE = 12 * 60_000;
export function publicBrief(snapshot: Snapshot | null, now: number): Brief {
  const clean = readSnapshot(snapshot);
  if (!clean || now < clean.checkedAt || now - clean.checkedAt > MAX_SNAPSHOT_AGE) {
    const metrics = {} as TodayMetrics;
    for (const key of todayKeys) metrics[key] = null;
    return { checkedAt: clean?.checkedAt ?? null, stale: true, watcher: 'unknown', metrics };
  }
  return { ...clean, stale: false };
}

// Only the verified human route returns references. Never include them in Brief.
export const followUpLanes = ['sensitive', 'timers', 'notices', 'bulkJobs', 'tickets'] as const;
export type FollowUpLane = typeof followUpLanes[number];
export const FOLLOW_UP_PAGE_SIZE = 20;
export type FollowUp = {
  ref: string;
  pubkey: string | null;
  eventId: string | null;
  state: string;
  at: number | null;
};
export type FollowUpPage = { rows: FollowUp[]; more: boolean };
