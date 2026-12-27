import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useInfiniteQuery, useMutation, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useNostr } from "@/hooks/useNostr";
import { useAuthor } from "@/hooks/useAuthor";
import { useToast } from "@/hooks/useToast";
import { nip19 } from "nostr-tools";
import { getKindInfo, getKindCategory, VIDEO_KINDS } from "@/lib/kindNames";
import { useAdminApi } from "@/hooks/useAdminApi";
import { useBannedEvents } from "@/hooks/useRelayBanLists";
import { invalidateBannedEvents, invalidateDecisionReads } from "@/lib/queueInvalidation";
import { queueEventAudit } from "@/lib/eventAuditQueue";
import { showLateResult } from "@/lib/lateResultToast";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ScrollArea } from "@/components/ui/scroll-area";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { EventDetail } from "@/components/EventDetail";
import { BulkDeleteByKind } from "@/components/BulkDeleteByKind";
import { getProfileUrl, isHex64, RECENT_CONTENT_KINDS } from "@/lib/constants";
import { getCommentTarget } from "@/lib/commentActivity";
import { parseSearchInput } from "@/lib/searchInput";
import { withAuditNote } from "@/lib/auditNote";
import { useEventTitles, type ResolvedTarget } from "@/hooks/useEventTitles";
import { CommentParentLink } from "@/components/CommentParentLink";
import { Checkbox } from "@/components/ui/checkbox";
import {
  FileText,
  MoreVertical,
  Shield,
  ShieldX,
  ShieldCheck,
  User,
  Clock,
  Hash,
  RefreshCw,
  Ban,
  CheckCircle,
  Copy,
  AlertTriangle,
  Eye,
  Search,
  Flag,
  Image,
  Video,
  UserPlus,
  Loader2,
  XCircle,
} from "lucide-react";
import { NoRelayProfileIcon } from "@/components/NoRelayProfileIcon";
import type { NostrEvent } from "@nostrify/nostrify";
import { getReportTagId } from "../../shared/report-target";

interface EventsListProps {
  relayUrl: string;
}

interface EventWithModeration extends NostrEvent {
  moderationStatus?: 'banned';
  moderationReason?: string;
}

function EventCard({
  event,
  isSelected,
  onSelect,
  onModerate,
  parentLink,
}: {
  event: EventWithModeration;
  isSelected: boolean;
  onSelect: () => void;
  onModerate: (eventId: string, action: 'allow' | 'ban', reason?: string) => void;
  /** Resolved NIP-22 parent for a kind-1111 row's "on <parent>" link (#164 A). */
  parentLink?: ResolvedTarget;
}) {
  const author = useAuthor(event.pubkey);
  const [moderationDialogOpen, setModerationDialogOpen] = useState(false);
  const [moderationAction, setModerationAction] = useState<'allow' | 'ban'>('ban');
  const [moderationReason, setModerationReason] = useState('');

  const metadata = author.data?.metadata;
  // Undefined until the profile lookup answers; the globe waits for a definite "none".
  const isFunnelcakeUser = author.data?.isFunnelcakeUser;
  const displayName = metadata?.name || nip19.npubEncode(event.pubkey).slice(0, 12) + '...';
  const profileImage = metadata?.picture;
  const profileUrl = (() => {
    try {
      return getProfileUrl(nip19.npubEncode(event.pubkey), isFunnelcakeUser ?? false);
    } catch {
      return undefined;
    }
  })();

  const kindInfo = getKindInfo(event.kind);
  const _category = getKindCategory(event.kind);

  const handleModerate = () => {
    onModerate(event.id!, moderationAction, moderationReason.trim() || undefined);
    setModerationDialogOpen(false);
    setModerationReason('');
  };

  const formatTimestamp = (timestamp: number) => {
    return new Date(timestamp * 1000).toLocaleString();
  };

  const truncateContent = (content: string, maxLength: number = 100) => {
    if (content.length <= maxLength) return content;
    return content.slice(0, maxLength) + '...';
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
  };

  return (
    <>
      <div
        className={`p-3 border rounded-lg cursor-pointer transition-colors mb-2 ${
          isSelected
            ? 'border-primary bg-primary/5 ring-1 ring-primary'
            : 'hover:bg-muted/50'
        }`}
        onClick={onSelect}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <a href={profileUrl} target="_blank" rel="noopener noreferrer" className="hover:opacity-80 shrink-0" onClick={(e) => e.stopPropagation()}>
              {profileImage ? (
                <img
                  src={profileImage}
                  alt={displayName}
                  className="w-8 h-8 rounded-full object-cover"
                />
              ) : (
                <div className="w-8 h-8 rounded-full bg-gray-200 dark:bg-gray-700 flex items-center justify-center">
                  <User className="h-4 w-4 text-gray-500" />
                </div>
              )}
            </a>
            <div className="min-w-0">
              <a href={profileUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:opacity-80" onClick={(e) => e.stopPropagation()}>
                <p className="font-medium text-sm truncate">{displayName}</p>
                {isFunnelcakeUser === false && <NoRelayProfileIcon />}
              </a>
              <p className="text-xs text-muted-foreground font-mono">
                {(() => {
                  try {
                    const npub = nip19.npubEncode(event.pubkey);
                    return `${npub.slice(0, 12)}...`;
                  } catch {
                    return `${event.pubkey.slice(0, 12)}...`;
                  }
                })()}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <Badge variant="outline" className="text-xs">
              {kindInfo.name}
            </Badge>
            {event.moderationStatus && (
              <Badge
                variant="destructive"
                className="text-xs"
              >
                {event.moderationStatus}
              </Badge>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button aria-label="Event actions" variant="ghost" size="sm" onClick={(e) => e.stopPropagation()}>
                  <MoreVertical className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem onClick={(e) => { e.stopPropagation(); onSelect(); }}>
                  <Eye className="h-4 w-4 mr-2" />
                  View Details
                </DropdownMenuItem>
                <DropdownMenuItem onClick={(e) => { e.stopPropagation(); setModerationDialogOpen(true); }}>
                  <Shield className="h-4 w-4 mr-2" />
                  Moderate Event
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={(e) => { e.stopPropagation(); copyToClipboard(event.id!); }}>
                  <Copy className="h-4 w-4 mr-2" />
                  Copy Event ID
                </DropdownMenuItem>
                <DropdownMenuItem onClick={(e) => { e.stopPropagation(); copyToClipboard(event.pubkey); }}>
                  <User className="h-4 w-4 mr-2" />
                  Copy Pubkey
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {event.content ? (
          <p className="text-sm mt-2 text-muted-foreground truncate">
            {event.kind === 0 ? (() => {
              try {
                const meta: unknown = JSON.parse(event.content);
                // Not a JSON object, so there are no fields to show
                if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
                  return truncateContent(event.content);
                }
                // A field holds whatever JSON value its author wrote; only text is shown
                const fields = meta as Record<string, unknown>;
                const text = (key: string) => {
                  const value = fields[key];
                  return typeof value === 'string' ? value : undefined;
                };
                const displayName = text('display_name');
                const about = text('about');
                const nip05 = text('nip05');
                const parts: string[] = [];
                if (displayName) parts.push(displayName);
                if (about) parts.push(about);
                else if (nip05) parts.push(nip05);
                return parts.join(' — ') || 'Profile update';
              } catch {
                return truncateContent(event.content);
              }
            })() : truncateContent(event.content)}
          </p>
        ) : (() => {
          // For events with no text content, show media/title info from tags
          const imeta = event.tags.find(t => t[0] === 'imeta');
          const title = event.tags.find(t => t[0] === 'title')?.[1];
          const duration = event.tags.find(t => t[0] === 'duration')?.[1];
          if (imeta) {
            const mimeType = imeta.find(p => p.startsWith('m '))?.slice(2);
            const isVideo = mimeType?.startsWith('video/');
            return (
              <p className="text-sm mt-2 text-muted-foreground truncate flex items-center gap-1">
                {isVideo ? <Video className="h-3 w-3 shrink-0" /> : <Image className="h-3 w-3 shrink-0" />}
                {title || (isVideo ? 'Video' : 'Media')}
                {duration && <span className="text-xs">({duration}s)</span>}
              </p>
            );
          }
          return null;
        })()}

        <div className="flex items-center justify-between mt-2 text-xs text-muted-foreground gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <span className="flex items-center gap-1 shrink-0">
              <Clock className="h-3 w-3" />
              {formatTimestamp(event.created_at)}
            </span>
            <span className="flex items-center gap-1 font-mono shrink-0">
              <Hash className="h-3 w-3" />
              {event.id?.slice(0, 8)}...
            </span>
            {event.kind === 1111 && (
              <span onClick={(e) => e.stopPropagation()} className="min-w-0">
                <CommentParentLink resolved={parentLink} />
              </span>
            )}
          </div>
          {event.tags.length > 0 && (
            <span className="shrink-0">{event.tags.length} tags</span>
          )}
        </div>

        {event.moderationReason && (
          <div className="mt-2 p-2 bg-destructive/10 rounded text-xs text-destructive">
            <AlertTriangle className="h-3 w-3 inline mr-1" />
            {event.moderationReason}
          </div>
        )}
      </div>

      {/* Moderation Dialog */}
      <Dialog open={moderationDialogOpen} onOpenChange={setModerationDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Moderate Event</DialogTitle>
            <DialogDescription>
              Choose an action for this event. This will affect how it's handled by your relay.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label>Action</Label>
              <Select value={moderationAction} onValueChange={(value: 'allow' | 'ban') => setModerationAction(value)}>
                <SelectTrigger className="mt-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="allow">
                    <div className="flex items-center space-x-2">
                      <CheckCircle className="h-4 w-4 text-green-600" />
                      <span>Allow Event</span>
                    </div>
                  </SelectItem>
                  <SelectItem value="ban">
                    <div className="flex items-center space-x-2">
                      <Ban className="h-4 w-4 text-red-600" />
                      <span>Ban Event</span>
                    </div>
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="moderation-reason">Reason (optional)</Label>
              <Textarea
                id="moderation-reason"
                value={moderationReason}
                onChange={(e) => setModerationReason(e.target.value)}
                placeholder="Enter reason for this moderation action"
                className="mt-1"
              />
            </div>
            <div className="bg-muted p-3 rounded-lg">
              <p className="text-sm font-medium">Event Details:</p>
              <p className="text-xs text-muted-foreground mt-1">
                ID: {event.id}<br/>
                Kind: {event.kind}<br/>
                Author: {event.pubkey}<br/>
                Created: {formatTimestamp(event.created_at)}
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModerationDialogOpen(false)}>
              Cancel
            </Button>
            <Button 
              onClick={handleModerate}
              variant={moderationAction === 'ban' ? 'destructive' : 'default'}
            >
              {moderationAction === 'allow' ? (
                <>
                  <ShieldCheck className="h-4 w-4 mr-2" />
                  Allow Event
                </>
              ) : (
                <>
                  <ShieldX className="h-4 w-4 mr-2" />
                  Ban Event
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// A query with no `kinds` makes the relay merge the whole events table, so
// "All Events" is opt-in. The plain list defaults to the app's video kinds; the
// author view (?pubkey=) also shows activity like comments, reposts and reactions.
const VIDEO_KINDS_FILTER = VIDEO_KINDS.join(',');
const RECENT_ACTIVITY_FILTER = [...RECENT_CONTENT_KINDS, 7].join(',');

export function EventsList({ relayUrl }: EventsListProps) {
  const { nostr } = useNostr();
  const { toast } = useToast();
  const api = useAdminApi();
  const { callRelayRpc, verifyEventDeleted } = api;
  const { getModeratorToken } = useCurrentUser();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [isVerifying, setIsVerifying] = useState(false);
  const [verificationResult, setVerificationResult] = useState<{
    eventId: string;
    success: boolean;
    message: string;
  } | null>(null);

  const [kindFilter, setKindFilter] = useState<string | null>(null);
  const [limit, setLimit] = useState(20);
  const [customKind, setCustomKind] = useState('');
  const [selectedEvent, setSelectedEvent] = useState<NostrEvent | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [committedSearch, setCommittedSearch] = useState('');
  const searchMode = useMemo(() => parseSearchInput(committedSearch), [committedSearch]);
  // Direct-lookup mode: a committed id/nevent/naddr replaces the list with the
  // single-event pane, driven by the dedicated lookup query below.
  const isDirectLookup = searchMode.type === 'event_id' || searchMode.type === 'address';
  // The live typed input's shape (committedSearch is only set on Enter/commit,
  // so the instant substring filter must key off what's being typed, not the
  // committed value). Only free text substring-filters; a typed id/pubkey/naddr
  // resolves via its dedicated query instead.
  const typedIsText = useMemo(() => parseSearchInput(searchQuery).type === 'text', [searchQuery]);
  const [filterHasReports, setFilterHasReports] = useState(false);
  const [filterNewUsers, setFilterNewUsers] = useState(false);
  const [filterHasMedia, setFilterHasMedia] = useState(false);
  const [filterByPubkey, setFilterByPubkey] = useState<string | null>(
    searchParams.get('pubkey')
  );

  // "Show all kinds" is an author-view escape hatch. When the author filter
  // changes or clears, drop it back to the context default (kinds-scoped), in
  // the same batch as the author change so no no-kinds list query slips out.
  const changeAuthorFilter = useCallback((pubkey: string | null) => {
    setFilterByPubkey(pubkey);
    setKindFilter(k => (k === 'all' ? null : k));
  }, []);

  // Sync URL params with filterByPubkey state
  useEffect(() => {
    const pubkeyParam = searchParams.get('pubkey');
    if (pubkeyParam !== filterByPubkey) {
      changeAuthorFilter(pubkeyParam);
    }
  }, [searchParams, filterByPubkey, changeAuthorFilter]);

  // #164 A: an internal parent link routes here as /events?event=<nevent|naddr>.
  // Seed the search from it (both the box and the committed value, so the clear
  // affordance shows), then consume the param — leaving it in the URL would make
  // the effect re-fire and revert every later clear/re-search back to this event.
  useEffect(() => {
    const eventParam = searchParams.get('event');
    if (!eventParam) return;
    setSearchQuery(eventParam);
    setCommittedSearch(eventParam);
    const next = new URLSearchParams(searchParams);
    next.delete('event');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  // Update URL when filterByPubkey changes
  const updatePubkeyFilter = (pubkey: string | null) => {
    changeAuthorFilter(pubkey);
    if (pubkey) {
      setSearchParams({ pubkey });
    } else {
      setSearchParams({});
    }
  };

  const commitSearch = () => {
    const parsed = parseSearchInput(searchQuery);
    if (parsed.type === 'pubkey') {
      // Route pubkey search through the existing filter mechanism
      updatePubkeyFilter(parsed.hex);
      setSearchQuery('');
      setCommittedSearch('');
    } else {
      setCommittedSearch(searchQuery);
    }
  };

  const clearSearch = () => {
    setSearchQuery('');
    setCommittedSearch('');
  };

  // ?event= is seeded into the search by an effect after the first render; until
  // then isDirectLookup is still false, which would let one list query slip out.
  const hasPendingEventParam = !!searchParams.get('event');
  // null = the moderator has not picked a kind, so the default follows context
  const effectiveKindFilter = kindFilter ?? (filterByPubkey ? RECENT_ACTIVITY_FILTER : VIDEO_KINDS_FILTER);
  const isCustomKind = effectiveKindFilter === 'custom';
  // Strict: parseInt would accept '1abc' and '-5'; range is NIP-01 0-65535. null = nothing valid yet.
  const customKindNumber = isCustomKind && /^\d+$/.test(customKind.trim()) && parseInt(customKind.trim(), 10) <= 65535
    ? parseInt(customKind.trim(), 10)
    : null; // NIP-01 kinds are 0-65535
  const awaitingCustomKind = isCustomKind && customKindNumber === null;
  const listHidden = isDirectLookup || hasPendingEventParam;
  const listEnabled = !!relayUrl && !!nostr && !listHidden && !awaitingCustomKind;
  const listQueryKey = useMemo(
    () => ['relay-events', relayUrl, effectiveKindFilter, limit, customKindNumber, filterByPubkey] as const,
    [relayUrl, effectiveKindFilter, limit, customKindNumber, filterByPubkey],
  );

  useEffect(() => {
    // Disabling a query stops new automatic fetches. Cancel a refetch already
    // in progress so it can't request older pages during a direct lookup.
    if (listHidden) void queryClient.cancelQueries({ queryKey: listQueryKey, exact: true });
  }, [listHidden, listQueryKey, queryClient]);

  // Ref for scroll viewport (infinite scroll)
  const scrollViewportRef = useRef<HTMLDivElement>(null);

  // Query for recent events with infinite scroll
  const {
    data: eventsData,
    isLoading: loadingEvents,
    isFetching: fetchingEvents,
    error: eventsError,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    queryKey: listQueryKey,
    queryFn: async ({ pageParam, signal: querySignal }) => {
      // An incomplete custom filter cannot issue a list request.
      if (awaitingCustomKind) return [];
      const signal = AbortSignal.any([querySignal, AbortSignal.timeout(10000)]);

      const filter: { limit: number; kinds?: number[]; until?: number; authors?: string[] } = { limit };

      // Filter by pubkey if set (from URL param or profile link)
      if (filterByPubkey) {
        filter.authors = [filterByPubkey];
      }

      // Use `until` for pagination - fetch events older than the last one
      if (pageParam) {
        filter.until = pageParam;
      }

      if (customKindNumber !== null) {
        filter.kinds = [customKindNumber];
      } else if (effectiveKindFilter !== 'all') {
        filter.kinds = effectiveKindFilter.split(',').map(k => parseInt(k, 10));
      }

      const events = await nostr.query([filter], { signal });
      // The pool returns partial results on timeout. Profile reads fan out to
      // multiple relays, so keep any profiles that answered while others stalled.
      const hasPartialProfiles = filter.kinds?.length === 1 && filter.kinds[0] === 0 && events.length > 0;
      if (!hasPartialProfiles) signal.throwIfAborted();
      return events.sort((a, b) => b.created_at - a.created_at);
    },
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (lastPage) => {
      // Get the oldest event's timestamp for the next page
      if (lastPage.length === 0) return undefined;
      const oldestEvent = lastPage[lastPage.length - 1];
      // Return timestamp - 1 to get events strictly before this one
      return oldestEvent.created_at - 1;
    },
    enabled: listEnabled,
    // Reopening a cached view should not reload every page. Explicit refresh
    // and invalidation after a moderation action still update the list.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

  // Loading more pages is not a refresh, so it does not spin the button.
  const refreshing = fetchingEvents && !isFetchingNextPage;

  // Keep the first page visible during Refresh and discard older pages only
  // for the current filter so they are not refetched one by one.
  const refreshList = () => {
    // Manual fetches bypass the query's enabled option.
    if (!listEnabled) return;
    if (scrollViewportRef.current) scrollViewportRef.current.scrollTop = 0;
    queryClient.setQueryData<InfiniteData<NostrEvent[], number | undefined>>(
      listQueryKey,
      (data) => data && { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
    );
    void refetch();
  };

  // Direct event lookup by ID (separate from infinite scroll)
  // Tries normal relay query first, then falls back to getbannedevent RPC
  const { data: directEventLookup, isLoading: isLoadingDirectEvent, error: directEventError } = useQuery({
    // relayUrl in the key: the QueryClient is a singleton while the relay
    // swaps per environment — without it a repeated lookup can serve the
    // other environment's result for the staleTime window
    queryKey: ['event-search', relayUrl, committedSearch, searchMode.type],
    queryFn: async ({ signal }) => {
      const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);

      if (searchMode.type === 'event_id') {
        // Try normal relay query first
        const events = await nostr.query([{ ids: [searchMode.hex] }], { signal: timeoutSignal });
        if (events[0]) return { event: events[0], banned: false };

        // Fallback: check if it's a banned event via management API
        try {
          const bannedEvent = await callRelayRpc<NostrEvent>('getbannedevent', [searchMode.hex]);
          if (bannedEvent) return { event: bannedEvent, banned: true };
        } catch {
          // Not banned or RPC failed
        }
        return null;
      }

      if (searchMode.type === 'address') {
        // Addressable video parents scope by kind+author+d, not by id (#164 A).
        // Live relay only — no banned fallback is possible here: getbannedevent
        // takes an event id and the relay has no by-coordinate banned lookup
        // (divine-funnelcake#649 tracks adding one). In practice comments carry
        // an E root tag (both Divine clients always write one; getCommentTarget
        // prefers it), so parent links route through the id branch above and
        // this A-only path is a rare degraded case.
        const events = await nostr.query(
          [{ kinds: [searchMode.addressKind], authors: [searchMode.pubkey], '#d': [searchMode.identifier], limit: 1 }],
          { signal: timeoutSignal },
        );
        return events[0] ? { event: events[0], banned: false } : null;
      }

      return null;
    },
    enabled: isDirectLookup && !!nostr,
    staleTime: 60 * 1000,
  });

  // Auto-select found event in detail pane
  useEffect(() => {
    if (directEventLookup?.event && isDirectLookup) {
      setSelectedEvent(directEventLookup.event);
    }
  }, [directEventLookup, isDirectLookup]);

  // Flatten all pages into a single events array
  const events = useMemo(() => eventsData?.pages.flat() ?? [], [eventsData?.pages]);

  const canLoadOlder = listEnabled && hasNextPage;
  const loadOlderEvents = useCallback(() => {
    if (canLoadOlder && !fetchingEvents) void fetchNextPage({ cancelRefetch: false });
  }, [canLoadOlder, fetchingEvents, fetchNextPage]);

  // Load older events on scroll. The button also works when the visible rows
  // are too short to scroll, including after a refresh or client-side filter.
  useEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!canLoadOlder || !viewport) return;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = viewport;
      if (scrollTop > 0 && scrollHeight - scrollTop - clientHeight < 200) {
        loadOlderEvents();
      }
    };

    viewport.addEventListener('scroll', handleScroll);
    return () => viewport.removeEventListener('scroll', handleScroll);
  }, [canLoadOlder, loadOlderEvents]);

  // Query for banned events to mark them
  const { data: bannedEvents } = useBannedEvents({ enabled: !!relayUrl });

  // Query for all reports to check which users/events have been reported
  const { data: allReports } = useQuery({
    queryKey: ['all-reports', relayUrl],
    queryFn: async () => {
      const signal = AbortSignal.timeout(5000);
      const reports = await nostr.query([{ kinds: [1984], limit: 500 }], { signal });
      return reports;
    },
    enabled: filterHasReports,
    staleTime: 60000,
  });

  // Build sets of reported event IDs and pubkeys (memoized to avoid rebuild on every render)
  const { reportedEventIds, reportedPubkeys } = useMemo(() => {
    const eventIds = new Set<string>();
    const pubkeys = new Set<string>();
    if (allReports) {
      for (const report of allReports) {
        // The post and account the queue reads (#160), lowercased: a
        // reporter's client can spell an id in uppercase (#315), and relay
        // events carry it lowercase.
        const eventId = getReportTagId(report, 'e');
        if (typeof eventId === 'string') eventIds.add(eventId);
        const pubkey = getReportTagId(report, 'p');
        if (typeof pubkey === 'string') pubkeys.add(pubkey);
      }
    }
    return { reportedEventIds: eventIds, reportedPubkeys: pubkeys };
  }, [allReports]);

  // Helper to check if event has media (content URLs or imeta tags)
  const hasMedia = (content: string, tags?: string[][]): boolean => {
    const mediaPattern = /https?:\/\/[^\s]+\.(jpg|jpeg|png|gif|webp|mp4|webm|mov)/i;
    if (mediaPattern.test(content)) return true;
    if (tags?.some(t => t[0] === 'imeta')) return true;
    return false;
  };

  // Helper to check if user is "new" (created within last 7 days based on event timestamp)
  // Pre-compute oldest event per pubkey to avoid O(n²) scanning
  const oldestByPubkey = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of events || []) {
      const current = map.get(e.pubkey);
      if (current === undefined || e.created_at < current) {
        map.set(e.pubkey, e.created_at);
      }
    }
    return map;
  }, [events]);

  const isNewUser = (pubkey: string): boolean => {
    const oldest = oldestByPubkey.get(pubkey);
    if (oldest === undefined) return true;
    const sevenDaysAgo = Date.now() / 1000 - (7 * 24 * 60 * 60);
    return oldest > sevenDaysAgo;
  };

  // Mutation for event moderation
  const moderateEventMutation = useMutation({
    mutationFn: async ({ eventId, action, reason }: { eventId: string; action: 'allow' | 'ban'; reason?: string }) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      let applied: { reason?: string; recorded: boolean; reconciled: boolean };
      if (action === 'allow') {
        const allowReason = reason || 'Allowed from event list';
        const result = await act.restoreEvent(eventId, allowReason);
        applied = { reason: allowReason, recorded: result.recorded === true, reconciled: result.reconciled !== false };
      } else {
        const result = await act.hideEvent(eventId, reason);
        applied = { reason: reason || 'Banned from event list', recorded: result.recorded === true, reconciled: true };
      }
      // The action has landed, so a failed audit write must not fail the
      // mutation: that would read as a failed action and invite a retry. Same
      // action names as EventActions' Restore Event and Ban Event (#182).
      // After the event's earlier rows (eventAuditQueue): the report pane may
      // still be writing one.
      let auditRecorded = true;
      // Whether the event's earlier rows were written (eventAuditQueue carries a failure).
      let earlierRowsRecorded = true;
      await queueEventAudit(queryClient, api.apiUrl, eventId, async (earlierRecorded) => {
        earlierRowsRecorded = earlierRecorded;
        try {
          await act.logDecision({
            targetType: 'event',
            targetId: eventId,
            action: action === 'allow' ? 'restore_event' : 'ban_event',
            reason: applied.reason,
          });
        } catch (error) {
          auditRecorded = false;
          console.warn('[EventsList] audit log failed', error);
        }
        // Passed on even though this screen reports it: its toast can be
        // replaced before it is seen, so a repeat beats a lost warning.
        return earlierRecorded && auditRecorded;
      });
      return { eventId, action, recorded: applied.recorded, reconciled: applied.reconciled, auditRecorded, earlierRecorded: earlierRowsRecorded };
    },
    onSuccess: async ({ eventId, action, recorded, reconciled, auditRecorded, earlierRecorded }) => {
      void invalidateDecisionReads(queryClient);
      void invalidateBannedEvents(queryClient);
      queryClient.invalidateQueries({ queryKey: ['relay-events', relayUrl] });
      // These results can wait on the queue: see showLateResult.
      const verifying = recorded && reconciled && action === 'ban';
      showLateResult(toast, eventId, {
        title: withAuditNote(recorded && reconciled
          ? `Event ${action === 'allow' ? 'approved' : 'banned'}`
          : recorded
            ? 'Restore recorded; final relay state uncertain'
            : 'Action applied; human-review mark not recorded', auditRecorded, earlierRecorded),
        standaloneText: verifying ? "Verifying..." : undefined,
        description: verifying
          ? undefined
          : recorded && reconciled
            ? `Event ${eventId.slice(0, 8)}... has been approved.`
            : recorded
              ? 'The final restore reconciliation failed. Verify the event state before retrying.'
              : 'ReportWatcher may still reverse this decision.',
        variant: recorded && reconciled ? 'default' : 'destructive',
      }, !(recorded && reconciled && auditRecorded && earlierRecorded));

      // Only verify for ban actions
      if (action === 'ban') {
        setIsVerifying(true);
        setVerificationResult(null);
        try {
          const isDeleted = await verifyEventDeleted(eventId);
          setVerificationResult({
            eventId,
            success: isDeleted === true,
            message: isDeleted
              ? 'Event ban verified - event removed from relay'
              : 'Warning: Event may still exist on relay',
          });
          // The app shows one toast at a time, so a failed human-review mark
          // rides on this one, as the audit note does.
          const checked = isDeleted ? "Ban Verified" : "Verification Warning";
          const found = isDeleted
            ? "Event confirmed removed from relay"
            : "Could not confirm event removal - check manually";
          // The marks it carries were reported with the first toast too, but
          // that toast can be replaced before it is seen: repeat, don't lose.
          showLateResult(toast, eventId, {
            title: withAuditNote(recorded ? checked : `${checked}; human-review mark not recorded`, auditRecorded, earlierRecorded),
            description: recorded ? found : `${found}. ReportWatcher may still reverse this decision.`,
            variant: isDeleted && recorded ? "default" : "destructive",
          }, !(isDeleted && recorded && auditRecorded && earlierRecorded));
        } catch {
          setVerificationResult({
            eventId,
            success: false,
            message: 'Could not verify ban status',
          });
        } finally {
          setIsVerifying(false);
        }
      }
    },
    onError: (error: Error, { action }) => {
      toast({
        title: `Failed to ${action} event`,
        description: error.message,
        variant: "destructive"
      });
    },
  });

  const handleModerateEvent = (eventId: string, action: 'allow' | 'ban', reason?: string) => {
    moderateEventMutation.mutate({ eventId, action, reason });
  };

  // Enhance a single event with moderation status
  const enhanceEvent = (event: NostrEvent): EventWithModeration => {
    const ban = bannedEvents?.find(entry => entry.id === event.id);
    return {
      ...event,
      moderationStatus: ban ? 'banned' : undefined,
      moderationReason: ban?.reason,
    };
  };

  // Enhanced direct lookup result (for event ID search)
  const enhancedDirectEvent = directEventLookup?.event ? enhanceEvent(directEventLookup.event) : null;

  // Enhance events with moderation status and apply filters
  const enhancedEvents: EventWithModeration[] = (events || [])
    .map(enhanceEvent)
    .filter(event => {
      // Filter out banned events (relay filters these, but NPool cache may be stale)
      if (event.moderationStatus === 'banned') {
        return false;
      }

      // Filter by pubkey if set
      if (filterByPubkey && event.pubkey !== filterByPubkey) {
        return false;
      }

      // Client-side content/pubkey substring search (instant, no Enter needed).
      // Gate on the live typed shape: free text filters as you type; a typed or
      // synced id/pubkey/nevent/naddr resolves via its dedicated query instead.
      if (searchQuery.trim() && typedIsText) {
        const query = searchQuery.toLowerCase();
        if (!event.content?.toLowerCase().includes(query) &&
            !event.pubkey.toLowerCase().includes(query)) {
          return false;
        }
      }

      // Has reports filter
      if (filterHasReports) {
        const isReported = reportedEventIds.has(event.id!) || reportedPubkeys.has(event.pubkey);
        if (!isReported) return false;
      }

      // Has media filter
      if (filterHasMedia) {
        if (!hasMedia(event.content || '', event.tags)) return false;
      }

      // New users filter
      if (filterNewUsers && events) {
        if (!isNewUser(event.pubkey)) return false;
      }

      return true;
    });

  // #164 A: resolve NIP-22 parent titles/links for the rows that actually
  // render — the filtered list rows, or only the direct-lookup card when a
  // lookup replaces the list (review: pre-filter events fed never-rendered
  // targets to the batched query). Accepted tradeoff: a filter keystroke that
  // changes the visible 1111 set refires the batched REQ for already-resolved
  // targets — bounded to 1-2 REQs per interaction and cache-hit on clear.
  const commentTargets = (
    isDirectLookup
      ? [enhancedDirectEvent ? getCommentTarget(enhancedDirectEvent) : undefined]
      : enhancedEvents.map(getCommentTarget)
  ).filter((t): t is string => !!t);
  const { titles: parentTitles } = useEventTitles(commentTargets);

  const kindOptions = [
    { value: 'all', label: 'All Events' },
    { value: VIDEO_KINDS_FILTER, label: `All Video Kinds (${VIDEO_KINDS.join(', ')})` },
    { value: RECENT_ACTIVITY_FILTER, label: 'Recent Activity' },
    // Video kinds per NIP-71
    { value: '34235', label: 'Video - Addressable (34235)' },
    { value: '34236', label: 'Short Video - Addressable (34236)' },
    { value: '21', label: 'Video (21)' },
    { value: '22', label: 'Short Video (22)' },
    // Standard kinds
    { value: '1', label: 'Text Notes (1)' },
    { value: '1111', label: 'Comments (1111)' },
    { value: '0', label: 'Profiles (0)' },
    { value: '3', label: 'Contacts (3)' },
    { value: '6', label: 'Reposts (6)' },
    { value: '16', label: 'Generic Reposts (16)' },
    { value: '7', label: 'Reactions (7)' },
    { value: '1984', label: 'Reports (1984)' },
    { value: '1985', label: 'Labels (1985)' },
    { value: 'custom', label: 'Custom Kind' },
  ];

  return (
    <div className="h-full flex flex-col gap-4 overflow-hidden">
      {/* Header */}
      <div className="shrink-0 flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold">Events & Moderation</h2>
          <p className="text-muted-foreground">View and moderate events using NIP-86</p>
        </div>
        <Button onClick={refreshList} disabled={!listEnabled || refreshing}>
          <RefreshCw className={`h-4 w-4 mr-2 ${refreshing ? 'animate-spin' : ''}`} />
          Refresh
        </Button>
      </div>

      {/* Filters */}
      <Card className="shrink-0">
        <CardContent className="py-3 space-y-3">
          {/* Search Bar */}
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Search by event ID, pubkey, or content..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitSearch();
                }
              }}
              className="pl-9 pr-9 h-9"
            />
            {searchQuery && (
              <button
                onClick={clearSearch}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <XCircle className="h-4 w-4" />
              </button>
            )}
          </div>
          {/* Search hints and status — both direct-lookup modes (id + naddr) */}
          {isDirectLookup ? (
            <div className="flex items-center gap-2 text-xs px-1">
              {isLoadingDirectEvent ? (
                <>
                  <Loader2 className="h-3 w-3 animate-spin text-primary" />
                  <span className="text-muted-foreground">Searching relay for event <code className="font-mono">{committedSearch.slice(0, 12)}...</code></span>
                </>
              ) : directEventError ? (
                <>
                  <AlertTriangle className="h-3 w-3 text-destructive" />
                  <span className="text-destructive">Search failed: {directEventError.message}</span>
                </>
              ) : directEventLookup ? (
                <>
                  {directEventLookup.banned ? (
                    <Ban className="h-3 w-3 text-red-600" />
                  ) : (
                    <CheckCircle className="h-3 w-3 text-green-600" />
                  )}
                  <span className="text-muted-foreground">
                    {directEventLookup.banned ? 'Event found (banned)' : 'Event found'}
                  </span>
                </>
              ) : (
                <>
                  <XCircle className="h-3 w-3 text-muted-foreground" />
                  <span className="text-muted-foreground">No event found on relay</span>
                </>
              )}
            </div>
          ) : (() => {
            const preview = parseSearchInput(searchQuery);
            if (preview.type === 'event_id' || preview.type === 'address') {
              return (
                <div className="flex items-center gap-2 text-xs text-muted-foreground px-1">
                  <Search className="h-3 w-3" />
                  <span>Press <kbd className="px-1 py-0.5 rounded border bg-muted text-[10px]">Enter</kbd> to look up this event on the relay</span>
                </div>
              );
            }
            if (preview.type === 'pubkey') {
              return (
                <div className="flex items-center gap-2 text-xs text-muted-foreground px-1">
                  <User className="h-3 w-3" />
                  <span>Press <kbd className="px-1 py-0.5 rounded border bg-muted text-[10px]">Enter</kbd> to filter by this pubkey</span>
                </div>
              );
            }
            return null;
          })()}

          {/* Filter Row */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex-1 min-w-[150px]">
              <Label htmlFor="kind-filter" className="text-xs">Event Kind</Label>
              <Select value={effectiveKindFilter} onValueChange={setKindFilter}>
                <SelectTrigger id="kind-filter" className="mt-1 h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {kindOptions.map(option => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {effectiveKindFilter === 'custom' && (
              <div className="w-32">
                <Label htmlFor="custom-kind" className="text-xs">Kind #</Label>
                <Input
                  id="custom-kind"
                  type="number"
                  value={customKind}
                  onChange={(e) => setCustomKind(e.target.value)}
                  placeholder="Kind"
                  className="mt-1 h-9"
                />
                {awaitingCustomKind && (
                  <p className="mt-1 text-xs text-muted-foreground">Enter a kind number</p>
                )}
              </div>
            )}

            <div className="w-24">
              <Label htmlFor="limit" className="text-xs">Page Size</Label>
              <Select value={limit.toString()} onValueChange={(value) => setLimit(parseInt(value))}>
                <SelectTrigger id="limit" className="mt-1 h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="10">10</SelectItem>
                  <SelectItem value="20">20</SelectItem>
                  <SelectItem value="50">50</SelectItem>
                  <SelectItem value="100">100</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Smart Filters */}
          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <Checkbox
                checked={filterHasReports}
                onCheckedChange={(checked) => setFilterHasReports(checked === true)}
              />
              <Flag className="h-4 w-4 text-muted-foreground" />
              Has reports
            </label>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <Checkbox
                checked={filterNewUsers}
                onCheckedChange={(checked) => setFilterNewUsers(checked === true)}
              />
              <UserPlus className="h-4 w-4 text-muted-foreground" />
              New users (&lt;7d)
            </label>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <Checkbox
                checked={filterHasMedia}
                onCheckedChange={(checked) => setFilterHasMedia(checked === true)}
              />
              <Image className="h-4 w-4 text-muted-foreground" />
              Has media
            </label>
          </div>

          {/* Active Pubkey Filter */}
          {filterByPubkey && (
            <div className="flex items-center justify-between gap-2 p-2 bg-muted rounded-lg">
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Filtering by user:</span>
                <code className="text-xs font-mono">{filterByPubkey.slice(0, 16)}...</code>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2"
                  onClick={() => updatePubkeyFilter(null)}
                >
                  Clear
                </Button>
                {effectiveKindFilter === RECENT_ACTIVITY_FILTER && (
                  <>
                    <span className="text-xs text-muted-foreground">Showing recent activity kinds only.</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2"
                      onClick={() => setKindFilter('all')}
                    >
                      Show all kinds
                    </Button>
                  </>
                )}
              </div>
              <BulkDeleteByKind
                pubkey={filterByPubkey}
                onComplete={() => {
                  // The dialog refreshes the event listing. Refresh the bans
                  // here as well so Reports sees the deletions on return.
                  void invalidateBannedEvents(queryClient);
                }}
                getModeratorToken={getModeratorToken}
              />
            </div>
          )}
        </CardContent>
      </Card>

      {/* Verification Status */}
      {(isVerifying || verificationResult) && (
        <Alert
          variant={verificationResult?.success ? "default" : "destructive"}
          className={verificationResult?.success ? "border-green-500/50 bg-green-500/10" : ""}
        >
          {isVerifying ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : verificationResult?.success ? (
            <CheckCircle className="h-4 w-4 text-green-600" />
          ) : (
            <XCircle className="h-4 w-4" />
          )}
          <AlertDescription className="flex items-center justify-between">
            <span>
              {isVerifying
                ? "Verifying moderation action..."
                : verificationResult?.message}
            </span>
            {verificationResult && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setVerificationResult(null)}
                className="h-6 px-2"
              >
                Dismiss
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}

      {/* Split Pane Layout */}
      <div className="flex-1 min-h-0 relative">
      <div className="absolute inset-0 grid grid-cols-1 lg:grid-cols-5 gap-4">
        {/* Left Pane - Events List */}
        <Card className="lg:col-span-2 h-full overflow-hidden flex flex-col">
          <CardHeader className="py-3 shrink-0">
            <div className="flex items-center justify-between">
              <CardTitle className="text-lg flex items-center gap-2">
                <FileText className="h-5 w-5" />
                Events
              </CardTitle>
              <div className="text-sm text-muted-foreground">
                {enhancedEvents.length} events
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-0 flex-1 min-h-0">
            <ScrollArea className="h-full" viewportRef={scrollViewportRef}>
              <div className="p-3 pr-4">
                {listEnabled && eventsError && (
                  <Alert>
                    <AlertTriangle className="h-4 w-4" />
                    <AlertDescription>Failed to load events: {eventsError.message}</AlertDescription>
                  </Alert>
                )}
                {isDirectLookup ? (
                  // Direct lookup mode (event id or addressable coordinate)
                  isLoadingDirectEvent ? (
                    <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                      <Loader2 className="h-8 w-8 animate-spin mb-3" />
                      <p className="text-sm">Searching relay...</p>
                      <p className="text-xs mt-1 font-mono">{committedSearch.slice(0, 24)}...</p>
                    </div>
                  ) : directEventError ? (
                    <Alert variant="destructive" className="mt-2">
                      <AlertTriangle className="h-4 w-4" />
                      <AlertDescription>
                        Search failed: {directEventError.message}
                      </AlertDescription>
                    </Alert>
                  ) : enhancedDirectEvent ? (
                    <div>
                      {directEventLookup?.banned && (
                        <div className="flex items-center gap-2 px-3 py-2 mb-2 rounded-md bg-red-50 border border-red-200 dark:bg-red-950/30 dark:border-red-800">
                          <Ban className="h-4 w-4 text-red-600" />
                          <span className="text-sm font-medium text-red-700 dark:text-red-400">Banned event</span>
                          <span className="text-xs text-red-600/70 dark:text-red-400/70">Retrieved via admin API</span>
                        </div>
                      )}
                      <EventCard
                        event={enhancedDirectEvent}
                        isSelected={selectedEvent?.id === enhancedDirectEvent.id}
                        onSelect={() => setSelectedEvent(enhancedDirectEvent)}
                        onModerate={handleModerateEvent}
                        parentLink={parentTitles.get(getCommentTarget(enhancedDirectEvent) ?? '')}
                      />
                    </div>
                  ) : (
                    <div className="text-center py-8 text-muted-foreground">
                      <Search className="h-8 w-8 mx-auto mb-2 opacity-50" />
                      <p className="text-sm">No event found on relay</p>
                      <p className="text-xs mt-1 font-mono">{committedSearch.slice(0, 24)}...</p>
                      <p className="text-xs mt-2">
                        {searchMode.type === 'address'
                          ? 'The event may have been deleted or banned. Banned events can only be retrieved by event id — an address lookup queries the live relay only.'
                          : 'The event may have been deleted.'}
                      </p>
                      {isHex64(committedSearch) && (
                        <Button
                          variant="link"
                          size="sm"
                          className="mt-1 text-xs"
                          onClick={() => {
                            // Only reachable in event_id mode (the button is gated on a
                            // 64-hex committedSearch); guard so `address` mode type-checks.
                            if (searchMode.type === 'event_id') updatePubkeyFilter(searchMode.hex);
                            clearSearch();
                          }}
                        >
                          Try as author pubkey instead?
                        </Button>
                      )}
                    </div>
                  )
                ) : loadingEvents ? (
                  <div className="space-y-2">
                    {[...Array(5)].map((_, i) => (
                      <Skeleton key={i} className="h-20 w-full" />
                    ))}
                  </div>
                ) : enhancedEvents.length === 0 ? (
                  !eventsError && (
                    <div className="text-center py-8 text-muted-foreground">
                      <FileText className="h-8 w-8 mx-auto mb-2 opacity-50" />
                      <p className="text-sm">No events found</p>
                    </div>
                  )
                ) : (
                  <>
                    {enhancedEvents.map((event) => (
                      <EventCard
                        key={event.id}
                        event={event}
                        isSelected={selectedEvent?.id === event.id}
                        onSelect={() => setSelectedEvent(event)}
                        onModerate={handleModerateEvent}
                        parentLink={parentTitles.get(getCommentTarget(event) ?? '')}
                      />
                    ))}
                    {!hasNextPage && <p className="py-4 text-center text-xs text-muted-foreground">End of events</p>}
                  </>
                )}
                {canLoadOlder && (
                  <div className="py-4 text-center">
                    <Button variant="ghost" size="sm" onClick={loadOlderEvents} disabled={fetchingEvents}>
                      {isFetchingNextPage && <RefreshCw className="h-4 w-4 animate-spin" />}
                      {isFetchingNextPage ? 'Loading older events...' : 'Load older events'}
                    </Button>
                  </div>
                )}
              </div>
            </ScrollArea>
          </CardContent>
        </Card>

        {/* Right Pane - Event Detail */}
        <Card className="lg:col-span-3 h-full overflow-hidden">
          {selectedEvent ? (
            <EventDetail
              event={selectedEvent}
              onClose={() => setSelectedEvent(null)}
              onSelectEvent={(eventId) => {
                const found = enhancedEvents.find(e => e.id === eventId)
                  || (enhancedDirectEvent?.id === eventId ? enhancedDirectEvent : null);
                if (found) setSelectedEvent(found);
              }}
              onSelectPubkey={(pubkey) => {
                updatePubkeyFilter(pubkey);
                clearSearch();
                setSelectedEvent(null);
              }}
            />
          ) : (
            <div className="h-full flex items-center justify-center text-muted-foreground">
              <div className="text-center">
                <FileText className="h-12 w-12 mx-auto mb-4 opacity-50" />
                <p>Select an event to view details</p>
              </div>
            </div>
          )}
        </Card>
      </div>
      </div>
    </div>
  );
}
