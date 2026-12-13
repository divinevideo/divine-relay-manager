// ABOUTME: A line above a reported video that says which series it is marked as an
// ABOUTME: episode of, with a way into the series' queue item and its episode list.

import { useState } from 'react';
import type { NostrEvent } from '@nostrify/nostrify';
import { ChevronDown, ChevronRight, List } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SeriesPanel } from '@/components/SeriesPanel';
import { useSeries } from '@/hooks/useSeries';
import { episodeNumber, episodeSeriesAddress } from '@/lib/series';
import { parseListAddress } from '../../shared/list-report';

interface EpisodeBannerProps {
  episode: NostrEvent;
  /** The queue's report for the series' own row, when the queue holds one. */
  seriesItem?: NostrEvent;
  onOpenSeriesItem?: (report: NostrEvent) => void;
  /** The host pane's refresh after an action, for the inline panel's episode actions. */
  onActionComplete?: () => void;
}

function tagValue(event: NostrEvent, name: string): string | undefined {
  return event.tags.find((t) => t[0] === name)?.[1]?.trim() || undefined;
}

export function EpisodeBanner({ episode, seriesItem, onOpenSeriesItem, onActionComplete }: EpisodeBannerProps) {
  const [expanded, setExpanded] = useState(false);
  const address = episodeSeriesAddress(episode);
  const list = address ? parseListAddress(address) : null;
  const series = useSeries(list);

  if (!address || !list) return null;

  // Quiet while the read settles: never claim the series is missing before we know.
  if (series.status === 'loading') {
    return <p data-testid="episode-banner-loading" className="text-sm text-muted-foreground">Looking up the series…</p>;
  }

  // The author check guards against a version not by the episode's author. The
  // relay read filters by author, so this is defensive against the hook's contract.
  if (series.status === 'error' || series.version.pubkey.toLowerCase() !== episode.pubkey.toLowerCase()) {
    return (
      <p className="text-sm text-muted-foreground">
        Marked as an episode of a series that couldn&apos;t be found
      </p>
    );
  }

  const title = tagValue(series.version, 'title') || tagValue(series.version, 'd') || 'Untitled series';
  // The raw d: it is part of the episode's coordinate, so trimming it would miss
  // an episode whose d starts or ends with a space. Only display text is trimmed.
  const d = episode.tags.find((t) => t[0] === 'd')?.[1];
  const number = d ? episodeNumber(series.version, `${episode.kind}:${episode.pubkey.toLowerCase()}:${d}`) : null;

  return (
    <div role="region" aria-label="Episode of a series" className="rounded-md border border-amber-200 bg-amber-50/50 px-3 py-2 dark:bg-amber-950/20 space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <List className="h-4 w-4 text-amber-700 dark:text-amber-400" />
        <span className="break-words">
          {number !== null ? `Episode ${number} of ${title}` : `Marked as an episode of ${title}`}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded((e) => !e)}
        >
          {expanded ? <ChevronDown className="h-3 w-3 mr-1" /> : <ChevronRight className="h-3 w-3 mr-1" />}
          {expanded ? 'Hide episodes' : 'Show episodes'}
        </Button>
        {seriesItem && onOpenSeriesItem && (
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenSeriesItem(seriesItem)}>
            Open series item
          </Button>
        )}
      </div>
      {/* No seriesAddress: an action taken from an episode's own report must not mark the series item handled. */}
      {expanded && <SeriesPanel list={list} reportedVersion={series.version} onActionComplete={onActionComplete} />}
    </div>
  );
}
