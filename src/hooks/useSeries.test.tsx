import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const { req } = vi.hoisted(() => ({ req: vi.fn() }));
vi.mock('@/hooks/useNostr', () => ({ useNostr: () => ({ nostr: { req } }) }));
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ config: { relayUrl: 'wss://relay.test' } }),
}));

vi.mock('@/lib/relayRead', async (orig) => {
  const m = await orig<typeof import('@/lib/relayRead')>();
  return { ...m, queryStrict: vi.fn(m.queryStrict) };
});

import { queryStrict } from '@/lib/relayRead';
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

function makeClient(retry: number | false = false) {
  return new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 0 } } });
}
function render(list: Parameters<typeof useSeries>[0] = LIST, client = makeClient()) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, ...renderHook(() => useSeries(list), { wrapper }) };
}

beforeEach(() => {
  req.mockReset();
  vi.mocked(queryStrict).mockClear();
});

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

  // A #d filter matches any d tag, so the relay can return another list by the
  // same author that carries this d as a second d tag, or one of another kind or
  // author. Only an event whose own coordinate is the requested one is a version.
  it.each([
    ['a second d tag', { id: '44'.repeat(32), pubkey: AUTHOR, kind: 30005, tags: [['d', 'other'], ['d', 'show'], ['series', 'true'], ['a', `34236:${AUTHOR}:wrong`]] }],
    ['another kind', { id: '55'.repeat(32), pubkey: AUTHOR, kind: 30000, tags: [['d', 'show'], ['a', `34236:${AUTHOR}:wrong`]] }],
    ['another author', { id: '66'.repeat(32), pubkey: OTHER, kind: 30005, tags: [['d', 'show'], ['series', 'true'], ['a', `34236:${AUTHOR}:wrong`]] }],
  ])('ignores a newer list matching only by %s', async (_why, impostor) => {
    relayReturns([
      listEvent([['series', 'true'], ['a', `34236:${AUTHOR}:right`]], 1, '11'.repeat(32)),
      { created_at: 99, content: '', sig: '', ...impostor },
    ], []);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const s = result.current as Extract<typeof result.current, { status: 'ready' }>;
    expect(s.version?.id).toBe('11'.repeat(32));
    expect(s.items.map((i) => i.ref.kind === 'address' && i.ref.d)).toEqual(['right']);
  });

  // The relay's coordinate skips a d tag with no value (funnelcake get_d_tag).
  it('reads a version, and an episode, whose first d tag has no value', async () => {
    const version = { ...listEvent([['series', 'true'], ['a', `34236:${AUTHOR}:ep1`]]), tags: [['d'], ['d', 'show'], ['series', 'true'], ['a', `34236:${AUTHOR}:ep1`]] };
    const episode = { ...video(AUTHOR, 'ep1'), tags: [['d'], ['d', 'ep1']] };
    relayReturns([version], [episode]);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const s = result.current as Extract<typeof result.current, { status: 'ready' }>;
    expect(s.items[0].event?.id).toBe(episode.id);
  });

  it('reads no version when the relay returns only impostors', async () => {
    relayReturns([{ id: '44'.repeat(32), pubkey: AUTHOR, created_at: 9, kind: 30005, tags: [['d', 'other'], ['d', 'show']], content: '', sig: '' }]);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('error'));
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
      { ids: [E], kinds: [21, 22, 34235, 34236] },
    ]);
  });

  it('never offers a non-video event a plain list names by id', async () => {
    // Fails if the id read keeps a returned event whose kind is not a video kind
    // (the panel would then give another creator's post a permanent-delete control).
    const E = 'c3'.repeat(32);
    const note = { id: E, pubkey: OTHER, created_at: 5, kind: 1, tags: [], content: 'a post', sig: '' };
    relayReturns([listEvent([['e', E]])], [note]);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const s = result.current as Extract<typeof result.current, { status: 'ready' }>;
    expect(s.items).toHaveLength(1);
    expect(s.items[0].event).toBeNull();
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

  it('reads only the list for a people list (non-30005), without a second read', async () => {
    // Fails if the kind-30005 gate on read 2 is removed.
    const people = { kind: 30000 as const, pubkey: AUTHOR, d: 'friends' };
    relayReturns([{ ...listEvent([['p', OTHER]]), kind: 30000, tags: [['d', 'friends'], ['a', `34236:${AUTHOR}:x`]] }]);
    const { result } = render(people);
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(req).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ status: 'ready', items: [], moreCount: 0 });
  });

  it('skips read 2 for a series with no episodes', async () => {
    // Fails if the empty-refs early return is removed.
    relayReturns([listEvent([['series', 'true'], ['a', `34236:${OTHER}:theirs`]])]);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(req).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ items: [], moreCount: 0 });
  });

  it('is loading, and reads nothing, with no list', async () => {
    // Fails if the query is enabled without a list.
    const { result } = render(null);
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current.status).toBe('loading');
    expect(req).not.toHaveBeenCalled();
  });

  it('keys the query by relay and list address and keeps it fresh for 60 s', async () => {
    // Fails if the relay or address leaves the key, or staleTime changes.
    relayReturns([listEvent([['series', 'true']])]);
    const { result, client } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const query = client.getQueryCache().getAll()[0];
    expect(query.queryKey).toEqual(['series', 'wss://relay.test', `30005:${AUTHOR}:show`]);
    expect(query.observers[0].options.staleTime).toBe(60_000);
  });

  it('passes a 5000 ms timeout to every read', async () => {
    // Fails if either read drops or changes the timeout.
    relayReturns([listEvent([['series', 'true'], ['a', `34236:${AUTHOR}:x`]])], []);
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const calls = vi.mocked(queryStrict).mock.calls;
    expect(calls).toHaveLength(2);
    for (const c of calls) expect(c[2]).toMatchObject({ timeoutMs: 5000 });
  });

  it('does not cache "no version" as a success, so a later read can find it', async () => {
    // Fails if read 1 finding nothing is returned as data instead of thrown.
    relayReturns([]);
    const first = render(LIST, makeClient(false));
    await waitFor(() => expect(first.result.current.status).toBe('error'));
    const state = first.client.getQueryCache().getAll()[0].state;
    expect(state.status).toBe('error');
    expect(state.data).toBeUndefined();

    relayReturns([], [listEvent([['series', 'true']])]);
    const retried = render(LIST, makeClient(1));
    await waitFor(() => expect(retried.result.current.status).toBe('ready'));
  });
});
