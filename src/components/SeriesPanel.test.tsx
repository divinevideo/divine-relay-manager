// ABOUTME: Pins the series/video-list panel: episode rows, who each video's actions
// ABOUTME: address, and that nothing here can reach a video that isn't the opened one.

import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { SeriesPanel } from './SeriesPanel';
import type { SeriesState } from '@/hooks/useSeries';

const LIST_AUTHOR = 'a1'.repeat(32);
const OTHER_AUTHOR = 'b2'.repeat(32);
const LIST: { kind: 30005; pubkey: string; d: string } = { kind: 30005, pubkey: LIST_AUTHOR, d: 'show' };

const seriesState = vi.hoisted(() => ({ value: { status: 'loading' } as SeriesState }));
const banned = vi.hoisted(() => ({
  value: { isError: false, data: [] as { id: string }[] | undefined, fetchStatus: 'idle' as 'idle' | 'fetching' | 'paused' },
}));
const mediaCalls = vi.hoisted(() => ({ hashes: [] as string[][] }));
const actionProps = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));

vi.mock('@/hooks/useSeries', () => ({ useSeries: () => seriesState.value }));
vi.mock('@/hooks/useRelayBanLists', async (orig) => ({
  ...(await orig<typeof import('@/hooks/useRelayBanLists')>()),
  useBannedEvents: () => banned.value,
}));
vi.mock('@/hooks/useMediaStatus', () => ({
  useMediaStatus: (hashes: string[]) => {
    mediaCalls.hashes.push(hashes);
    return { results: [], isPending: false, isFetching: false, isPaused: false };
  },
}));
vi.mock('@/components/EventActions', () => ({
  EventActions: (props: Record<string, unknown>) => {
    actionProps.calls.push(props);
    return <div data-testid={`actions-${String(props.eventId).slice(0, 4)}`} />;
  },
}));

function video(idChar: string, pubkey: string, title: string, extraTags: string[][] = []): NostrEvent {
  return {
    id: idChar.repeat(64), pubkey, created_at: 1, kind: 34236,
    tags: [['d', `vid-${idChar}`], ['title', title], ...extraTags], content: '', sig: 'f'.repeat(128),
  };
}
function listEvent(tags: string[][]): NostrEvent {
  return { id: 'c'.repeat(64), pubkey: LIST_AUTHOR, created_at: 2, kind: 30005, tags, content: '', sig: 'f'.repeat(128) };
}
function ready(version: NostrEvent, items: { event: NostrEvent | null; address?: string; id?: string }[], moreCount = 0): SeriesState {
  return {
    status: 'ready', version, moreCount,
    items: items.map((i) => ({
      ref: i.id
        ? { kind: 'id' as const, id: i.id }
        : { kind: 'address' as const, address: i.address!, videoKind: 34236 as const, pubkey: i.address!.split(':')[1], d: i.address!.split(':')[2] },
      event: i.event,
    })),
  };
}
const addr = (pk: string, ch: string) => `34236:${pk}:vid-${ch}`;

const SERIES_TAGS = [['d', 'show'], ['title', 'My Show'], ['series', 'true']];
const seriesVersion = () => listEvent([...SERIES_TAGS, ['a', addr(LIST_AUTHOR, '1')], ['a', addr(LIST_AUTHOR, '2')]]);

function renderPanel(extra: Partial<React.ComponentProps<typeof SeriesPanel>> = {}) {
  return render(<SeriesPanel list={LIST} reportedVersion={listEvent(SERIES_TAGS)} {...extra} />);
}

beforeEach(() => {
  seriesState.value = { status: 'loading' };
  banned.value = { isError: false, data: [], fetchStatus: 'idle' };
  mediaCalls.hashes = [];
  actionProps.calls = [];
});

describe('SeriesPanel', () => {
  it('marks a series and lists its episodes in order', () => {
    seriesState.value = ready(seriesVersion(), [
      { event: video('1', LIST_AUTHOR, 'Pilot'), address: addr(LIST_AUTHOR, '1') },
      { event: video('2', LIST_AUTHOR, 'Second'), address: addr(LIST_AUTHOR, '2') },
    ]);
    renderPanel();
    const region = screen.getByRole('region', { name: 'Reported series' });
    expect(region).toHaveTextContent('Series');
    expect(region).toHaveTextContent('My Show');
    const rows = screen.getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('1.');
    expect(rows[0]).toHaveTextContent('Pilot');
    expect(rows[1]).toHaveTextContent('2.');
    expect(rows[1]).toHaveTextContent('Second');
  });

  it('says Video List, not Series, for a 30005 without the marker', () => {
    seriesState.value = ready(listEvent([['d', 'show'], ['title', 'Faves']]), []);
    renderPanel();
    const region = screen.getByRole('region', { name: 'Reported list' });
    expect(region).toHaveTextContent('Video List');
    expect(screen.queryByText('Series')).not.toBeInTheDocument();
  });

  it('shows a skeleton while loading, never an empty state', () => {
    renderPanel();
    expect(screen.getByTestId('series-loading')).toBeInTheDocument();
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  });

  it('reads media status only for the opened row', () => {
    // Fails if every row checks media status up front.
    const withMedia = video('1', LIST_AUTHOR, 'Pilot', [['imeta', `url https://m.example/${'9'.repeat(64)}.mp4`]]);
    seriesState.value = ready(seriesVersion(), [
      { event: withMedia, address: addr(LIST_AUTHOR, '1') },
      { event: video('2', LIST_AUTHOR, 'Second'), address: addr(LIST_AUTHOR, '2') },
    ]);
    renderPanel();
    expect(mediaCalls.hashes).toEqual([]);
    expect(screen.queryByTestId('actions-1111')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Pilot/ }));
    expect(screen.getByTestId('actions-1111')).toBeInTheDocument();
    expect(screen.queryByTestId('actions-2222')).not.toBeInTheDocument();
    expect(mediaCalls.hashes.length).toBeGreaterThan(0);
    expect(mediaCalls.hashes.every((h) => h.length === 1 && h[0] === '9'.repeat(64))).toBe(true);
  });

  it('remounts the action controls when an expanded address resolves to a new event', () => {
    const first = video('1', LIST_AUTHOR, 'Pilot');
    const address = addr(LIST_AUTHOR, '1');
    seriesState.value = ready(seriesVersion(), [{ event: first, address }]);
    const { rerender } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /Pilot/ }));
    const oldActions = screen.getByTestId('actions-1111');

    const replacement = { ...first, id: '2'.repeat(64) };
    seriesState.value = ready(seriesVersion(), [{ event: replacement, address }]);
    rerender(<SeriesPanel list={LIST} reportedVersion={null} />);

    expect(oldActions).not.toBeInTheDocument();
    expect(screen.getByTestId('actions-2222')).toBeInTheDocument();
  });

  it('shows Banned from the loaded banned-events list', () => {
    banned.value = { isError: false, data: [{ id: '1'.repeat(64) }], fetchStatus: 'idle' };
    seriesState.value = ready(seriesVersion(), [
      { event: video('1', LIST_AUTHOR, 'Pilot'), address: addr(LIST_AUTHOR, '1') },
      { event: video('2', LIST_AUTHOR, 'Second'), address: addr(LIST_AUTHOR, '2') },
    ]);
    renderPanel();
    const rows = screen.getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Banned');
    expect(rows[1]).not.toHaveTextContent('Banned');
    expect(rows[1]).not.toHaveTextContent('Ban status unknown');
  });

  it('says ban status is unknown when the list has not answered', () => {
    banned.value = { isError: true, data: undefined, fetchStatus: 'idle' };
    seriesState.value = ready(seriesVersion(), [{ event: video('1', LIST_AUTHOR, 'Pilot'), address: addr(LIST_AUTHOR, '1') }]);
    renderPanel();
    expect(screen.getByText('Ban status unknown')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Pilot/ }));
    expect(actionProps.calls.at(-1)?.isEventBanned).toBeNull();
    // Settled: the actions say the status could not be confirmed.
    expect(actionProps.calls.at(-1)?.statusPending).toBe(false);
  });

  // While the list is still being read (a first read, or a retry after a
  // failure), the actions say they are checking, not that the check failed.
  it.each([
    { name: 'a first read', value: { isError: false, data: undefined, fetchStatus: 'fetching' as const } },
    { name: 'a retry after a failed refresh', value: { isError: true, data: [{ id: '1'.repeat(64) }], fetchStatus: 'fetching' as const } },
  ])('tells the actions the status is still being checked during $name', ({ value }) => {
    banned.value = value;
    seriesState.value = ready(seriesVersion(), [{ event: video('1', LIST_AUTHOR, 'Pilot'), address: addr(LIST_AUTHOR, '1') }]);
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /Pilot/ }));
    expect(actionProps.calls.at(-1)?.isEventBanned).toBeNull();
    expect(actionProps.calls.at(-1)?.statusPending).toBe(true);
  });

  // A refresh that failed keeps the last list, which can predate a restore: its
  // "banned" is not confirmed, so the row neither says Banned nor offers only
  // Restore (EventActions keeps Ban and Delete for an unknown status).
  it('says ban status is unknown, not Banned, when a refresh failed and kept an older list naming the video', () => {
    banned.value = { isError: true, data: [{ id: '1'.repeat(64) }], fetchStatus: 'idle' };
    seriesState.value = ready(seriesVersion(), [{ event: video('1', LIST_AUTHOR, 'Pilot'), address: addr(LIST_AUTHOR, '1') }]);
    renderPanel();
    const row = screen.getByRole('listitem');
    expect(row).toHaveTextContent('Ban status unknown');
    expect(row).not.toHaveTextContent('Banned');
    fireEvent.click(screen.getByRole('button', { name: /Pilot/ }));
    expect(actionProps.calls.at(-1)?.isEventBanned).toBeNull();
  });

  it("offers no actions for an episode the relay didn't return, and never says it isn't banned", () => {
    // Fails if a null event renders EventActions or a "not banned" state.
    seriesState.value = ready(seriesVersion(), [{ event: null, address: addr(LIST_AUTHOR, '1') }]);
    renderPanel();
    const row = screen.getByRole('listitem');
    expect(row).toHaveTextContent("This video couldn't be loaded. It may be banned or deleted.");
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    fireEvent.click(row);
    expect(actionProps.calls).toEqual([]);
    expect(mediaCalls.hashes).toEqual([]);
    expect(row).not.toHaveTextContent(/not banned/i);
  });

  it("passes the series address to each video's actions", () => {
    seriesState.value = ready(seriesVersion(), [{ event: video('1', LIST_AUTHOR, 'Pilot'), address: addr(LIST_AUTHOR, '1') }]);
    renderPanel({ seriesAddress: `30005:${LIST_AUTHOR}:show` });
    fireEvent.click(screen.getByRole('button', { name: /Pilot/ }));
    expect(actionProps.calls.at(-1)?.seriesAddress).toBe(`30005:${LIST_AUTHOR}:show`);
    expect(actionProps.calls.at(-1)?.eventId).toBe('1'.repeat(64));
  });

  it("lists every video of a plain list with its actions, marking another creator's video", () => {
    // Fails if plain lists keep the series-only rule, or if pubkey is the list author's.
    const mine = video('1', LIST_AUTHOR, 'Mine');
    const theirs = video('2', OTHER_AUTHOR, 'Theirs');
    seriesState.value = ready(listEvent([['d', 'show'], ['title', 'Faves']]), [
      { event: mine, address: addr(LIST_AUTHOR, '1') },
      { event: theirs, address: addr(OTHER_AUTHOR, '2') },
    ]);
    renderPanel();
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toHaveTextContent('By another creator');
    expect(rows[1]).toHaveTextContent('By another creator');
    expect(rows[0]).not.toHaveTextContent(/^1\./);
    fireEvent.click(screen.getByRole('button', { name: /Theirs/ }));
    expect(actionProps.calls.at(-1)?.pubkey).toBe(OTHER_AUTHOR);
    expect(actionProps.calls.at(-1)?.pubkey).not.toBe(LIST_AUTHOR);
  });

  it('does not mark a series episode as by another creator', () => {
    // Fails if the series branch applies the plain-list rule (drop `!isSeries` in byAnotherCreator).
    seriesState.value = ready(seriesVersion(), [
      { event: video('1', LIST_AUTHOR, 'Pilot'), address: addr(LIST_AUTHOR, '1') },
      { event: video('2', OTHER_AUTHOR, 'Stray'), address: addr(OTHER_AUTHOR, '2') },
    ]);
    renderPanel();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByText('By another creator')).not.toBeInTheDocument();
  });

  it('titles a list with neither a title nor a d tag "Untitled list"', () => {
    // Fails if the title fallback chain loses its last step.
    seriesState.value = { status: 'error' };
    renderPanel({ reportedVersion: listEvent([]) });
    expect(screen.getByText('Untitled list')).toBeInTheDocument();
  });

  it('titles a list by its d tag when it has no title', () => {
    seriesState.value = { status: 'error' };
    renderPanel({ reportedVersion: listEvent([['d', 'just-d']]) });
    expect(screen.getByText('just-d')).toBeInTheDocument();
  });

  it('falls back to the reported version and says so', () => {
    seriesState.value = { status: 'error' };
    renderPanel();
    expect(screen.getByText("Showing the reported version; the newest version couldn't be read")).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Reported series' })).toHaveTextContent('My Show');
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  });

  it('notes videos beyond the cap', () => {
    seriesState.value = ready(seriesVersion(), [], 7);
    renderPanel();
    expect(screen.getByText('And 7 more videos not shown')).toBeInTheDocument();
  });

  it('words other items for a series without saying they are not videos', () => {
    const v = listEvent([...SERIES_TAGS, ['a', addr(OTHER_AUTHOR, '9')], ['e', '5'.repeat(64)]]);
    seriesState.value = ready(v, []);
    renderPanel();
    expect(screen.getByText('2 other items not shown')).toBeInTheDocument();
  });

  it('words other items for a plain list as not videos', () => {
    const v = listEvent([['d', 'show'], ['a', `30023:${OTHER_AUTHOR}:post`]]);
    seriesState.value = ready(v, []);
    renderPanel();
    expect(screen.getByText('1 other items (not videos) not shown')).toBeInTheDocument();
  });
});
