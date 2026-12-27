// ABOUTME: recordOnSeries writes a moderator's action on a list's address too, so the list's
// ABOUTME: report item leaves the queue. It reports a failure instead of throwing.

import { describe, expect, it, vi } from 'vitest';
import type { ModeratorApi } from '@/hooks/useAdminApi';
import { recordOnSeries, latestHandlingAcross, listNotMarkedAloneToast, SERIES_NOT_MARKED_HANDLED, bulkJobLanded, settleBulkWrites } from './seriesDecision';
import { VERSION_DECISIONS_COUNT_BEFORE } from '../../shared/handling';

const ADDR = '30005:' + 'a1'.repeat(32) + ':faves';

function api(logDecision: ReturnType<typeof vi.fn>) {
  return { logDecision } as unknown as ModeratorApi;
}

// What each bulk action's counters mean (worker/src/bulk-moderate.ts): for a delete,
// eventsProcessed counts successful bans; for a media-only action it counts the
// videos enumerated, so only mediaProcessed (files changed) says a write landed.
describe('settleBulkWrites', () => {
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);

  it("marks the account's writes settled when they are the settling job's", () => {
    expect(settleBulkWrites({ [A]: { jobId: 'job-1', settled: false } }, A, 'job-1'))
      .toEqual({ [A]: { jobId: 'job-1', settled: true } });
  });

  it('leaves a newer job for the same account held when an older one settles', () => {
    const writes = { [A]: { jobId: 'job-2', settled: false } };
    expect(settleBulkWrites(writes, A, 'job-1')).toBe(writes);
  });

  it("leaves other accounts' holds as they are", () => {
    const writes = { [A]: { jobId: 'job-1', settled: false }, [B]: { jobId: 'job-9', settled: false } };
    expect(settleBulkWrites(writes, A, 'job-1')[B]).toEqual({ jobId: 'job-9', settled: false });
  });
});

describe('bulkJobLanded', () => {
  const job = (action: string, eventsProcessed: number, mediaProcessed: number) =>
    ({ action, eventsProcessed, mediaProcessed }) as Parameters<typeof bulkJobLanded>[0];

  it.each(['age-restrict-all', 'age-gate-all', 'un-age-restrict-all'])(
    '%s changed nothing when no file was written, however many videos it enumerated',
    (action) => {
      expect(bulkJobLanded(job(action, 5, 0))).toBe(false);
      expect(bulkJobLanded(job(action, 5, 1))).toBe(true);
    },
  );

  it('a delete-kind job changed something only when an event ban landed', () => {
    expect(bulkJobLanded(job('delete-kind', 0, 0))).toBe(false);
    expect(bulkJobLanded(job('delete-kind', 1, 0))).toBe(true);
  });

  it('a delete-all job changed something when an event ban or a file delete landed', () => {
    expect(bulkJobLanded(job('delete-all', 0, 0))).toBe(false);
    expect(bulkJobLanded(job('delete-all', 1, 0))).toBe(true);
    expect(bulkJobLanded(job('delete-all', 0, 1))).toBe(true);
  });
  // Matt: a file already in the requested state is the job reaching its end,
  // not a failure, so a job whose only outcome was skips counts.
  it.each(['age-restrict-all', 'age-gate-all', 'un-age-restrict-all', 'delete-all'])(
    '%s counts a job whose only outcome was files already in the requested state',
    (action) => {
      // A delete's eventsProcessed counts bans that landed; a media action's, only videos enumerated.
      const enumerated = action === 'delete-all' ? 0 : 5;
      expect(bulkJobLanded({ ...job(action, enumerated, 0), mediaSkipped: 2 })).toBe(true);
      // Every write failed: no success and no skip.
      expect(bulkJobLanded({ ...job(action, enumerated, 0), mediaSkipped: 0 })).toBe(false);
    },
  );

  it('reads a job from a worker that sends no skip count as having none', () => {
    expect(bulkJobLanded(job('age-gate-all', 5, 0))).toBe(false);
  });
});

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

  // A version reopen fences only what the item inherits from the version, at
  // any date (the old frontend wrote reopens there until the deploy); the
  // address's own decisions stand.
  const afterCutoff = new Date((VERSION_DECISIONS_COUNT_BEFORE + 86_400) * 1000).toISOString().replace('T', ' ').slice(0, 19);

  it("lets a version reopen after the cutoff end the version's older handling", () => {
    const v = [row(2, 'reopened', afterCutoff), row(1, 'ban_event', '2026-10-02 10:00:00')];
    expect(latestHandlingAcross(v, [])).toBeUndefined();
  });

  it('does not let a version reopen end an older address decision', () => {
    const v = [row(2, 'reopened', '2026-10-03 10:00:00'), row(1, 'ban_event', '2026-10-01 10:00:00')];
    const a = [row(3, 'reviewed', '2026-10-02 10:00:00')];
    expect(latestHandlingAcross(v, a)?.id).toBe(3);
  });

  it('does not let a version reopen after the cutoff end an older address decision', () => {
    const v = [row(2, 'reopened', afterCutoff)];
    const a = [row(3, 'reviewed', '2026-10-02 10:00:00')];
    expect(latestHandlingAcross(v, a)?.id).toBe(3);
  });

  it('keeps the address reopen ending version handling older than it, after a version reopen', () => {
    const v = [row(1, 'ban_event', '2026-10-02 10:00:00')];
    const a = [row(3, 'reopened', '2026-10-04 10:00:00'), row(2, 'reviewed', '2026-10-01 10:00:00')];
    expect(latestHandlingAcross(v, a)).toBeUndefined();
  });

  it.each([
    ['the address', '2026-10-01 10:00:00', '2026-10-03 10:00:00', 3],
    ['the version', '2026-10-04 10:00:00', '2026-10-03 10:00:00', 1],
  ])('picks the newer handling when %s acted last', (_who, versionAt, addressAt, expected) => {
    const v = [row(1, 'ban_event', versionAt)];
    const a = [row(3, 'reviewed', addressAt)];
    expect(latestHandlingAcross(v, a)?.id).toBe(expected);
  });

  it('does not count a skipped auto-hide as handling', () => {
    expect(latestHandlingAcross([row(1, 'auto_hide_skipped', '2026-10-02 10:00:00')], [])).toBeUndefined();
  });
});
