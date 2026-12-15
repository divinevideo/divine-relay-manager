import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoveryExclusions } from './people-discovery-exclusions';

const pubkey = 'a'.repeat(64);
// The matching real-SQLite suite covers D1 semantics. This fixture isolates
// the deadline while the external credential lookup is suspended.
const DB = { prepare: () => ({ bind: () => ({ all: async () => ({ success: true, results: [] }) }) }) } as unknown as D1Database;

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('discovery eligibility deadline', () => {
  it('refuses a hung credential lookup and never sends a late Keycast request', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    let complete!: (value: string) => void;
    const token = new Promise<string>((resolve) => { complete = resolve; });
    const pending = discoveryExclusions([pubkey], {
      DB, KEYCAST_URL: 'https://keycast.example', KEYCAST_SERVICE_TOKEN: { get: () => token },
    });
    const refusal = expect(pending).rejects.toThrow('discovery eligibility unavailable');
    await vi.advanceTimersByTimeAsync(7000);
    await refusal;
    complete('test-token');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
