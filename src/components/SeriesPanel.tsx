// ABOUTME: The reported series or video list: its title, its videos in order, and
// ABOUTME: per-video actions. A whole-series action never lives here (PR 2); every
// ABOUTME: action acts on one video, whose own author is the account told about it.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { NostrEvent } from '@nostrify/nostrify';
import { ChevronDown, ChevronRight, List } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { EventActions } from '@/components/EventActions';
import { ReportedListCard } from '@/components/ReportedListCard';
import { useSeries, type SeriesItem } from '@/hooks/useSeries';
import { useBannedEvents, listMembership } from '@/hooks/useRelayBanLists';
import { useMediaStatus } from '@/hooks/useMediaStatus';
import { extractMediaFiles } from '@/lib/adminApi';
import { extractEventTitle } from '@/lib/eventTitles';
import { episodeNumber, isSeriesList, otherItemCount } from '@/lib/series';
import { LIST_KIND, type ReportedList } from '../../shared/list-report';

function firstTagValue(event: NostrEvent, name: string): string | undefined {
  return event.tags.find((tag) => tag[0] === name)?.[1]?.trim() || undefined;
}

interface SeriesPanelProps {
  list: ReportedList;
  /** The version the report named. Shown when the newest version can't be read. */
  reportedVersion: NostrEvent | null;
  /** Passed to each video's actions so what is done there is also recorded on the list. */
  seriesAddress?: string;
  /** Slot for whole-series actions (a later change). Rendered in the header, unused here. */
  seriesActions?: ReactNode;
  onActionComplete?: () => void;
  /** Told the version shown whenever it changes, for a caller that acts on what is listed. */
  onShownVersion?: (version: NostrEvent | null) => void;
}

export function SeriesPanel({ list, reportedVersion, seriesAddress, seriesActions, onActionComplete, onShownVersion }: SeriesPanelProps) {
  const series = useSeries(list);
  const bannedEvents = useBannedEvents();

  const shown: NostrEvent | null = series.status === 'ready' ? series.version : reportedVersion;
  const isSeries = shown ? isSeriesList(shown) : false;
  const title = (shown && (firstTagValue(shown, 'title') || firstTagValue(shown, 'd'))) || 'Untitled list';
  const description = shown ? firstTagValue(shown, 'description') : undefined;
  const others = useMemo(() => (shown ? otherItemCount(shown) : 0), [shown]);
  useEffect(() => {
    onShownVersion?.(shown);
  }, [shown, onShownVersion]);

  const readError = reportedVersion
    ? "Showing the reported version; the newest version couldn't be read"
    : "The newest version couldn't be read";
  if (list.kind === LIST_KIND.people) {
    return (
      <>
        {shown && <ReportedListCard event={shown} />}
        {series.status === 'loading' && !shown && <p role="status">Loading people list…</p>}
        {series.status === 'error' && <p className="text-sm text-muted-foreground">{readError}</p>}
      </>
    );
  }

  return (
    <Card
      role="region"
      aria-label={isSeries ? 'Reported series' : 'Reported list'}
      className="border-amber-200 bg-amber-50/50 dark:bg-amber-950/20"
    >
      <CardHeader className="py-3">
        <CardTitle className="text-sm flex items-center gap-2 text-amber-700 dark:text-amber-400">
          <List className="h-4 w-4" />
          <span>{isSeries ? 'Series' : 'Video List'}</span>
          {seriesActions}
        </CardTitle>
      </CardHeader>
      <CardContent className="py-0 pb-3 space-y-2">
        <p className="text-base font-medium break-words">{title}</p>
        {description ? (
          <p className="text-sm whitespace-pre-wrap break-words">{description}</p>
        ) : (
          <p className="text-sm text-muted-foreground italic">No description</p>
        )}

        {series.status === 'loading' && (
          <div data-testid="series-loading" className="space-y-2">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        )}

        {series.status === 'error' && (
          <p className="text-sm text-muted-foreground">
            {readError}
          </p>
        )}

        {series.status === 'ready' && (
          <>
            <ol className="space-y-1">
              {series.items.map((item, index) => {
                const key = item.ref.kind === 'id' ? `e:${item.ref.id}` : `a:${item.ref.address}`;
                const number =
                  isSeries && item.ref.kind === 'address' ? episodeNumber(series.version, item.ref.address) : null;
                return (
                  <EpisodeRow
                    key={`${key}:${index}`}
                    item={item}
                    number={number}
                    byAnotherCreator={
                      !isSeries && item.event !== null && item.event.pubkey.toLowerCase() !== list.pubkey.toLowerCase()
                    }
                    bannedEvents={bannedEvents}
                    seriesAddress={seriesAddress}
                    onActionComplete={onActionComplete}
                  />
                );
              })}
            </ol>
            {series.moreCount > 0 && (
              <p className="text-xs text-muted-foreground">And {series.moreCount} more videos not shown</p>
            )}
            {others > 0 && (
              <p className="text-xs text-muted-foreground">
                {isSeries ? `${others} other items not shown` : `${others} other items (not videos) not shown`}
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function EpisodeRow({
  item,
  number,
  byAnotherCreator,
  bannedEvents,
  seriesAddress,
  onActionComplete,
}: {
  item: SeriesItem;
  number: number | null;
  byAnotherCreator: boolean;
  bannedEvents: ReturnType<typeof useBannedEvents>;
  seriesAddress?: string;
  onActionComplete?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { event } = item;

  if (!event) {
    return (
      <li className="text-sm text-muted-foreground">
        {number !== null && <span className="mr-2">{number}.</span>}
        This video couldn&apos;t be loaded. It may be banned or deleted.
      </li>
    );
  }

  const eventId = event.id.toLowerCase();
  // A list whose refresh failed confirms nothing: its "banned" can predate a
  // restore, so the row reads unknown, as the report pane's actions do.
  const banned = bannedEvents.isError ? null : listMembership(bannedEvents, (e) => e.id.toLowerCase() === eventId);
  // While the list is still being read (a first read, or a retry), an unknown
  // status is said as checking, not as a check that failed.
  const statusPending = bannedEvents.fetchStatus === 'fetching';
  const title = extractEventTitle(event) || 'Untitled video';

  return (
    <li className="text-sm">
      <button
        type="button"
        className="flex w-full items-center gap-2 text-left"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
        {number !== null && <span className="text-muted-foreground">{number}.</span>}
        <span className="break-words">{title}</span>
        {byAnotherCreator && <Badge variant="outline">By another creator</Badge>}
        {banned === true && <Badge variant="destructive">Banned</Badge>}
        {banned === null && <span className="text-xs text-muted-foreground">Ban status unknown</span>}
      </button>
      {open && (
        <EpisodeActions
          // Close any confirmation when the event or its moderation context changes.
          key={`${eventId}:${seriesAddress ?? ''}`}
          event={event}
          banned={banned}
          statusPending={statusPending}
          seriesAddress={seriesAddress}
          onActionComplete={onActionComplete}
        />
      )}
    </li>
  );
}

/** Mounted only for an opened row, so media status is read for one video, not a hundred. */
function EpisodeActions({
  event,
  banned,
  statusPending,
  seriesAddress,
  onActionComplete,
}: {
  event: NostrEvent;
  banned: boolean | null;
  statusPending: boolean;
  seriesAddress?: string;
  onActionComplete?: () => void;
}) {
  const files = useMemo(() => extractMediaFiles(event.content, event.tags), [event]);
  const allHashes = useMemo(() => [...files.media, ...files.thumbnails], [files]);
  const mediaStatus = useMediaStatus(allHashes);
  const videoStatuses = mediaStatus.results.filter((r) => files.media.includes(r.hash));

  return (
    <div className="mt-2 pl-5">
      <EventActions
        eventId={event.id.toLowerCase()}
        // The video's own author is told about a delete, never the list's.
        pubkey={event.pubkey}
        mediaHashes={files.media}
        thumbnailHashes={files.thumbnails}
        mediaHashStatuses={mediaStatus.results}
        isEventBanned={banned}
        statusPending={statusPending}
        hasBlockedMedia={videoStatuses.some((r) => r.isBlocked)}
        hasRestrictedMedia={videoStatuses.some((r) => r.isRestricted)}
        mediaStatusLoading={mediaStatus.isPending || mediaStatus.isFetching || mediaStatus.isPaused}
        onActionComplete={onActionComplete}
        seriesAddress={seriesAddress}
      />
    </div>
  );
}
