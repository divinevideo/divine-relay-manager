// ABOUTME: Tests the shared per-event decision-log write queue: applied order,
// ABOUTME: what is kept apart (event, environment, query client), and carried failures

import { describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { pendingEventAudit, queueEventAudit } from './eventAuditQueue';

const EVENT = 'a'.repeat(64);
const OTHER_EVENT = 'b'.repeat(64);
const API = 'https://api.example.test';

function deferred() {
  let resolve!: (recorded: boolean) => void;
  const promise = new Promise<boolean>((r) => { resolve = r; });
  return { promise, resolve };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('queueEventAudit', () => {
  // The decision log reads an event's newest row, so a later action's row
  // must not land before an earlier one still being written (#182).
  it("starts an event's write only after its earlier write settles", async () => {
    const qc = new QueryClient();
    const first = deferred();
    const second = vi.fn().mockResolvedValue(true);

    const firstDone = queueEventAudit(qc, API, EVENT, () => first.promise);
    const secondDone = queueEventAudit(qc, API, EVENT, second);
    await settle();
    expect(second).not.toHaveBeenCalled();

    first.resolve(true);
    await expect(firstDone).resolves.toBe(true);
    await expect(secondDone).resolves.toBe(true);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another event', (qc: QueryClient) => [qc, API, OTHER_EVENT] as const],
    ['another environment', (qc: QueryClient) => [qc, 'https://other-api.example.test', EVENT] as const],
    ['another query client', () => [new QueryClient(), API, EVENT] as const],
  ])('does not hold a write for %s behind a pending one', async (_label, elsewhere) => {
    const qc = new QueryClient();
    void queueEventAudit(qc, API, EVENT, () => deferred().promise);
    const write = vi.fn().mockResolvedValue(true);

    const [client, apiUrl, eventId] = elsewhere(qc);
    await queueEventAudit(client, apiUrl, eventId, write);

    expect(write).toHaveBeenCalledTimes(1);
  });

  it('tells a write whether the earlier writes recorded and whether it is still the newest', async () => {
    const qc = new QueryClient();
    const seen: Array<[boolean, boolean]> = [];
    void queueEventAudit(qc, API, EVENT, async () => false);
    const second = queueEventAudit(qc, API, EVENT, async (earlierRecorded, isLatest) => {
      seen.push([earlierRecorded, isLatest()]);
      return true;
    });
    const third = queueEventAudit(qc, API, EVENT, async (earlierRecorded, isLatest) => {
      seen.push([earlierRecorded, isLatest()]);
      return true;
    });

    await Promise.all([second, third]);
    expect(seen).toEqual([[false, false], [true, true]]);
  });

  it('resolves false rather than rejecting when a write throws, and the next write still runs', async () => {
    const qc = new QueryClient();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failed = queueEventAudit(qc, API, EVENT, async () => { throw new Error('boom'); });
    const next = vi.fn().mockResolvedValue(true);
    const nextDone = queueEventAudit(qc, API, EVENT, next);

    await expect(failed).resolves.toBe(false);
    await nextDone;
    expect(next).toHaveBeenCalledWith(false, expect.any(Function));
    warn.mockRestore();
  });

  it("exposes an event's pending writes until they settle", async () => {
    const qc = new QueryClient();
    const first = deferred();
    const done = queueEventAudit(qc, API, EVENT, () => first.promise);

    expect(pendingEventAudit(qc, API, EVENT)).toBe(done);
    first.resolve(true);
    await done;
    await settle();
    expect(pendingEventAudit(qc, API, EVENT)).toBeUndefined();
  });
});
