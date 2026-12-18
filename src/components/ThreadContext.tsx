// ABOUTME: Displays thread ancestry for a reported post (up to 3 levels)
// ABOUTME: Shows fetch status, graceful failure states, and external relay indicators

import { nip19 } from "nostr-tools";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAuthor } from "@/hooks/useAuthor";
import {
  ExternalLink, ChevronDown, ChevronUp,
  AlertTriangle, Globe, Search, Ban, RefreshCw, ShieldX, EyeOff,
} from "lucide-react";
import { NoRelayProfileIcon } from "@/components/NoRelayProfileIcon";
import { useState, type ReactNode } from "react";
import type { NostrEvent } from "@nostrify/nostrify";
import { getProfileUrl, getPublicEventUrl } from "@/lib/constants";
import type { FetchSource } from "@/hooks/useThread";
import { getReportTag, getReportTagId } from "../../shared/report-target";
import type { GoneCause } from "@/lib/goneCause";

interface ThreadContextProps {
  ancestors: NostrEvent[];
  reportedEvent: NostrEvent | null;
  onViewFullThread?: () => void;
  isLoading?: boolean;
  /** True when checking the relay's ban list for the event (secondary check) */
  isCheckingBanned?: boolean;
  apiUrl?: string;
  /** Where the event was fetched from */
  fetchSource?: FetchSource | null;
  /** External relay that was tried (shown when event not found) */
  triedExternalRelay?: string;
  /** Report tags for fallback display when event is unavailable */
  reportTags?: string[][];
  /** Target event ID from the report */
  targetEventId?: string;
  /** Replies + NIP-22 comments on the reported event (#164 B) */
  replies?: NostrEvent[];
  /** The reported user's pubkey — their comment rows are flagged */
  reportedPubkey?: string | null;
  /** True when the event is known to be deleted, false when known present, null when the check could not answer */
  isEventDeleted?: boolean | null;
  /** True when the user is known to be banned, false when known unbanned, null when the check could not answer */
  isUserBanned?: boolean | null;
  /**
   * `isUserBanned` is true only because a copy of the ban list that is not
   * current said so: its latest refresh failed, or it has not answered since
   * the latest check asked it to re-read, which covers the whole check after an
   * account action. No live answer confirms it. Right after an Unban this can be
   * wrong.
   */
  isUserBannedStale?: boolean;
  /**
   * Why a gone post is gone (lib/goneCause), decided by ReportDetail so its
   * badge and this panel give the same reason. Only a cause the badge states
   * itself, or none passed, keeps the green "deleted" line.
   */
  goneCause?: GoneCause;
  /** Something still on its way can settle the ban (useModerationStatus's isUserBanChecking) */
  isUserBanChecking?: boolean;
  /** When the moderation status was last verified */
  checkedAt?: Date | null;
  /** Callback to re-check moderation status */
  onRecheck?: () => void;
  /** True when a re-check is in progress */
  isRechecking?: boolean;
  /** Withhold every participant's avatar image, keeping the initials (sensitive reports) */
  hideAvatars?: boolean;
  /**
   * Shown under the line that says a suspension hides the post, or that the
   * cause is unknown: the audited viewer, which ReportDetail builds with the
   * report's media rule and passes only when the suspension is confirmed.
   */
  suspendedViewer?: ReactNode;
}

function PostCard({
  event,
  isReported = false,
  flagAuthor = false,
  depth = 0,
  apiUrl,
  hideAvatar = false,
}: {
  event: NostrEvent;
  isReported?: boolean;
  /** Highlight because this row was authored by the reported user (comment lists). */
  flagAuthor?: boolean;
  depth?: number;
  apiUrl?: string;
  hideAvatar?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const author = useAuthor(event.pubkey, apiUrl);
  const npubFallback = (() => {
    try {
      return nip19.npubEncode(event.pubkey).slice(0, 12) + '...';
    } catch {
      return event.pubkey.slice(0, 8) + '...';
    }
  })();
  // Undefined until the profile lookup answers; the globe waits for a definite "none".
  const isFunnelcakeUser = author.data?.isFunnelcakeUser;
  const displayName = author.data?.metadata?.display_name || author.data?.metadata?.name || npubFallback;
  const avatar = author.data?.metadata?.picture;
  const date = new Date(event.created_at * 1000);
  const profileUrl = (() => {
    try {
      return getProfileUrl(nip19.npubEncode(event.pubkey), isFunnelcakeUser ?? false);
    } catch {
      return undefined;
    }
  })();
  const isLong = event.content.length > 500;

  return (
    <div
      className={`relative ${depth > 0 ? 'ml-6 border-l-2 border-muted pl-4' : ''}`}
    >
      <Card className={`overflow-hidden ${isReported ? 'border-destructive bg-destructive/5' : flagAuthor ? 'border-amber-400 bg-amber-50/60 dark:bg-amber-950/20' : ''}`}>
        <CardContent className="p-3 overflow-hidden">
          <div className="flex items-start gap-3">
            <a href={profileUrl} target="_blank" rel="noopener noreferrer" className="hover:opacity-80 shrink-0">
              {/* Radix starts loading src as soon as AvatarImage mounts. It also
                  remembers a loaded image after AvatarImage unmounts and keeps the
                  initials hidden, so a fresh root per state brings them back. */}
              <Avatar key={hideAvatar ? 'hidden' : 'image'} className="h-8 w-8">
                {!hideAvatar && <AvatarImage src={avatar} />}
                <AvatarFallback>{displayName.slice(0, 2).toUpperCase()}</AvatarFallback>
              </Avatar>
            </a>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <a href={profileUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:opacity-80">
                  <span className="font-medium text-sm">{displayName}</span>
                  {isFunnelcakeUser === false && <NoRelayProfileIcon />}
                </a>
                <span className="text-xs text-muted-foreground">
                  {date.toLocaleDateString()} {date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
                {isReported && (
                  <Badge variant="destructive" className="text-xs">Reported</Badge>
                )}
                {flagAuthor && !isReported && (
                  <Badge variant="outline" className="text-xs gap-1 text-amber-700 border-amber-400 bg-amber-50 dark:text-amber-300 dark:bg-amber-950/40">
                    <AlertTriangle className="h-3 w-3" />
                    By reported user
                  </Badge>
                )}
              </div>
              <div className="text-sm mt-1 whitespace-pre-wrap break-words overflow-hidden">
                {isLong && !expanded ? (
                  <>
                    {event.content.slice(0, 500)}
                    {' ... '}
                    <button
                      className="text-blue-500 hover:underline inline-flex items-center gap-1"
                      onClick={() => setExpanded(true)}
                    >
                      <span>Show more</span>
                      <ChevronDown className="h-3 w-3" />
                    </button>
                  </>
                ) : isLong && expanded ? (
                  <>
                    {event.content}
                    {' '}
                    <button
                      className="text-blue-500 hover:underline inline-flex items-center gap-1"
                      onClick={() => setExpanded(false)}
                    >
                      <span>Show less</span>
                      <ChevronUp className="h-3 w-3" />
                    </button>
                  </>
                ) : (
                  event.content
                )}
              </div>
              {!isReported && (
                <a
                  href={getPublicEventUrl(nip19.neventEncode({ id: event.id }), apiUrl)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-1 mt-1"
                >
                  Open event
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

/** Show what we know from the report tags when the event itself is unavailable */
function ReportTagsFallback({ reportTags, targetEventId }: { reportTags?: string[][], targetEventId?: string }) {
  if (!reportTags || reportTags.length === 0) return null;

  // The relay hint is for the post the report names, so it comes from the
  // tag the target came from (#160). The category marker takes the type in
  // the order shared/report-classification does: the target's tag first,
  // then the first e tag.
  const targetTag = getReportTag({ tags: reportTags }, 'e');
  const relayHint = targetTag?.[2] && (targetTag[2].startsWith('wss://') || targetTag[2].startsWith('ws://')) ? targetTag[2] : null;
  const eTag = reportTags.find(t => t[0] === 'e');
  const markerOf = (t: string[] | undefined) => t?.[2] && !t[2].startsWith('ws') ? t[2] : t?.[3];
  const marker = markerOf(targetTag) || markerOf(eTag);
  // Chosen as the queue chooses a report's account (#160).
  const reportedPubkey = getReportTagId({ tags: reportTags }, 'p');

  return (
    <Card className="border-amber-200 bg-amber-50/50 dark:bg-amber-950/20">
      <CardContent className="p-3 space-y-2">
        <div className="text-sm font-medium text-amber-800 dark:text-amber-300">
          Information from report
        </div>
        <div className="text-xs space-y-1 text-muted-foreground overflow-hidden">
          {targetEventId && (
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-medium w-20 shrink-0">Event ID:</span>
              <code className="bg-muted px-1 rounded truncate min-w-0">{targetEventId}</code>
            </div>
          )}
          {reportedPubkey && (
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-medium shrink-0">Account named in report:</span>
              <code className="bg-muted px-1 rounded truncate min-w-0">
                {(() => { try { return nip19.npubEncode(reportedPubkey); } catch { return reportedPubkey; } })()}
              </code>
            </div>
          )}
          {relayHint && (
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-medium w-20 shrink-0">Relay hint:</span>
              <code className="bg-muted px-1 rounded truncate min-w-0">{relayHint}</code>
            </div>
          )}
          {marker && (
            <div className="flex items-center gap-2">
              <span className="font-medium w-20 shrink-0">Category:</span>
              <Badge variant="outline" className="text-xs">{marker}</Badge>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

/** Flat list of replies + NIP-22 comments on the reported event, newest first,
 * with the reported user's own rows flagged so spray patterns stand out (#164 B). */
function CommentsSection({
  replies,
  reportedPubkey,
  apiUrl,
  hideAvatars,
}: {
  replies: NostrEvent[];
  reportedPubkey?: string | null;
  apiUrl?: string;
  hideAvatars: boolean;
}) {
  if (replies.length === 0) return null;
  const sorted = [...replies].sort((a, b) => b.created_at - a.created_at);
  const flaggedCount = reportedPubkey
    ? sorted.filter(e => e.pubkey === reportedPubkey).length
    : 0;

  return (
    <div className="mt-4 space-y-2">
      <h4 className="text-sm font-medium text-muted-foreground">
        Comments on this content ({sorted.length}
        {flaggedCount > 0 ? `, ${flaggedCount} by the reported user` : ''})
      </h4>
      {sorted.map(event => (
        <PostCard
          key={event.id}
          event={event}
          depth={1}
          apiUrl={apiUrl}
          hideAvatar={hideAvatars}
          flagAuthor={!!reportedPubkey && event.pubkey === reportedPubkey}
        />
      ))}
    </div>
  );
}

export function ThreadContext({
  ancestors,
  reportedEvent,
  onViewFullThread,
  isLoading,
  apiUrl,
  isCheckingBanned,
  fetchSource,
  triedExternalRelay,
  reportTags,
  targetEventId,
  replies = [],
  reportedPubkey,
  isEventDeleted,
  isUserBanned,
  isUserBannedStale = false,
  goneCause,
  isUserBanChecking = false,
  checkedAt,
  onRecheck,
  isRechecking,
  hideAvatars = false,
  suspendedViewer,
}: ThreadContextProps) {
  if (isLoading) {
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Search className="h-4 w-4 animate-pulse" />
          <span>
            Searching for reported content
            {triedExternalRelay ? <span className="text-xs"> (including {triedExternalRelay})</span> : ''}
          </span>
        </div>
        <div className="h-1 w-full rounded-full bg-muted overflow-hidden">
          <div className="h-full w-1/3 rounded-full bg-primary/40 animate-barber-pole" />
        </div>
      </div>
    );
  }

  if (!reportedEvent) {
    if (isCheckingBanned) {
      return (
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Search className="h-4 w-4 animate-pulse" />
            <span>Not found in normal queries. Checking moderation status...</span>
          </div>
          <div className="h-1 w-full rounded-full bg-muted overflow-hidden">
            <div className="h-full w-1/3 rounded-full bg-primary/40 animate-barber-pole" />
          </div>
        </div>
      );
    }

    // Each half of the summary line is stated only for the outcomes it was
    // actually told. A check that could not answer says so rather than
    // borrowing the negative wording.
    // `false` here is not "the normal queries missed it" — it is the direct
    // verification REQ getting the event back (adminApi.ts resolves false only
    // on an EVENT match). Reporting that as "not found" states the inverse of
    // what the check observed.
    const eventLine = isEventDeleted === false
      ? 'Event is still on the relay.'
      : isEventDeleted === null
        ? 'Could not check whether the event is on the relay.'
        : null;
    const userLine = isUserBanned === false
      ? 'User is not banned.'
      : isUserBanned === null
        ? "Could not check the user's ban status."
        : null;

    if (isEventDeleted || isUserBanned || checkedAt) {
      return (
        <div className="space-y-3">
          {/* Moderation status results */}
          <div className="rounded-md border bg-muted/30 p-3 space-y-2">
            {isEventDeleted === true && goneCause?.kind === 'suspended' && (
              // Not green: nothing here confirms the post was removed. The
              // relay withholds it while the account is suspended.
              <div className="flex items-center gap-2 p-2 rounded bg-muted">
                <EyeOff className="h-4 w-4 text-muted-foreground shrink-0" />
                <span className="text-sm font-medium text-muted-foreground">{goneCause.line}</span>
              </div>
            )}
            {isEventDeleted === true && (goneCause?.kind === 'unknown' || goneCause?.kind === 'none-found') && (
              // Not green either: the post may still exist (unknown cause), or
              // be withheld for something nothing here reads (none found).
              <div className="flex items-center gap-2 p-2 rounded bg-muted">
                <AlertTriangle className="h-4 w-4 text-muted-foreground shrink-0" />
                <span className="text-sm font-medium text-muted-foreground">{goneCause.line}</span>
              </div>
            )}
            {/* Under whichever of the two lines above shows, in one slot of its
                own: the cause moves between them when a ban or decision read
                fails or recovers, and a viewer rendered inside each would
                remount, closing what the moderator opened. */}
            {isEventDeleted === true && (goneCause?.kind === 'suspended' || goneCause?.kind === 'unknown') && suspendedViewer}
            {isEventDeleted === true && (goneCause === undefined || goneCause.kind === 'explained') && (
              // A cause the badge states itself, in its own words: "deleted"
              // only for a recorded delete (and when no cause is passed).
              <div className="flex items-center gap-2 p-2 rounded bg-green-100 dark:bg-green-950/50">
                <ShieldX className="h-4 w-4 text-green-600 shrink-0" />
                <span className="text-sm font-medium text-green-700 dark:text-green-400">
                  {goneCause?.line ?? 'Event has been deleted from the relay'}
                </span>
              </div>
            )}
            {isUserBanned === true && isUserBannedStale && (
              // Green would present a carried-over ban as confirmed. While
              // something that can settle the ban is still out, the check has
              // not failed to confirm it yet.
              <div className="flex items-center gap-2 p-2 rounded bg-muted">
                <Ban className="h-4 w-4 text-muted-foreground shrink-0" />
                <span className="text-sm font-medium text-muted-foreground">
                  {isUserBanChecking
                    ? 'Last known: banned. Checking now.'
                    : 'Last known: banned. The latest check could not confirm it.'}
                </span>
              </div>
            )}
            {isUserBanned === true && !isUserBannedStale && (
              <div className="flex items-center gap-2 p-2 rounded bg-green-100 dark:bg-green-950/50">
                <Ban className="h-4 w-4 text-green-600 shrink-0" />
                <span className="text-sm font-medium text-green-700 dark:text-green-400">
                  User is banned on the relay
                </span>
              </div>
            )}
            {checkedAt && isEventDeleted !== true && isUserBanned !== true && (eventLine || userLine) && (
              <div className="flex items-center gap-2 p-2 rounded bg-yellow-100 dark:bg-yellow-950/50">
                <AlertTriangle className="h-4 w-4 text-yellow-600 shrink-0" />
                <span className="text-sm font-medium text-yellow-700 dark:text-yellow-400">
                  {[eventLine, userLine].filter(Boolean).join(' ')}
                </span>
              </div>
            )}
            <div className="flex items-center justify-between">
              {checkedAt && (
                <span className="text-xs text-muted-foreground">
                  Checked: {checkedAt.toLocaleTimeString()}
                </span>
              )}
              {onRecheck && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onRecheck}
                  disabled={isRechecking}
                  className="h-6 text-xs px-2"
                >
                  <RefreshCw className={`h-3 w-3 mr-1 ${isRechecking ? 'animate-spin' : ''}`} />
                  {isRechecking ? 'Checking...' : 'Re-check'}
                </Button>
              )}
            </div>
          </div>
          <ReportTagsFallback reportTags={reportTags} targetEventId={targetEventId} />
        </div>
      );
    }

    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2 px-3 py-2 rounded-md bg-amber-50 border border-amber-200 dark:bg-amber-950/30 dark:border-amber-800">
          <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
          <div className="text-sm">
            <span className="font-medium text-amber-800 dark:text-amber-300">
              Content not found.
            </span>
            <span className="text-amber-700/80 dark:text-amber-400/80">
              {' '}Searched our relay{triedExternalRelay ? ` and ${triedExternalRelay}` : ''}.
              The event may have been deleted or may only exist on relays we can't reach.
            </span>
          </div>
        </div>
        <ReportTagsFallback reportTags={reportTags} targetEventId={targetEventId} />
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <h4 className="text-sm font-medium text-muted-foreground">Thread Context</h4>
          {fetchSource === 'external-relay' && (
            <Badge variant="outline" className="text-xs gap-1 text-blue-600 border-blue-300">
              <Globe className="h-3 w-3" />
              External relay
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1">
          {onViewFullThread && (
            <Button variant="ghost" size="sm" onClick={onViewFullThread}>
              <ExternalLink className="h-3 w-3 mr-1" />
              View Full Thread
            </Button>
          )}
        </div>
      </div>

      {ancestors.map((event, index) => (
        <PostCard key={event.id} event={event} depth={index} apiUrl={apiUrl} hideAvatar={hideAvatars} />
      ))}

      <PostCard
        event={reportedEvent}
        isReported
        depth={ancestors.length}
        apiUrl={apiUrl}
        hideAvatar={hideAvatars}
      />

      <CommentsSection replies={replies} reportedPubkey={reportedPubkey} apiUrl={apiUrl} hideAvatars={hideAvatars} />
    </div>
  );
}
