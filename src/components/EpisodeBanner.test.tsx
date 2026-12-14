// ABOUTME: Pins the episode banner: what it says for a found, missing, unreadable or
// ABOUTME: still-loading series, and when it offers a way to the series' queue item.

import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { EpisodeBanner } from './EpisodeBanner';
import type { SeriesState } from '@/hooks/useSeries';

const AUTHOR = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const SERIES_ADDRESS = `30005:${AUTHOR}:show`;

const seriesState = vi.hoisted(() => ({ value: { status: 'loading' } as SeriesState }));
const panelProps = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));
vi.mock('@/hooks/useSeries', () => ({ useSeries: () => seriesState.value }));
vi.mock('@/components/SeriesPanel', () => ({
  SeriesPanel: (props: Record<string, unknown>) => {
    panelProps.calls.push(props);
    return <div data-testid="series-panel" />;
  },
}));

const sig = 'f'.repeat(128);
function episode(d = 'vid-2'): NostrEvent {
  return {
    id: '1'.repeat(64), pubkey: AUTHOR, created_at: 1, kind: 34236, content: '', sig,
    tags: [['d', d], ['a', SERIES_ADDRESS, '', 'series']],
  };
}
function version(pubkey = AUTHOR, episodes = ['vid-1', 'vid-2']): NostrEvent {
  return {
    id: 'c'.repeat(64), pubkey, created_at: 2, kind: 30005, content: '', sig,
    tags: [['d', 'show'], ['title', 'My Show'], ['series', 'true'], ...episodes.map((e) => ['a', `34236:${AUTHOR}:${e}`])],
  };
}
const ready = (v: NostrEvent): SeriesState => ({ status: 'ready', version: v, items: [], moreCount: 0 });
const queueReport = (): NostrEvent => ({ id: '9'.repeat(64), pubkey: OTHER, created_at: 3, kind: 1984, tags: [], content: '', sig });

describe('EpisodeBanner', () => {
  beforeEach(() => {
    seriesState.value = { status: 'loading' };
    panelProps.calls = [];
  });

  it('shows Episode N of the series title', () => {
    seriesState.value = ready(version());
    render(<EpisodeBanner episode={episode('vid-2')} />);
    // Fails if the number is dropped or computed from the wrong address.
    expect(screen.getByText('Episode 2 of My Show')).toBeInTheDocument();
  });

  it('says it is marked as an episode when the list no longer holds it', () => {
    seriesState.value = ready(version(AUTHOR, ['vid-1']));
    render(<EpisodeBanner episode={episode('vid-2')} />);
    // Fails if a missing episode renders "Episode null" or the plain not-found line.
    expect(screen.getByText('Marked as an episode of My Show')).toBeInTheDocument();
  });

  it('says the series could not be found when the relay has no list at the address', () => {
    seriesState.value = { status: 'error' };
    render(<EpisodeBanner episode={episode()} />);
    expect(screen.getByText("Marked as an episode of a series that couldn't be found")).toBeInTheDocument();
  });

  it('uses the quiet line, not a banner, when the read fails', () => {
    seriesState.value = { status: 'error' };
    render(<EpisodeBanner episode={episode()} />);
    // Fails if an error renders "Episode".
    expect(screen.queryByText(/Episode \d/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /episodes/i })).not.toBeInTheDocument();
  });

  it('uses the quiet line when the list version is by another author', () => {
    seriesState.value = ready(version(OTHER));
    render(<EpisodeBanner episode={episode()} />);
    // Fails if the author comparison is removed (a foreign list would then be shown as the series).
    expect(screen.getByText("Marked as an episode of a series that couldn't be found")).toBeInTheDocument();
    expect(screen.queryByText(/My Show/)).not.toBeInTheDocument();
  });

  it('does not open a plain list as a series', () => {
    const plain = version();
    seriesState.value = ready({ ...plain, tags: plain.tags.filter(tag => tag[0] !== 'series') });
    render(<EpisodeBanner episode={episode()} seriesItem={queueReport()} onOpenSeriesItem={vi.fn()} />);

    expect(screen.getByText("Marked as an episode of a series that couldn't be found")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open series item' })).not.toBeInTheDocument();
  });

  it('does not claim the series is missing while the read is loading', () => {
    seriesState.value = { status: 'loading' };
    render(<EpisodeBanner episode={episode()} />);
    // Fails if loading falls through to the not-found line.
    expect(screen.queryByText(/couldn't be found/)).not.toBeInTheDocument();
    expect(screen.getByTestId('episode-banner-loading')).toHaveTextContent('Looking up the series…');
  });

  it("doesn't link to a queue item the queue doesn't hold", () => {
    seriesState.value = ready(version());
    render(<EpisodeBanner episode={episode()} onOpenSeriesItem={vi.fn()} />);
    // Fails if the button renders without a seriesItem.
    expect(screen.queryByRole('button', { name: 'Open series item' })).not.toBeInTheDocument();
  });

  it('opens the series queue item', () => {
    seriesState.value = ready(version());
    const onOpen = vi.fn();
    const item = queueReport();
    render(<EpisodeBanner episode={episode()} seriesItem={item} onOpenSeriesItem={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open series item' }));
    // Fails if the click passes anything but the queue's report.
    expect(onOpen).toHaveBeenCalledWith(item);
  });

  it('expands the series panel inline without a seriesAddress', () => {
    seriesState.value = ready(version());
    render(<EpisodeBanner episode={episode()} seriesItem={queueReport()} onOpenSeriesItem={vi.fn()} />);
    expect(screen.queryByTestId('series-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Show episodes/ }));
    expect(screen.getByTestId('series-panel')).toBeInTheDocument();
    // Fails if the banner passes seriesAddress (Ruling D): an episode's action would mark the series handled.
    expect(panelProps.calls[0].seriesAddress).toBeUndefined();
    expect(panelProps.calls[0].list).toEqual({ kind: 30005, pubkey: AUTHOR, d: 'show' });
  });

  it("hands the inline panel the pane's completion callback", () => {
    seriesState.value = ready(version());
    const onActionComplete = vi.fn();
    render(<EpisodeBanner episode={episode()} onActionComplete={onActionComplete} />);
    fireEvent.click(screen.getByRole('button', { name: /Show episodes/ }));
    // Fails if the banner drops the callback: an episode's ban list and media status would go stale.
    expect(panelProps.calls.at(-1)!.onActionComplete).toBe(onActionComplete);
  });

  it('numbers an episode whose first d tag has no value by its first valued d', () => {
    seriesState.value = ready(version());
    const e = episode();
    render(<EpisodeBanner episode={{ ...e, tags: [['d'], ...e.tags] }} />);
    // Fails if a bare ["d"] stops the read: the relay's coordinate skips it.
    expect(screen.getByText('Episode 2 of My Show')).toBeInTheDocument();
  });

  it('numbers an episode whose d tag has surrounding spaces by its exact address', () => {
    seriesState.value = ready(version(AUTHOR, ['vid-1', ' vid-2 ']));
    render(<EpisodeBanner episode={episode(' vid-2 ')} />);
    // Fails if d is trimmed before the lookup: the coordinate would no longer match.
    expect(screen.getByText('Episode 2 of My Show')).toBeInTheDocument();
  });
});
