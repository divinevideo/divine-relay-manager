import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const { req } = vi.hoisted(() => ({ req: vi.fn() }));
vi.mock('@/hooks/useNostr', () => ({ useNostr: () => ({ nostr: { req } }) }));
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ config: { relayUrl: 'wss://relay.test' } }),
}));

import { useSeries } from './useSeries';

const AUTHOR = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const LIST = { kind: 30005 as const, pubkey: AUTHOR, d: 'show' };

function relayReturns(...hops: unknown[][]) {
  for (const events of hops) {
    req.mockImplementationOnce(async function* () {
      for (const e of events) yield ['EVENT', 'sub', e];
      yield ['EOSE', 'sub'];
    });
  }
}
const listEvent = (tags: string[][], created_at = 10, id = 'f0'.repeat(32)) => ({
  id, pubkey: AUTHOR, created_at, kind: 30005, tags: [['d', 'show'], ...tags], content: '', sig: '',
});
const video = (pubkey: string, d: string, kind = 34236, id = 'e0'.repeat(32)) => ({
  id, pubkey, created_at: 5, kind, tags: [['d', d]], content: '', sig: '',
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const render = () => renderHook(() => useSeries(LIST), { wrapper });

beforeEach(() => req.mockReset());

describe('useSeries', () => {
  it('uses the newest version at the address', async () => {
    // Fails if the first event is taken instead of the newest, or a tie is not broken by lowest id.
    relayReturns([
      listEvent([['series', 'true'], ['a', `34236:${AUTHOR}:old`]], 1, '11'.repeat(32)),
      listEvent([['series', 'true'], ['a', `34236:${AUTHOR}:new`]], 9, '33'.repeat(32)),
      listEvent([['series', 'true'], ['a', `34236:${AUTHOR}:tie`]], 9, '22'.repeat(32)),
    ], []);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const s = result.current as Extract<typeof result.current, { status: 'ready' }>;
    expect(s.version?.id).toBe('22'.repeat(32));
    expect(s.items.map((i) => i.ref.kind === 'address' && i.ref.d)).toEqual(['tie']);
  });

  it('caps the read at 100 items and reports the rest', async () => {
    // Fails if the cap is removed.
    const tags = [['series', 'true'], ...Array.from({ length: 105 }, (_, i) => ['a', `34236:${AUTHOR}:ep${i}`])];
    relayReturns([listEvent(tags)], []);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const s = result.current as Extract<typeof result.current, { status: 'ready' }>;
    expect(s.moreCount).toBe(5);
    expect(s.items).toHaveLength(100);
    expect(req.mock.calls[1][0]).toHaveLength(1);
    expect(req.mock.calls[1][0][0]).toMatchObject({ kinds: [34236], authors: [AUTHOR] });
    expect(req.mock.calls[1][0][0]['#d']).toHaveLength(100);
  });

  it('reads a plain list in one request, grouping addresses by author and kind', async () => {
    // Fails if another author's videos are left out of the read, or ids are not requested.
    const E = 'c3'.repeat(32);
    relayReturns([listEvent([
      ['a', `34236:${AUTHOR}:x`], ['a', `34236:${OTHER}:y`], ['a', `34235:${AUTHOR}:z`], ['a', `34236:${AUTHOR}:w`], ['e', E],
    ])], []);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(req).toHaveBeenCalledTimes(2);
    expect(req.mock.calls[1][0]).toEqual([
      { kinds: [34236], authors: [AUTHOR], '#d': ['x', 'w'] },
      { kinds: [34236], authors: [OTHER], '#d': ['y'] },
      { kinds: [34235], authors: [AUTHOR], '#d': ['z'] },
      { ids: [E] },
    ]);
  });

  it('gives event null for a video the relay did not return, and keeps the newest per address', async () => {
    // Fails if a missing video is dropped or an older version wins.
    const older = { ...video(AUTHOR, 'x', 34236, '01'.repeat(32)), created_at: 1 };
    const newer = { ...video(AUTHOR, 'x', 34236, '02'.repeat(32)), created_at: 2 };
    relayReturns([listEvent([['series', 'true'], ['a', `34236:${AUTHOR}:x`], ['a', `34236:${AUTHOR}:gone`]])], [newer, older]);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const s = result.current as Extract<typeof result.current, { status: 'ready' }>;
    expect(s.items[0].event?.id).toBe('02'.repeat(32));
    expect(s.items[1].event).toBeNull();
  });

  it('is error, not ready-and-empty, when the relay times out', async () => {
    // Fails if a failed read is reported as an empty series.
    req.mockImplementationOnce(async function* () {
      yield* [];
      throw new DOMException('t', 'TimeoutError');
    });
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('error'));
  });

  it('is error when the relay holds no version of the list', async () => {
    // Fails if "no newest version" reads as an empty ready series.
    relayReturns([]);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(req).toHaveBeenCalledTimes(1);
  });

  it('is error when the video read fails after the list read worked', async () => {
    relayReturns([listEvent([['series', 'true'], ['a', `34236:${AUTHOR}:x`]])]);
    req.mockImplementationOnce(async function* () {
      yield* [];
      throw new DOMException('t', 'TimeoutError');
    });
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('error'));
  });
});
