// ABOUTME: Comprehensive event detail view showing all event information
// ABOUTME: Includes raw JSON, linked events, author profile, user stats, related reports, and moderation actions

import { useState, useMemo, useEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNostr } from "@/hooks/useNostr";
import { useAuthor } from "@/hooks/useAuthor";
import { useUserStats } from "@/hooks/useUserStats";
import { resetAccountContentReads, runHidingAction, useJustRestored, useRestoreEnvironment } from "@/lib/userStatsCache";
import { useModerationStatus } from "@/hooks/useModerationStatus";
import { useToast } from "@/hooks/useToast";
import { getKindInfo, getKindCategory } from "@/lib/kindNames";
import { useAdminApi } from "@/hooks/useAdminApi";
import { useAgeReviewGuardRedirect } from "@/hooks/useAgeReviewGuardRedirect";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { UserIdentifier } from "@/components/UserIdentifier";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Separator } from "@/components/ui/separator";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { HiveAIReport } from "@/components/HiveAIReport";
import { AIDetectionReport } from "@/components/AIDetectionReport";
import { SceneClassification } from "@/components/SceneClassification";
import { TranscriptAnalysis } from "@/components/TranscriptAnalysis";
import { ReporterList } from "@/components/ReporterCard";
import { ClaimedNip05 } from "@/components/ClaimedNip05";
import { extractMediaHashes } from "@/lib/adminApi";
import { banFailureToast, banSuccessNote, refreshAfterUnconfirmedBan } from "@/lib/banFeedback";
import { withAuditNote } from "@/lib/auditNote";
import { invalidateDecisionReads } from "@/lib/queueInvalidation";
import { queueEventAudit } from "@/lib/eventAuditQueue";
import { showLateResult } from "@/lib/lateResultToast";
import { authoredContentStat, historyCount, historyStat } from "@/lib/historyCount";
import { MediaPreview } from "@/components/MediaPreview";
import { useMediaVisibility } from "@/hooks/useMediaVisibility";
import {
  User,
  Hash,
  Link,
  Tag,
  FileJson,
  Copy,
  ExternalLink,
  AtSign,
  MessageSquare,
  Flag,
  FileText,
  ShieldX,
  UserX,
  UserCheck,
  ShieldAlert,
  Undo2,
  AlertTriangle,
  Loader2,
  CheckCircle,
  XCircle,
  Ban,
  RefreshCw,
  Eye,
  EyeOff,
} from "lucide-react";
import type { NostrEvent, NostrFilter } from "@nostrify/nostrify";
import { nip19 } from "nostr-tools";
import { HIGH_PRIORITY_CATEGORIES, RECENT_AUTHORED_LIMIT, getReportCategory, hasCsamSignal } from "@/lib/constants";
import { hexTagFilterValues } from "../../shared/hex-id";

interface EventDetailProps {
  event: NostrEvent;
  onClose?: () => void;
  onSelectEvent?: (eventId: string) => void;
  onSelectPubkey?: (pubkey: string) => void;
  onViewReports?: (pubkey: string) => void;
}

// Shown when verification could not be completed, so neither "confirmed" nor
// "not applied" is a statement we are entitled to make.
const VERIFICATION_INCONCLUSIVE = 'Verification failed - could not check status';

// Extract URLs from content
function extractUrls(content: string): string[] {
  const urlRegex = /(https?:\/\/[^\s<>"{}|\\^`[\]]+)/g;
  return content.match(urlRegex) || [];
}

// Check if URL is media
function isMediaUrl(url: string): 'image' | 'video' | null {
  const lower = url.toLowerCase();
  if (/\.(jpg|jpeg|png|gif|webp|svg|avif)/.test(lower)) return 'image';
  if (/\.(mp4|webm|mov|m3u8|avi)/.test(lower)) return 'video';
  if (lower.includes('divine.video') || lower.includes('youtube') || lower.includes('vimeo')) return 'video';
  return null;
}

// Format pubkey for display
function formatPubkey(pubkey: string): string {
  try {
    return nip19.npubEncode(pubkey).slice(0, 16) + '...';
  } catch {
    return pubkey.slice(0, 16) + '...';
  }
}

// Format event ID for display
function formatEventId(id: string): string {
  try {
    return nip19.noteEncode(id).slice(0, 16) + '...';
  } catch {
    return id.slice(0, 16) + '...';
  }
}

// A profile field as text, or undefined when its author wrote any other JSON
// value there.
function textField(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' ? value : undefined;
}

// The website as a link target, only when it is an http or https address.
function httpHref(website: string): string | undefined {
  try {
    const url = new URL(website);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// The picture and banner follow the event's media rule (useMediaVisibility):
// showImagesByDefault is null while the event's reports are not known, and
// false when one is sensitive.
function ProfileMetadataCard({ content, eventId, showImagesByDefault }: {
  content: string;
  eventId: string;
  showImagesByDefault: boolean | null;
}) {
  const [showImages, toggleImages] = useMediaVisibility(showImagesByDefault, eventId);
  let metadata: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    // Not valid JSON: shown as written below
  }
  if (!metadata) {
    // Not a JSON object, so there are no fields to show: fall back to raw display
    return (
      <Card>
        <CardHeader className="py-2 px-3">
          <CardTitle className="text-sm flex items-center gap-2">
            <User className="h-4 w-4" />
            Profile Metadata
          </CardTitle>
        </CardHeader>
        <CardContent className="py-2 px-3">
          <div className="whitespace-pre-wrap break-words text-sm max-h-96 overflow-y-auto">
            {content}
          </div>
        </CardContent>
      </Card>
    );
  }

  const name = textField(metadata, 'name');
  const displayName = textField(metadata, 'display_name');
  const about = textField(metadata, 'about');
  const picture = textField(metadata, 'picture');
  const banner = textField(metadata, 'banner');
  const nip05 = textField(metadata, 'nip05');
  const website = textField(metadata, 'website');
  const websiteHref = website ? httpHref(website) : undefined;
  const lud16 = textField(metadata, 'lud16');
  const bot = metadata.bot as boolean | undefined;

  return (
    <Card>
      <CardHeader className="py-2 px-3">
        <CardTitle className="text-sm flex items-center gap-2">
          <User className="h-4 w-4" />
          Profile Metadata
          {(picture || banner) && (
            <Button
              variant="ghost"
              size="sm"
              aria-label={showImages ? "Hide profile images" : "Show profile images"}
              title={showImages ? "Hide profile images" : "Show profile images"}
              onClick={toggleImages}
              className="ml-auto h-6 px-1.5"
            >
              {showImages ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            </Button>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="py-2 px-3 space-y-3">
        {/* Banner */}
        {banner && showImages && (
          <div className="relative -mx-3 -mt-3 h-24 overflow-hidden rounded-t">
            <img src={banner} alt="" className="w-full h-full object-cover" />
          </div>
        )}

        {/* Avatar + Name */}
        <div className="flex items-center gap-3">
          {picture && (showImages ? (
            <img
              src={picture}
              alt={displayName || name || ''}
              className="h-12 w-12 rounded-full object-cover"
            />
          ) : (
            <div className="h-12 w-12 rounded-full bg-gray-300 dark:bg-gray-600 flex items-center justify-center shrink-0">
              <User className="h-6 w-6 text-gray-500" />
            </div>
          ))}
          <div className="min-w-0">
            {displayName && (
              <p className="font-semibold truncate">{displayName}</p>
            )}
            {name && name !== displayName && (
              <p className="text-sm text-muted-foreground">@{name}</p>
            )}
            {nip05 && (
              <p className="text-xs text-muted-foreground">{nip05}</p>
            )}
          </div>
          {bot && (
            <Badge variant="secondary" className="text-xs shrink-0">Bot</Badge>
          )}
        </div>

        {/* Bio */}
        {about && (
          <p className="text-sm whitespace-pre-wrap break-words">{about}</p>
        )}

        {/* Links */}
        {(website || lud16) && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {website && (websiteHref ? (
              <a href={websiteHref} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 hover:text-foreground">
                <Link className="h-3 w-3" />
                {website.replace(/^https?:\/\//, '')}
              </a>
            ) : (
              <span className="flex items-center gap-1">
                <Link className="h-3 w-3" />
                {website}
              </span>
            ))}
            {lud16 && (
              <span className="flex items-center gap-1">
                <AtSign className="h-3 w-3" />
                {lud16}
              </span>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// showPictureByDefault gates the picture by the event's media rule
// (useMediaVisibility): null while the event's reports are not known, false
// when one is sensitive. Left out, the picture always shows, as it does for
// accounts an event names other than its author.
function AuthorCard({ pubkey, showPictureByDefault }: { pubkey: string; showPictureByDefault?: boolean | null }) {
  const author = useAuthor(pubkey);
  const gated = showPictureByDefault !== undefined;
  const [showPicture, togglePicture] = useMediaVisibility(gated ? showPictureByDefault : true, pubkey);
  const metadata = author.data?.metadata;
  const displayName = metadata?.name || formatPubkey(pubkey);

  if (author.isLoading) {
    return (
      <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg">
        <Skeleton className="h-12 w-12 rounded-full" />
        <div className="space-y-1">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-3 w-24" />
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg">
      {metadata?.picture && showPicture ? (
        <img
          src={metadata.picture}
          alt={displayName}
          className="h-12 w-12 rounded-full object-cover"
        />
      ) : (
        <div className="h-12 w-12 rounded-full bg-gray-300 dark:bg-gray-600 flex items-center justify-center">
          <User className="h-6 w-6 text-gray-500" />
        </div>
      )}
      <div className="flex-1 min-w-0">
        <p className="font-medium truncate">{displayName}</p>
        <p className="text-xs text-muted-foreground font-mono truncate">
          {formatPubkey(pubkey)}
        </p>
        <ClaimedNip05 nip05={metadata?.nip05} className="text-xs" />
      </div>
      {gated && metadata?.picture && (
        <Button
          variant="ghost"
          size="sm"
          aria-label={showPicture ? "Hide profile picture" : "Show profile picture"}
          title={showPicture ? "Hide profile picture" : "Show profile picture"}
          onClick={togglePicture}
          className="h-6 px-1.5 shrink-0"
        >
          {showPicture ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        onClick={() => navigator.clipboard.writeText(pubkey)}
      >
        <Copy className="h-4 w-4" />
      </Button>
    </div>
  );
}

function LinkedEvent({ eventId, onSelect }: { eventId: string; onSelect?: (id: string) => void }) {
  const { nostr } = useNostr();

  const { data: event, isLoading } = useQuery({
    queryKey: ['event', eventId],
    queryFn: async ({ signal }) => {
      const events = await nostr.query(
        [{ ids: [eventId] }],
        { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }
      );
      return events[0] || null;
    },
    staleTime: 60 * 1000,
  });

  if (isLoading) {
    return <Skeleton className="h-16 w-full" />;
  }

  if (!event) {
    return (
      <div className="p-2 border rounded text-xs text-muted-foreground font-mono">
        Event not found: {eventId.slice(0, 16)}...
      </div>
    );
  }

  const kindInfo = getKindInfo(event.kind);

  return (
    <div
      className="p-2 border rounded hover:bg-muted/50 cursor-pointer transition-colors"
      onClick={() => onSelect?.(eventId)}
    >
      <div className="flex items-center justify-between mb-1">
        <Badge variant="outline" className="text-xs">{kindInfo.name}</Badge>
        <span className="text-xs text-muted-foreground">
          {new Date(event.created_at * 1000).toLocaleDateString()}
        </span>
      </div>
      <p className="text-xs text-muted-foreground truncate">
        {event.content?.slice(0, 100) || '(no content)'}
      </p>
    </div>
  );
}

function TagsTable({ tags }: { tags: string[][] }) {
  const [expanded, setExpanded] = useState(false);
  const _displayTags = expanded ? tags : tags.slice(0, 10);

  // Group tags by type. A Map, so a tag's name is only ever a key.
  const tagGroups = new Map<string, string[][]>();
  for (const tag of tags) {
    const type = tag[0] || 'unknown';
    const group = tagGroups.get(type);
    if (group) group.push(tag);
    else tagGroups.set(type, [tag]);
  }

  return (
    <div className="space-y-2">
      {[...tagGroups].map(([type, groupTags]) => (
        <div key={type} className="border rounded p-2">
          <div className="flex items-center gap-2 mb-1">
            <Badge variant="secondary" className="text-xs">{type}</Badge>
            <span className="text-xs text-muted-foreground">({groupTags.length})</span>
          </div>
          <div className="space-y-1">
            {groupTags.slice(0, expanded ? undefined : 3).map((tag, idx) => (
              <div key={idx} className="text-xs font-mono bg-muted/50 p-1 rounded overflow-x-auto">
                {tag.map((val, i) => (
                  <span key={i} className={i === 0 ? 'text-blue-600' : ''}>
                    {i > 0 && ', '}
                    {val.length > 50 ? val.slice(0, 50) + '...' : val}
                  </span>
                ))}
              </div>
            ))}
            {groupTags.length > 3 && !expanded && (
              <p className="text-xs text-muted-foreground">+{groupTags.length - 3} more</p>
            )}
          </div>
        </div>
      ))}
      {tags.length > 10 && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setExpanded(!expanded)}
          className="w-full"
        >
          {expanded ? 'Show less' : `Show all ${tags.length} tags`}
        </Button>
      )}
    </div>
  );
}

// Reports filed against an event or its author, and whether every read of
// them finished (see the related-reports query in EventDetail).
interface RelatedReportsRead {
  reports: NostrEvent[];
  complete: boolean;
}

// Each report once, newest first.
function newestFirstUnique(reports: NostrEvent[]): NostrEvent[] {
  const seen = new Set<string>();
  return reports.filter(r => {
    if (!r.id || seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  }).sort((a, b) => b.created_at - a.created_at);
}

export function EventDetail({ event, onSelectEvent, onSelectPubkey, onViewReports }: EventDetailProps) {
  const { nostr } = useNostr();
  const { toast } = useToast();
  const redirectIfGuarded = useAgeReviewGuardRedirect();
  const api = useAdminApi();
  const { verifyPubkeyBanned, verifyPubkeyUnbanned, verifyEventDeleted } = api;
  const { getModeratorToken } = useCurrentUser();
  const queryClient = useQueryClient();
  const restoreEnvironment = useRestoreEnvironment();

  const [_showRawJson, _setShowRawJson] = useState(false);
  const [confirmBan, setConfirmBan] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [verificationResult, setVerificationResult] = useState<{
    type: 'ban' | 'delete';
    success: boolean;
    message: string;
  } | null>(null);

  const kindInfo = getKindInfo(event.kind);
  const category = getKindCategory(event.kind);

  // Get user stats for the author
  const userStats = useUserStats(event.pubkey);

  // Get moderation status for the author and event
  const moderationStatus = useModerationStatus(event.pubkey, event.id);
  // A ban carried over from a copy of the list that is not current is shown as
  // last known, not in the destructive banner. Right after an Unban it can be
  // exactly wrong. Unban stays on isUserBanned, so the undo remains reachable.
  const userBannedConfirmed = moderationStatus.isUserBanned === true && !moderationStatus.isUserBannedStale;
  // This tab unsuspended the author moments ago; the relay can lag (userStatsCache).
  const justRestored = useJustRestored(event.pubkey);
  // One label for both stats rows (author card and ban dialog), so they cannot
  // disagree. The relay hides a suspended account's content from the stats read.
  const eventCountLabel = userStats.data && authoredContentStat({
    count: userStats.data.postCount,
    incomplete: userStats.data.authoredContentIncomplete,
    suspended: moderationStatus.isUserSuspended,
    suspendedStale: moderationStatus.isUserSuspendedStale,
    // A read of the suspended list is in flight, so a null suspension may yet
    // settle: "checking", not "couldn't".
    suspensionChecking: moderationStatus.isUserSuspensionChecking,
    justRestored,
    noun: 'events',
    limit: RECENT_AUTHORED_LIMIT,
  });

  // readSinceOpened (below) for the query function, which runs outside render:
  // a read since this event was opened has answered, and the latest read did
  // not fail, so the read in hand was made since the event was opened.
  const readSinceOpenedRef = useRef(false);

  // Get reports against this event or user. A read that runs out of time does
  // not fail: NPool.query resolves with whatever had arrived by then. So each
  // read keeps its own timeout signal, and `complete` says whether every read
  // finished before it fired and returned fewer reports than its limit. One
  // that returned its full limit may have left older reports on the relay.
  const { data: relatedReportsRead, isFetchedAfterMount, isError } = useQuery({
    queryKey: ['related-reports', event.id, event.pubkey],
    queryFn: async ({ signal, queryKey }) => {
      const read = async (filter: NostrFilter) => {
        const timeout = AbortSignal.timeout(3000);
        const events = await nostr.query([filter], { signal: AbortSignal.any([signal, timeout]) });
        return { events, complete: !timeout.aborted && events.length < (filter.limit ?? Infinity) };
      };
      const reads: Promise<{ events: NostrEvent[]; complete: boolean }>[] = [];

      // Both spellings: a reporter's client can write the id in uppercase
      // (#315), relay tag filters match exactly, and a CSAM report missed here
      // would not gate the media.
      // Reports on this specific event
      if (event.id) {
        reads.push(read({ kinds: [1984], '#e': hexTagFilterValues(event.id), limit: 50 }));
      }

      // Reports on this user
      reads.push(read({ kinds: [1984], '#p': hexTagFilterValues(event.pubkey), limit: 50 }));

      const results = await Promise.all(reads);
      const reports = results.flatMap(r => r.events);
      const complete = results.every(r => r.complete);

      // A later read that times out (a refetch on window focus, say) keeps
      // what an earlier read since the event was opened found: its reports
      // stay listed, and its verdict stands. One from before the event was
      // opened is not kept, so it cannot lend this read its clean verdict.
      const earlier = readSinceOpenedRef.current
        ? queryClient.getQueryData<RelatedReportsRead>(queryKey)
        : undefined;
      if (!complete && earlier) {
        return { reports: newestFirstUnique([...reports, ...earlier.reports]), complete: earlier.complete };
      }
      return { reports: newestFirstUnique(reports), complete };
    },
    // Read again whenever an event is opened, even with a recent read cached:
    // only a read made since then may show its media (hasHighPriorityReports).
    // staleTime rather than refetchOnMount: 'always', because the events page
    // keeps this pane mounted when another event is picked, and a change of
    // event re-reads only stale data.
    staleTime: 0,
  });
  // A read since this event was opened has answered, and the latest read did
  // not fail. A failed read counts as fetched since then too, but it leaves
  // the read from before in hand.
  const readSinceOpened = isFetchedAfterMount && !isError;
  useEffect(() => {
    readSinceOpenedRef.current = readSinceOpened;
  }, [readSinceOpened]);
  // Partial when a read timed out. Still listed below, but it cannot rule out
  // a sensitive report.
  const relatedReports = relatedReportsRead?.reports;

  const banMutation = useMutation({
    mutationFn: async ({ pubkey, reason }: { pubkey: string; reason: string }) => {
      // A ban or unban changes what the relay shows of the account, so a stats
      // read from before it describes the other state (lib/userStatsCache).
      // Here, around the relay call, rather than in onSuccess or onSettled:
      // onSuccess awaits the verification read, and TanStack runs onSettled
      // only after it, so the reset would wait on it; and this and the unban
      // below await an audit write after the relay call, which would hold it
      // up too. Reset whatever the ban did: one that could not be confirmed
      // may have landed.
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const env = restoreEnvironment; // the environment the action ran in
      const outcome = await runHidingAction(queryClient, pubkey, env, () => act.banPubkey(pubkey, reason));
      // The ban has landed, so a failed audit write must not fail the mutation:
      // that would read as a failed ban and invite a retry.
      let auditRecorded = true;
      try {
        await act.logDecision({
          targetType: 'pubkey',
          targetId: pubkey,
          action: 'ban_user',
          reason,
        });
      } catch (error) {
        auditRecorded = false;
        console.warn('[EventDetail] ban audit log failed', error);
      }
      return { pubkey, outcome, auditRecorded };
    },
    onSuccess: async ({ pubkey, outcome, auditRecorded }) => {
      void invalidateDecisionReads(queryClient);
      queryClient.invalidateQueries({ queryKey: ['banned-users'] });
      // Re-reads the account lists itself, from after the action.
      moderationStatus.recheckAfterAction();
      // These results wait for the audit row: see showLateResult.
      showLateResult(toast, null, {
        title: withAuditNote("User banned", auditRecorded),
        standaloneText: "Verifying...",
      }, !auditRecorded);
      setConfirmBan(false);

      // Verify the ban worked
      setIsVerifying(true);
      setVerificationResult(null);
      try {
        const verified = await verifyPubkeyBanned(pubkey);
        setVerificationResult({
          type: 'ban',
          success: verified === true,
          message: verified === null
            ? VERIFICATION_INCONCLUSIVE
            : verified
              ? 'User ban verified - pubkey is in banned list'
              : 'Warning: User may not be banned - not found in banned list',
        });
        // A note means banPubkey already found this ban on the list, so it
        // outranks a second check that can wobble under the same slow relay.
        const note = banSuccessNote(outcome);
        // A note says part of the ban could not be confirmed: a warning too.
        showLateResult(toast, null, note ? { title: withAuditNote("User banned", auditRecorded), description: note } : {
          title: withAuditNote(verified ? "Ban Verified" : "Verification Warning", auditRecorded),
          description: verified
            ? "User is confirmed banned on relay"
            : "Could not confirm ban - check relay manually",
          variant: verified ? "default" : "destructive",
        }, Boolean(note) || !(verified === true && auditRecorded));
      } catch {
        setVerificationResult({
          type: 'ban',
          success: false,
          message: 'Could not verify ban status',
        });
      } finally {
        setIsVerifying(false);
      }
    },
    onError: (error: Error) => {
      refreshAfterUnconfirmedBan(error, queryClient);
      toast(banFailureToast(error));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async ({ eventId, reason }: { eventId: string; reason: string }) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      await act.deleteEvent(eventId, reason);
      // As for a ban, above: the delete stands even if the audit write fails.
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
            action: 'delete_event',
            reason,
          });
        } catch (error) {
          auditRecorded = false;
          console.warn('[EventDetail] delete audit log failed', error);
        }
        // Passed on even though this screen reports it: its toast can be
        // replaced before it is seen, so a repeat beats a lost warning.
        return earlierRecorded && auditRecorded;
      });
      return { eventId, auditRecorded, earlierRecorded: earlierRowsRecorded };
    },
    onSuccess: async ({ eventId, auditRecorded, earlierRecorded }) => {
      void invalidateDecisionReads(queryClient);
      queryClient.invalidateQueries({ queryKey: ['relay-events'] });
      moderationStatus.recheckAfterContentAction();
      // These results can wait on the queue: see showLateResult.
      showLateResult(toast, eventId, {
        title: withAuditNote("Event deleted", auditRecorded, earlierRecorded),
        standaloneText: "Verifying...",
      }, !(auditRecorded && earlierRecorded));
      setConfirmDelete(false);

      // Verify the deletion worked
      setIsVerifying(true);
      setVerificationResult(null);
      try {
        const verified = await verifyEventDeleted(eventId);
        setVerificationResult({
          type: 'delete',
          success: verified === true,
          message: verified === null
            ? VERIFICATION_INCONCLUSIVE
            : verified
              ? 'Event deletion verified - no longer accessible on relay'
              : 'Warning: Event may still be accessible on relay',
        });
        // The first toast may be replaced before it is seen (one toast at a
        // time), so the check repeats the audit notes rather than lose them.
        showLateResult(toast, eventId, {
          title: withAuditNote(verified ? "Deletion Verified" : "Verification Warning", auditRecorded, earlierRecorded),
          description: verified
            ? "Event is confirmed deleted from relay"
            : "Event may still be accessible - check relay manually",
          variant: verified ? "default" : "destructive",
        }, !(verified === true && auditRecorded && earlierRecorded));
      } catch {
        setVerificationResult({
          type: 'delete',
          success: false,
          message: 'Could not verify deletion status',
        });
      } finally {
        setIsVerifying(false);
      }
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to delete event",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const unbanMutation = useMutation({
    mutationFn: async ({ pubkey }: { pubkey: string }) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      await act.unbanPubkey(pubkey);
      // As for a ban, above: not held up by the audit write below. No restore
      // window: a ban usually purged the posts, so "posts can take a few
      // minutes to reappear" would mislead. Reset only.
      void resetAccountContentReads(queryClient, pubkey);
      // The unban has landed, so a failed audit write must not fail the
      // mutation: that would read as a failed unban and invite a retry.
      let auditRecorded = true;
      try {
        await act.logDecision({
          targetType: 'pubkey',
          targetId: pubkey,
          action: 'unban_user',
          reason: 'Unbanned from event viewer',
        });
      } catch (error) {
        auditRecorded = false;
        console.warn('[EventDetail] unban audit log failed', error);
      }
      return { pubkey, auditRecorded };
    },
    onSuccess: async ({ pubkey, auditRecorded }) => {
      void invalidateDecisionReads(queryClient);
      queryClient.invalidateQueries({ queryKey: ['banned-users'] });
      // Re-reads the account lists itself, from after the action.
      moderationStatus.recheckAfterAction();
      // This result waits for the audit row: see showLateResult.
      showLateResult(toast, null, {
        title: withAuditNote("User unbanned", auditRecorded),
        standaloneText: "Verifying...",
      }, !auditRecorded);

      setIsVerifying(true);
      setVerificationResult(null);
      try {
        const verified = await verifyPubkeyUnbanned(pubkey);
        setVerificationResult({
          type: 'ban',
          success: verified === true,
          message: verified === null
            ? VERIFICATION_INCONCLUSIVE
            : verified
              ? 'Unban verified - user is no longer in banned list'
              : 'Warning: User may still be banned',
        });
      } catch {
        setVerificationResult({
          type: 'ban',
          success: false,
          message: 'Could not verify unban status',
        });
      } finally {
        setIsVerifying(false);
      }
    },
    onError: (error: Error, variables: { pubkey: string }) => {
      if (redirectIfGuarded(error, variables.pubkey)) return;
      toast({
        title: "Failed to unban user",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const restoreMutation = useMutation({
    mutationFn: async ({ eventId }: { eventId: string }) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const result = await act.restoreEvent(eventId, 'Restored from event viewer');
      // After the event's earlier rows (eventAuditQueue), as for a delete.
      let auditRecorded = true;
      // Whether the event's earlier rows were written (eventAuditQueue carries a failure).
      let earlierRowsRecorded = true;
      await queueEventAudit(queryClient, api.apiUrl, eventId, async (earlierRecorded) => {
        earlierRowsRecorded = earlierRecorded;
        try {
          await act.logDecision({
            targetType: 'event',
            targetId: eventId,
            action: 'restore_event',
            reason: 'Restored from event viewer',
          });
        } catch (error) {
          auditRecorded = false;
          console.warn('[EventDetail] restore audit log failed', error);
        }
        // Passed on even though this screen reports it: its toast can be
        // replaced before it is seen, so a repeat beats a lost warning.
        return earlierRecorded && auditRecorded;
      });
      return {
        eventId,
        recorded: result.recorded === true,
        reconciled: result.reconciled !== false,
        auditRecorded,
        earlierRecorded: earlierRowsRecorded,
      };
    },
    onSuccess: async ({ eventId, recorded, reconciled, auditRecorded, earlierRecorded }) => {
      void invalidateDecisionReads(queryClient);
      queryClient.invalidateQueries({ queryKey: ['relay-events'] });
      moderationStatus.recheckAfterContentAction();
      showLateResult(toast, eventId, recorded && reconciled
        ? { title: withAuditNote("Event restored", auditRecorded, earlierRecorded) }
        : {
            title: withAuditNote(recorded ? "Restore recorded; final relay state uncertain" : "Restore applied but not recorded",
              auditRecorded, earlierRecorded),
            description: recorded
              ? "Verify the event state before retrying."
              : "ReportWatcher may reverse this decision.",
            variant: "destructive",
          }, !(recorded && reconciled && auditRecorded && earlierRecorded));
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to restore event",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  // Manual re-verification function
  const handleReVerify = async (type: 'ban' | 'delete') => {
    setIsVerifying(true);
    setVerificationResult(null);
    try {
      if (type === 'ban') {
        const verified = await verifyPubkeyBanned(event.pubkey);
        setVerificationResult({
          type: 'ban',
          success: verified === true,
          message: verified === null
            ? VERIFICATION_INCONCLUSIVE
            : verified
              ? 'User ban verified - pubkey is in banned list'
              : 'User is NOT in banned list',
        });
      } else {
        const verified = await verifyEventDeleted(event.id);
        setVerificationResult({
          type: 'delete',
          success: verified === true,
          message: verified === null
            ? VERIFICATION_INCONCLUSIVE
            : verified
              ? 'Event is deleted from relay'
              : 'Event is still accessible on relay',
        });
      }
    } catch {
      setVerificationResult({
        type,
        success: false,
        message: VERIFICATION_INCONCLUSIVE,
      });
    } finally {
      setIsVerifying(false);
    }
  };

  // Extract linked events and pubkeys
  const linkedEvents = event.tags.filter(t => t[0] === 'e').map(t => t[1]);
  const linkedPubkeys = event.tags.filter(t => t[0] === 'p').map(t => t[1]);
  const linkedAddresses = event.tags.filter(t => t[0] === 'a');

  // Extract URLs from content (non-media URLs for external links section)
  const urls = extractUrls(event.content || '');
  const otherUrls = urls.filter(u => !isMediaUrl(u));

  // Whether any related report has a high-priority category (CSAM, etc.), so
  // media starts hidden to protect moderators. True as soon as a loaded report
  // is one, cached or not. False only once a read made since this event was
  // opened has finished complete and found none, and the latest read did not
  // fail: a cached read can predate a report filed since. Undefined while that
  // is unknown: no such read has finished, the latest read failed, or one
  // timed out with nothing sensitive in what arrived.
  const hasHighPriorityReports = useMemo(() => {
    if (!relatedReportsRead) return undefined;
    const { reports, complete } = relatedReportsRead;
    const sensitive = reports.some(r => HIGH_PRIORITY_CATEGORIES.includes(getReportCategory(r)))
      || hasCsamSignal(reports);
    if (sensitive) return true;
    return complete && readSinceOpened ? false : undefined;
  }, [relatedReportsRead, readSinceOpened]);
  // The default for the event's media and a profile's images: null while the
  // reports are not known, so a sensitive verdict still re-hides media
  // revealed meanwhile.
  const mediaShownByDefault = hasHighPriorityReports === undefined ? null : !hasHighPriorityReports;

  // Extract sha256 hashes for classifier components
  const mediaHashes = extractMediaHashes(event.content || '', event.tags);
  const primarySha256 = mediaHashes.length > 0 ? mediaHashes[0] : null;

  return (
    <>
      {/* Ban Confirmation Dialog */}
      <AlertDialog open={confirmBan} onOpenChange={setConfirmBan}>
        <AlertDialogContent className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>Ban User?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3">
                <p>This will ban this user from the relay. This can be reversed.</p>

                {/* User Identifier */}
                <div className="bg-muted px-3 py-2 rounded">
                  <UserIdentifier
                    pubkey={event.pubkey}
                    showAvatar
                    avatarSize="md"
                    variant="block"
                    linkToProfile
                  />
                </div>

                {/* User Stats */}
                {userStats.data && (
                  <div className="flex gap-4 text-xs text-muted-foreground p-2 bg-muted/50 rounded">
                    <span className="flex items-center gap-1">
                      <FileText className="h-3 w-3" />
                      {eventCountLabel}
                    </span>
                    <span className="flex items-center gap-1">
                      <Flag className="h-3 w-3" />
                      {historyStat(userStats.data.reportCount, userStats.data.reportsTruncated, userStats.data.reportsIncomplete, 'reports')}
                    </span>
                    <span className="flex items-center gap-1">
                      <Tag className="h-3 w-3" />
                      {historyStat(userStats.data.labelCount, userStats.data.labelsTruncated, userStats.data.labelsIncomplete, 'labels')}
                    </span>
                  </div>
                )}

                {/* Related Reports Summary */}
                {/* Reads the same source as the stats row above (userStats.reportCount), not
                    relatedReports: that read is capped at 50 per filter, so on a heavily
                    reported account it disagreed with the full-history count above it. */}
                {userStats.data && (userStats.data.reportsIncomplete || userStats.data.reportCount > 0) && (
                  <div className="p-2 bg-destructive/10 border border-destructive/20 rounded text-xs">
                    <span className="font-medium text-destructive">
                      <AlertTriangle className="h-3 w-3 inline mr-1" />
                      {userStats.data.reportsIncomplete
                        ? 'Report history unavailable'
                        : `This user has ${historyCount(userStats.data.reportCount, userStats.data.reportsTruncated)} report${userStats.data.reportsTruncated || userStats.data.reportCount !== 1 ? 's' : ''} against them`}
                    </span>
                  </div>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={banMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                banMutation.mutate({
                  pubkey: event.pubkey,
                  reason: `Banned from event viewer`,
                });
              }}
              disabled={banMutation.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {banMutation.isPending ? 'Banning...' : 'Ban User'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Event Confirmation Dialog */}
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Ban Event?</AlertDialogTitle>
            <AlertDialogDescription>
              This will remove this event from the relay. The content will no longer be served. This can be reversed.
              <br />
              <code className="text-xs bg-muted px-1 py-0.5 rounded mt-2 inline-block">
                {event.id?.slice(0, 24)}...
              </code>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (event.id) {
                  deleteMutation.mutate({
                    eventId: event.id,
                    reason: `Deleted from event viewer`,
                  });
                }
              }}
              disabled={deleteMutation.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleteMutation.isPending ? 'Banning...' : 'Ban Event'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

    <div className="h-full flex flex-col overflow-hidden">
    <ScrollArea className="flex-1 min-h-0">
      <div className="p-4 space-y-4">
        {/* Moderation Status Banner */}
        {(userBannedConfirmed || moderationStatus.isEventGone) && (
          <Alert variant="destructive" className="border-destructive/50 bg-destructive/10">
            <ShieldAlert className="h-4 w-4" />
            <AlertDescription className="flex items-center justify-between">
              <span className="font-medium">
                {userBannedConfirmed && moderationStatus.isEventGone
                  ? 'This user is banned and this event has been deleted from the relay.'
                  : userBannedConfirmed
                    ? 'This user is banned from the relay.'
                    : 'This event has been deleted from the relay.'}
              </span>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleReVerify(userBannedConfirmed ? 'ban' : 'delete')}
                  disabled={isVerifying}
                  className="h-7 text-xs"
                >
                  {isVerifying ? (
                    <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                  ) : (
                    <CheckCircle className="h-3 w-3 mr-1" />
                  )}
                  Re-verify
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}
        {moderationStatus.isUserBanned === true && moderationStatus.isUserBannedStale && (
          <div className="flex items-center gap-2 p-2 rounded bg-muted">
            <Ban className="h-4 w-4 text-muted-foreground shrink-0" />
            <span className="text-sm font-medium text-muted-foreground flex-1">
              {/* Every Unban lands here while its check runs: nothing has
                  failed to confirm the ban yet. */}
              {moderationStatus.isUserBanChecking
                ? 'Last known: banned. Checking now.'
                : 'Last known: banned. The latest check could not confirm it.'}
            </span>
            {/* Re-check, as in the report pane: it re-runs the status check, so
                an answer from the relay replaces "last known". The banner's
                Re-verify only reports a result and would leave this note up.
                Keyed on the same flag as the note, so the button does not offer
                a Re-check beside "Checking now." while the banned list is still
                re-reading after the live check has answered. */}
            <Button
              variant="ghost"
              size="sm"
              onClick={moderationStatus.recheck}
              disabled={moderationStatus.isUserBanChecking}
              className="h-6 text-xs px-2"
            >
              <RefreshCw className={`h-3 w-3 mr-1 ${moderationStatus.isUserBanChecking ? 'animate-spin' : ''}`} />
              {moderationStatus.isUserBanChecking ? 'Checking...' : 'Re-check'}
            </Button>
          </div>
        )}

        {/* Verification Result */}
        {verificationResult && (
          <Alert variant={verificationResult.success ? "default" : "destructive"} className={verificationResult.success ? "border-green-500/50 bg-green-500/10" : ""}>
            {verificationResult.success ? (
              <CheckCircle className="h-4 w-4 text-green-600" />
            ) : (
              <XCircle className="h-4 w-4" />
            )}
            <AlertDescription className="flex items-center justify-between">
              <span>{verificationResult.message}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setVerificationResult(null)}
                className="h-6 px-2"
              >
                Dismiss
              </Button>
            </AlertDescription>
          </Alert>
        )}

        {/* Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge variant="outline">{kindInfo.name}</Badge>
            <Badge variant="secondary">{category}</Badge>
            {kindInfo.nip && (
              <Badge variant="outline" className="text-xs">
                {kindInfo.nip}
              </Badge>
            )}
            {relatedReports && relatedReports.length > 0 && (
              <Badge variant="destructive" className="gap-1">
                <Flag className="h-3 w-3" />
                {relatedReports.length} report{relatedReports.length !== 1 ? 's' : ''}
              </Badge>
            )}
          </div>
          <span className="text-xs text-muted-foreground">
            {new Date(event.created_at * 1000).toLocaleString()}
          </span>
        </div>

        {/* Kind Description */}
        <p className="text-sm text-muted-foreground">{kindInfo.description}</p>

        {/* Author */}
        <Card>
          <CardHeader className="py-2 px-3">
            <CardTitle className="text-sm flex items-center gap-2">
              <User className="h-4 w-4" />
              Author
            </CardTitle>
          </CardHeader>
          <CardContent className="py-2 px-3 space-y-3">
            <AuthorCard pubkey={event.pubkey} showPictureByDefault={mediaShownByDefault} />
            {/* User Stats */}
            {userStats.data && (
              <div className="flex gap-4 text-xs text-muted-foreground pt-2 border-t">
                <span className="flex items-center gap-1">
                  <FileText className="h-3 w-3" />
                  {eventCountLabel}
                </span>
                <span className="flex items-center gap-1">
                  <Flag className="h-3 w-3" />
                  {historyStat(userStats.data.reportCount, userStats.data.reportsTruncated, userStats.data.reportsIncomplete, 'reports')}
                </span>
                <span className="flex items-center gap-1">
                  <Tag className="h-3 w-3" />
                  {historyStat(userStats.data.labelCount, userStats.data.labelsTruncated, userStats.data.labelsIncomplete, 'labels')}
                </span>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Content */}
        {event.content && (
          event.kind === 0 ? (
            <ProfileMetadataCard content={event.content} eventId={event.id} showImagesByDefault={mediaShownByDefault} />
          ) : (
            <Card>
              <CardHeader className="py-2 px-3">
                <CardTitle className="text-sm flex items-center gap-2">
                  <MessageSquare className="h-4 w-4" />
                  Content
                </CardTitle>
              </CardHeader>
              <CardContent className="py-2 px-3">
                <div className="whitespace-pre-wrap break-words text-sm max-h-96 overflow-y-auto">
                  {event.content}
                </div>
              </CardContent>
            </Card>
          )
        )}

        {/* Media Preview - collapsed by default until the event's reports are
            known to hold nothing high-priority */}
        <MediaPreview
          event={event}
          showByDefault={mediaShownByDefault}
          maxItems={4}
        />

        {/* Hive AI Content Moderation */}
        <HiveAIReport eventTags={event.tags} />

        {/* AI Detection (Reality Defender multi-provider) */}
        <AIDetectionReport eventTags={event.tags} eventId={event.id} />

        {/* Scene Classification (VLM) */}
        {primarySha256 && <SceneClassification sha256={primarySha256} />}

        {/* Transcript / Topic Analysis */}
        {primarySha256 && <TranscriptAnalysis sha256={primarySha256} />}

        {/* Related Reports */}
        {relatedReports && relatedReports.length > 0 && (
          <>
            <Separator />
            <Card>
              <CardHeader className="py-2 px-3">
                <CardTitle className="text-sm flex items-center gap-2">
                  <Flag className="h-4 w-4" />
                  {relatedReports.length} Related Report{relatedReports.length !== 1 ? 's' : ''}
                </CardTitle>
              </CardHeader>
              <CardContent className="py-2 px-3">
                <ReporterList
                  reports={relatedReports}
                  onViewProfile={onSelectPubkey}
                  onViewPosts={onSelectPubkey}
                  maxVisible={3}
                />
              </CardContent>
            </Card>
          </>
        )}

        <Tabs defaultValue="links" className="w-full">
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="links" className="text-xs">
              <Link className="h-3 w-3 mr-1" />
              Links ({linkedEvents.length + linkedPubkeys.length})
            </TabsTrigger>
            <TabsTrigger value="tags" className="text-xs">
              <Tag className="h-3 w-3 mr-1" />
              Tags ({event.tags.length})
            </TabsTrigger>
            <TabsTrigger value="raw" className="text-xs">
              <FileJson className="h-3 w-3 mr-1" />
              JSON
            </TabsTrigger>
          </TabsList>

          {/* Linked Events/Pubkeys */}
          <TabsContent value="links" className="space-y-3 mt-3">
            {linkedEvents.length > 0 && (
              <div>
                <h4 className="text-sm font-medium mb-2 flex items-center gap-1">
                  <Hash className="h-4 w-4" />
                  Referenced Events ({linkedEvents.length})
                </h4>
                <div className="space-y-2">
                  {linkedEvents.slice(0, 5).map((id) => (
                    <LinkedEvent key={id} eventId={id} onSelect={onSelectEvent} />
                  ))}
                  {linkedEvents.length > 5 && (
                    <p className="text-xs text-muted-foreground">+{linkedEvents.length - 5} more</p>
                  )}
                </div>
              </div>
            )}

            {linkedPubkeys.length > 0 && (
              <div>
                <h4 className="text-sm font-medium mb-2 flex items-center gap-1">
                  <User className="h-4 w-4" />
                  Referenced Users ({linkedPubkeys.length})
                </h4>
                <div className="space-y-2">
                  {/* The author named here (a self-reply, say) is the account
                      the author card above gates, so it is gated here too.
                      Other named accounts are not. */}
                  {linkedPubkeys.slice(0, 5).map((pk) => (
                    <AuthorCard
                      key={pk}
                      pubkey={pk}
                      showPictureByDefault={pk === event.pubkey ? mediaShownByDefault : undefined}
                    />
                  ))}
                  {linkedPubkeys.length > 5 && (
                    <p className="text-xs text-muted-foreground">+{linkedPubkeys.length - 5} more</p>
                  )}
                </div>
              </div>
            )}

            {linkedAddresses.length > 0 && (
              <div>
                <h4 className="text-sm font-medium mb-2 flex items-center gap-1">
                  <Link className="h-4 w-4" />
                  Addressable References ({linkedAddresses.length})
                </h4>
                <div className="space-y-1">
                  {linkedAddresses.map((tag, idx) => (
                    <div key={idx} className="text-xs font-mono bg-muted p-2 rounded">
                      {tag[1]}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {otherUrls.length > 0 && (
              <div>
                <h4 className="text-sm font-medium mb-2 flex items-center gap-1">
                  <ExternalLink className="h-4 w-4" />
                  External Links ({otherUrls.length})
                </h4>
                <div className="space-y-1">
                  {otherUrls.map((url, idx) => (
                    <a
                      key={idx}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-blue-600 hover:underline block truncate"
                    >
                      {url}
                    </a>
                  ))}
                </div>
              </div>
            )}

            {linkedEvents.length === 0 && linkedPubkeys.length === 0 && linkedAddresses.length === 0 && otherUrls.length === 0 && (
              <p className="text-sm text-muted-foreground text-center py-4">
                No linked events or references
              </p>
            )}
          </TabsContent>

          {/* Tags */}
          <TabsContent value="tags" className="mt-3">
            {event.tags.length > 0 ? (
              <TagsTable tags={event.tags} />
            ) : (
              <p className="text-sm text-muted-foreground text-center py-4">
                No tags
              </p>
            )}
          </TabsContent>

          {/* Raw JSON */}
          <TabsContent value="raw" className="mt-3">
            <div className="relative">
              <Button
                variant="ghost"
                size="sm"
                className="absolute top-2 right-2 z-10"
                onClick={() => navigator.clipboard.writeText(JSON.stringify(event, null, 2))}
              >
                <Copy className="h-4 w-4" />
              </Button>
              <pre className="text-xs bg-muted p-3 rounded overflow-x-auto max-h-96">
                {JSON.stringify(event, null, 2)}
              </pre>
            </div>
          </TabsContent>
        </Tabs>

        {/* Event IDs */}
        <Card>
          <CardHeader className="py-2 px-3">
            <CardTitle className="text-sm flex items-center gap-2">
              <Hash className="h-4 w-4" />
              Event IDs
            </CardTitle>
          </CardHeader>
          <CardContent className="py-2 px-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">Event ID (hex):</span>
              <div className="flex items-center gap-1">
                <code className="text-xs font-mono">{event.id?.slice(0, 24)}...</code>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => navigator.clipboard.writeText(event.id || '')}
                >
                  <Copy className="h-3 w-3" />
                </Button>
              </div>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">Note ID (bech32):</span>
              <div className="flex items-center gap-1">
                <code className="text-xs font-mono">{formatEventId(event.id || '')}</code>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    try {
                      navigator.clipboard.writeText(nip19.noteEncode(event.id || ''));
                    } catch {
                      // Ignore copy errors
                    }
                  }}
                >
                  <Copy className="h-3 w-3" />
                </Button>
              </div>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">Signature:</span>
              <div className="flex items-center gap-1">
                <code className="text-xs font-mono">{event.sig?.slice(0, 16)}...</code>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => navigator.clipboard.writeText(event.sig || '')}
                >
                  <Copy className="h-3 w-3" />
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

      </div>
    </ScrollArea>

      {/* Action Buttons - fixed at bottom */}
      <div className="border-t bg-background p-4 space-y-3 shrink-0">
          {/* Navigation actions */}
          <div className="flex flex-wrap gap-2">
            {onSelectPubkey && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => onSelectPubkey(event.pubkey)}
              >
                <User className="h-4 w-4 mr-1" />
                View All by User
              </Button>
            )}
            {onViewReports && relatedReports && relatedReports.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => onViewReports(event.pubkey)}
              >
                <Flag className="h-4 w-4 mr-1" />
                View in Reports
              </Button>
            )}
          </div>

          {/* Enforcement actions */}
          <div className="flex flex-wrap gap-2">
            {moderationStatus.isEventGone ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (event.id) restoreMutation.mutate({ eventId: event.id });
                }}
                disabled={restoreMutation.isPending}
                title="Restore this event to the relay. This reverses the ban."
              >
                <Undo2 className="h-4 w-4 mr-1" />
                {restoreMutation.isPending ? 'Restoring...' : 'Restore Event'}
              </Button>
            ) : (
              <Button
                variant="destructive"
                size="sm"
                onClick={() => setConfirmDelete(true)}
                disabled={deleteMutation.isPending}
                title="Ban this event from the relay. This can be reversed."
              >
                <ShieldX className="h-4 w-4 mr-1" />
                Ban Event
              </Button>
            )}
            {moderationStatus.isUserBanned ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => unbanMutation.mutate({ pubkey: event.pubkey })}
                disabled={unbanMutation.isPending}
                title="Unban this user from the relay. This reverses the ban."
              >
                <UserCheck className="h-4 w-4 mr-1" />
                {unbanMutation.isPending ? 'Unbanning...' : 'Unban User'}
              </Button>
            ) : (
              <Button
                variant="destructive"
                size="sm"
                onClick={() => setConfirmBan(true)}
                disabled={banMutation.isPending}
                title="Ban this user from the relay. This can be reversed."
              >
                <UserX className="h-4 w-4 mr-1" />
                Ban User
              </Button>
            )}
          </div>
      </div>
    </div>
    </>
  );
}
