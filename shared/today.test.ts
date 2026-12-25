import { describe, expect, it } from 'vitest';
import { publicBrief, readSnapshot, todayKeys } from './today';

describe('Today aggregate boundary', () => {
  const metrics = Object.fromEntries(todayKeys.map(k => [k, { count: 0, oldestAt: null }]));
  const base = { checkedAt: 1000000, watcher: 'connected', metrics };
  it('discards unrecognized fields even inside a metric', () => {
    const dirty = { ...base, notes: 'confidential-value', metrics: { ...metrics,
      ageDue: { count: 2, oldestAt: 111, note: 'confidential-value' }, extra: 'confidential-value' } };
    const brief = publicBrief(readSnapshot(dirty), 1000100);
    expect(JSON.stringify(brief)).not.toContain('confidential-value');
    expect(brief.metrics.ageDue).toEqual({ count: 2, oldestAt: 111 });
    expect(brief.stale).toBe(false);
  });
  it('cannot present unavailable, malformed, future or stale data as clear', () => {
    for (const item of [null, { ...base, checkedAt: 1000001 }, { ...base, checkedAt: 1 }]) {
      const brief = publicBrief(readSnapshot(item), 1000000);
      expect(brief.stale).toBe(true);
      expect(brief.watcher).toBe('unknown');
      expect(Object.values(brief.metrics).every(x => x === null)).toBe(true);
    }
    const broken = { ...base, metrics: { reports: { count: -1, oldestAt: 0 }, ageReview: { count: 3, oldestAt: null } } };
    expect(readSnapshot(broken)?.metrics).toMatchObject({ reports: null, sensitive: null, ageReview: { count: 3 } });
  });
});
