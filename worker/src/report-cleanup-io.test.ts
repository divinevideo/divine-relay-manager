// ABOUTME: Tests for the live report-cleanup IO: lookup filter, timeout and confirmation, and list reads
// ABOUTME: that fail closed (null) on a refused, malformed or throwing NIP-86 call. Relay and RPC are mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveCleanupIo } from './report-cleanup-io';
import { queryRelay, RELAY_WALK_PAGE_TIMEOUT_MS } from './relay-profile';
import { callNip86Rpc } from './nip86';

vi.mock('./relay-profile', async (orig) => ({ ...(await orig<typeof import('./relay-profile')>()), queryRelay: vi.fn() }));
vi.mock('./nip86', async (orig) => ({ ...(await orig<typeof import('./nip86')>()), callNip86Rpc: vi.fn() }));

const env = { RELAY_URL: 'wss://relay.test', NOSTR_NSEC: 'x' } as never;
const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const ev = { id: a, kind: 1984 };

beforeEach(() => {
  vi.mocked(queryRelay).mockResolvedValue({ success: true, events: [] });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(queryRelay).mockReset();
  vi.mocked(callNip86Rpc).mockReset();
});

function answerLists(banned: unknown, suspended: unknown) {
  vi.mocked(callNip86Rpc).mockImplementation((async (method: string) =>
    method === 'listbannedpubkeys' ? banned : suspended) as never);
}

describe('liveCleanupIo.lookup', () => {
  it('looks ids up once with kind 1984, limit = ids, and the patient page timeout', async () => {
    await liveCleanupIo(env).lookup([a, b]);
    expect(queryRelay).toHaveBeenCalledTimes(1);
    expect(queryRelay).toHaveBeenCalledWith({ ids: [a, b], kinds: [1984], limit: 2 }, 'wss://relay.test',
      { timeoutMs: RELAY_WALK_PAGE_TIMEOUT_MS });
  });

  it('an unconfirmed read is not confirmed even with events', async () => {
    vi.mocked(queryRelay).mockResolvedValue({ success: false, events: [ev], error: 'timed out' });
    expect(await liveCleanupIo(env).lookup([a])).toEqual({ confirmed: false, events: [ev] });
  });

  it('a confirmed read returns its events', async () => {
    vi.mocked(queryRelay).mockResolvedValue({ success: true, events: [ev] });
    expect(await liveCleanupIo(env).lookup([a])).toEqual({ confirmed: true, events: [ev] });
  });
});

describe('liveCleanupIo.readLists', () => {
  it('reads both lists and returns them verbatim', async () => {
    answerLists({ success: true, result: [{ pubkey: 'AA' }] }, { success: true, result: [{ pubkey: 'bb' }] });
    const lists = await liveCleanupIo(env).readLists();
    expect([...lists!.banned]).toEqual(['AA']);
    expect([...lists!.suspended]).toEqual(['bb']);
    expect(callNip86Rpc).toHaveBeenCalledWith('listbannedpubkeys', [], env);
    expect(callNip86Rpc).toHaveBeenCalledWith('listsuspendedpubkeys', [], env);
  });

  const good = { success: true, result: [{ pubkey: 'cc' }] };
  it.each([
    ['a failed read', { success: false, error: 'x' }],
    ['an unreadable entry', { success: true, result: [{ reason: 'no pubkey' }] }],
    ['a non-list result', { success: true, result: {} }],
  ])('lists are unreadable after %s on either list', async (_n, bad) => {
    answerLists(bad, good);
    expect(await liveCleanupIo(env).readLists()).toBeNull();
    answerLists(good, bad);
    expect(await liveCleanupIo(env).readLists()).toBeNull();
  });

  it.each(['listbannedpubkeys', 'listsuspendedpubkeys'])('a thrown %s read makes the lists unreadable and logs no detail', async (failing) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(callNip86Rpc).mockImplementation((async (method: string) => {
      if (method === failing) throw new Error('secret detail');
      return { success: true, result: [] };
    }) as never);
    expect(await liveCleanupIo(env).readLists()).toBeNull();
    expect(err).toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith('[report-cleanup] list read threw:', 'Error');
  });

  it('a thrown non-Error read omits the value from logs', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(callNip86Rpc).mockRejectedValue('secret detail');
    expect(await liveCleanupIo(env).readLists()).toBeNull();
    expect(err).toHaveBeenCalledWith('[report-cleanup] list read threw:', 'non-Error value');
    expect(JSON.stringify(err.mock.calls)).not.toContain('secret detail');
  });
});
