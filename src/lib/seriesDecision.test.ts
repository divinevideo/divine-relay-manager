// ABOUTME: recordOnSeries writes a moderator's action on a list's address too, so the list's
// ABOUTME: report item leaves the queue. It reports a failure instead of throwing.

import { describe, expect, it, vi } from 'vitest';
import type { ModeratorApi } from '@/hooks/useAdminApi';
import { recordOnSeries, latestHandlingAcross, listNotMarkedAloneToast, SERIES_NOT_MARKED_HANDLED } from './seriesDecision';

const ADDR = '30005:' + 'a1'.repeat(32) + ':faves';

function api(logDecision: ReturnType<typeof vi.fn>) {
  return { logDecision } as unknown as ModeratorApi;
}

describe('listNotMarkedAloneToast', () => {
  it('is the bare title when the audit write landed', () => {
    expect(listNotMarkedAloneToast(false)).toEqual({ title: SERIES_NOT_MARKED_HANDLED });
  });
  it('adds the failed audit note when the audit write did not land', () => {
    expect(listNotMarkedAloneToast(true)).toEqual({ title: SERIES_NOT_MARKED_HANDLED, description: 'Audit log not recorded' });
  });
});

describe('recordOnSeries', () => {
  it('writes the same action on the address', async () => {
    const logDecision = vi.fn().mockResolvedValue(undefined);
    const done = { onRecorded: vi.fn(), onFailed: vi.fn() };

    await recordOnSeries(api(logDecision), ADDR, { action: 'ban_event', reason: 'why', reportId: 'r1' }, done);

    expect(logDecision).toHaveBeenCalledTimes(1);
    expect(logDecision).toHaveBeenCalledWith({
      targetType: 'address', targetId: ADDR, action: 'ban_event', reason: 'why', reportId: 'r1',
    });
    expect(done.onRecorded).toHaveBeenCalledTimes(1);
    expect(done.onFailed).not.toHaveBeenCalled();
  });

  it('reports a failed write and does not reject', async () => {
    const boom = new Error('down');
    const logDecision = vi.fn().mockRejectedValue(boom);
    const done = { onRecorded: vi.fn(), onFailed: vi.fn() };

    await expect(recordOnSeries(api(logDecision), ADDR, { action: 'ban_event' }, done)).resolves.toBeUndefined();

    expect(done.onFailed).toHaveBeenCalledWith(boom);
    expect(done.onRecorded).not.toHaveBeenCalled();
  });

  it('reports a synchronous throw the same way', async () => {
    const boom = new Error('sync');
    const logDecision = vi.fn(() => { throw boom; });
    const done = { onRecorded: vi.fn(), onFailed: vi.fn() };

    await expect(recordOnSeries(api(logDecision), ADDR, { action: 'x' }, done)).resolves.toBeUndefined();

    expect(done.onFailed).toHaveBeenCalledWith(boom);
  });
});

describe('latestHandlingAcross', () => {
  const row = (id: number, action: string, created_at: string) => ({
    id, action, created_at, target_type: 'event' as const, target_id: 'x',
  });

  it('counts the version log alone when the address log is empty', () => {
    const v = [row(2, 'ban_event', '2026-10-02 10:00:00')];
    expect(latestHandlingAcross(v, [])?.action).toBe('ban_event');
  });

  it('counts an address row as handling', () => {
    expect(latestHandlingAcross([], [row(3, 'ban_event', '2026-10-02 10:00:00')])?.action).toBe('ban_event');
  });

  it('lets an address reopen end the handling of older version rows', () => {
    const v = [row(1, 'ban_event', '2026-10-02 10:00:00')];
    const a = [row(2, 'reopened', '2026-10-03 10:00:00')];
    expect(latestHandlingAcross(v, a)).toBeUndefined();
  });

  it('keeps handling written after the address reopen', () => {
    const v = [row(3, 'ban_event', '2026-10-04 10:00:00'), row(1, 'ban_event', '2026-10-02 10:00:00')];
    const a = [row(2, 'reopened', '2026-10-03 10:00:00')];
    expect(latestHandlingAcross(v, a)?.id).toBe(3);
  });

  it('does not count a skipped auto-hide as handling', () => {
    expect(latestHandlingAcross([row(1, 'auto_hide_skipped', '2026-10-02 10:00:00')], [])).toBeUndefined();
  });
});
