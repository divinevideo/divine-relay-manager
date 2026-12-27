// ABOUTME: Full detail view for a selected report in the split-pane layout
// ABOUTME: Combines thread context, user profile, AI summary, and action buttons

import { useState, useMemo, useEffect, useLayoutEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQueryClient, type QueryFilters } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getToasts, useToast, whenNoToastOpen } from "@/hooks/useToast";
import { ToastAction } from "@/components/ui/toast";
import { useReportContext } from "@/hooks/useReportContext";
import { isRepostKind, looksLikeEventCopy, verifiedRepostedEvent } from "@/lib/nip18";
import { useBannedEvent } from "@/hooks/useBannedEvent";
import {
  bannedEventQueryKey,
  bannedEventQueryPrefix,
  isBannedEventReadTainted,
  notifyBannedEventRestored,
  subscribeToBannedEventRestores,
  useBannedEventTaintVersion,
  refreshBannedEventReadsAfterUnsuspend,
  suspendBannedEventReads,
} from "@/lib/bannedEventKey";
import { ReviewBrief } from "@/components/ReviewBrief";
import { useUserSummary } from "@/hooks/useUserSummary";
import { useModerationStatus } from "@/hooks/useModerationStatus";
import { ThreadContext } from "@/components/ThreadContext";
import { NamedAccountNotice } from "@/components/NamedAccountNotice";
import { UserProfileCard } from "@/components/UserProfileCard";
import { SuspendedPostViewer } from "@/components/suspended/SuspendedContentPanel";
import { deriveGoneCause } from "@/lib/goneCause";
import { UserIdentifier } from "@/components/UserIdentifier";
import { ReporterInline } from "@/components/ReporterCard";
import { AccountTypeLabel } from "@/components/AccountTypeBadge";
import { refreshAccountStatusAfterMirror } from "@/lib/accountStatusCache";
import { useJustRestored, useRestoreEnvironment } from "@/lib/userStatsCache";
import { ReportClientText } from "@/components/ReportClientText";
import { AISummary } from "@/components/AISummary";

import { ThreadModal } from "@/components/ThreadModal";
import { useAdminApi, type ModeratorApi } from "@/hooks/useAdminApi";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useAppContext } from "@/hooks/useAppContext";
import { historyCount } from "@/lib/historyCount";
import { overflowLine } from "@/lib/overflowLine";
import { invalidateDecisionReads, invalidateResolutionState } from "@/lib/queueInvalidation";
import { pendingEventAudit, queueEventAudit } from "@/lib/eventAuditQueue";
import { showLateResult } from "@/lib/lateResultToast";
import { extractMediaFiles, type ResolutionStatus } from "@/lib/adminApi";
import { useMediaStatus } from "@/hooks/useMediaStatus";
import { useDecisionLog } from "@/hooks/useDecisionLog";
import { AUDIT_NOT_RECORDED, withAuditNote } from "@/lib/auditToast";
import { latestHandlingAcross, listNotMarkedAloneToast, listNotMarkedToast, recordOnSeries } from "@/lib/seriesDecision";
import { AccountHistoryCard } from "@/components/AccountHistory";
import { useAccountNotices } from "@/hooks/useAccountNotices";
import { DecisionList } from "@/components/DecisionList";
import { HiveAIReport } from "@/components/HiveAIReport";
import { AIDetectionReport } from "@/components/AIDetectionReport";
import { MediaPreview } from "@/components/MediaPreview";
import { BulkDeleteByKind } from "@/components/BulkDeleteByKind";
import { EventActions } from "@/components/EventActions";
import { UserActions, type UserActionChange } from "@/components/UserActions";
import { LinkedTicketPanel } from "@/components/LinkedTicketPanel";
import { linkedTicketTarget } from "@/lib/linkedTicketTarget";
import { HIGH_PRIORITY_CATEGORIES, getCategoryLabel, getReportCategory, hasCsamSignal, isHex64, userStatsQueryKey } from "@/lib/constants";
import { SWITCH_STATE_LABELS, type SwitchState } from "@/lib/sensitiveSwitch";
import { ageReviewCategory, classifyReport } from "../../shared/report-classification";
import { KIND_NAMES } from "@/lib/kindNames";
import { Flag, CheckCircle, History, Ban, ShieldX, User, Repeat2, FileCode, RefreshCw, EyeOff, Eye, AlertTriangle } from "lucide-react";
import { CopyableId, CopyableTags } from "@/components/CopyableId";
import { RelatedReportsCard } from "@/components/RelatedReportsCard";
import { ReportedListCard } from "@/components/ReportedListCard";
import { SeriesPanel } from "@/components/SeriesPanel";
import { EpisodeBanner } from "@/components/EpisodeBanner";
import { episodeSeriesAddress, isListEntry, isSeriesList } from "@/lib/series";
import { LIST_KIND, LIST_KIND_LABEL, firstValuedD, isListKind, isVersionOf, parseListAddress } from "../../shared/list-report";
import { canonicalHex64 } from "../../shared/hex-id";
import type { ReportTarget } from "../../shared/report-target";
import { toUtcIso } from "../../shared/age-review";
import { handledBeforeBanText, type HandledBeforeView } from "@/lib/reportResolution";
import { withAuditNote as withAuditTitle } from "@/lib/auditNote";
import { EARLIER_NOT_RECORDED, gapsAloneToast, withGaps, type AuditGaps } from "@/lib/auditGaps";
import type { NostrEvent } from "@nostrify/nostrify";

function getKindLabel(kind: number): string {
  if (isListKind(kind)) return LIST_KIND_LABEL[kind];
  const entry = KIND_NAMES[kind];
  if (!entry) return `Event (kind ${kind})`;
  // Use short, moderator-friendly names
  if ([34235, 34236].includes(kind)) return 'Video';
  if (kind === 1111) return 'Comment';
  if (kind === 1) return 'Note';
  if (isRepostKind(kind)) return 'Repost';
  if (kind === 0) return 'Profile';
  return entry.name;
}

interface ReportDetailProps {
  report: NostrEvent | null;
  allReportsForTarget?: NostrEvent[];
  allReportsForTargetTruncated?: boolean;
  // allReportsForTarget may not be all of this target's reports, so a report on
  // it that signals CSAM may be missing. Media and avatars then start hidden
  // whatever the loaded reports say, until clicked. Not the same as
  // allReportsForTargetTruncated, which only drives the "N+" floor mark: a read
  // that stopped early is partial, but a partial set is also one that was never
  // read for this target (a history page, or a fallback pool).
  targetReportsMayBePartial?: boolean;
  // The open report's target has left the list (handled elsewhere): none of its
  // reports is in hand, and it went missing with no read in flight that could
  // have brought it back. The queue decides this, since only it knows both
  // reads; a target that is only being re-read is not one. Once true, it stays
  // true through later reads until the target's reports are back in hand.
  targetLeftList?: boolean;
  onDismiss?: () => void;
  // Which side of the queue's Pending review switch this report's target is
  // on. Undefined outside it. Only 'not-hidden' gets a badge here: the pane's
  // own auto-hide banner and badge already describe the auto-hidden states.
  switchState?: SwitchState;
  // Set only when the queue counts this report as handled before (#324): a
  // person handled its item, then this report came. The history of that
  // handling (newest first), whose it is, and a relay ban on the account or
  // the post's author, as the queue read them, so the pane and the queue row
  // cannot disagree. The Handled before card lists it.
  handledBefore?: HandledBeforeView;
  // The queue's dated rule has a person's handling on this report's own target
  // since its last reopen: a decision, or a resolution label (#324). A target
  // handled only by a label has no handling row in the decision log, yet the
  // queue counts it and a Reopen cancels it, so Reopen shows on this as well.
  queueHandled?: boolean;
  // Whether the queue's author rule applies to this post's report (#432): the
  // author the queue reads (the report's p tag) is relay-banned, matched as
  // the relay matches. The ban then keeps the report handled whatever its own
  // handling, so Reopen is not offered. Null when the queue cannot say, and by
  // default, so a caller that omits it gets the qualified promise rather than
  // an unchecked one. The pane's own ban check reads another author (the event's) and
  // ignores case, so it cannot stand in for this. Unused on an account report.
  authorBanned?: boolean | null;
  // Whether an age-review decision on the post's author keeps this under-16
  // report handled in the queue (keptByAgeReview in lib/reportResolution). The
  // post's own Reopen cannot bring it back, so Reopen is not offered.
  keptByAgeReview?: boolean;
  // What the queue groups this report by: its list address for a list report,
  // else the event or account. Declared ahead of the series panel and episode
  // banner, which read it.
  groupTarget?: ReportTarget | null;
  // Each list address in the queue, mapped to the report its row opens.
  seriesItems?: ReadonlyMap<string, NostrEvent>;
  // Opens another report in the queue.
  onOpenReport?: (report: NostrEvent) => void;
}

// Reopen's promise, in its tooltip and its toast. While the queue cannot say
// whether the post's author is banned, a ban may still keep the earlier
// reports handled (#432), so the promise is qualified.
const REOPEN_PROMISE = "Its history is kept, and reports filed before now count as new again.";
const REOPEN_PROMISE_AUTHOR_UNKNOWN =
  "Its history is kept. Reports filed before now count as new again unless the post's author is banned, which keeps them handled.";

const ACCOUNT_HANDLED_BEFORE_PROMPT =
  "This account was handled before. Does this report, with the account's current state, change the call?";

type ReviewToast = { title: string; description?: string; variant?: 'destructive'; duration?: number };
// What a list item's audit writes failed to record (logAudit).
type AuditNotes = { auditFailed: boolean; listNotMarked: boolean };

// The pane's warning when the opened report's own event is not a version of the
// list the report is grouped under.
const NOT_A_VERSION_WARNING = "This report's event isn't a version of this list";

// What Dismiss or Mark reviewed tells the moderator, from what the worker did.
// Also what a failed audit or list write joins, rather than replaces.
function reviewToast(
  result: { recorded?: boolean; reconciled?: boolean },
  status: ResolutionStatus,
): ReviewToast {
  if (result.recorded !== true || result.reconciled === false) {
    return {
      title: 'Resolution saved; visibility needs attention',
      description: result.recorded
        ? 'The review was recorded, but auto-hidden content could not be restored. Use Restore content before closing this report.'
        : 'The resolution label was published, but visibility and review state could not be reconciled.',
      variant: 'destructive',
      duration: Infinity,
    };
  }
  return {
    title: status === 'reviewed' ? "Marked as reviewed" : "Marked as false positive",
    description: "A resolution label has been created",
  };
}

// The decisions on an account report are listed by its Decision History, so its messages card
// reads none of its own.
const NO_DECISIONS_TO_SHOW = { decisions: [], hasDecisions: false, isPending: false, error: null };

export function ReportDetail({ report, allReportsForTarget, allReportsForTargetTruncated = false, targetReportsMayBePartial = false, targetLeftList = false, onDismiss, switchState, handledBefore, queueHandled = false, authorBanned = null, keptByAgeReview = false, groupTarget, seriesItems, onOpenReport }: ReportDetailProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const api = useAdminApi();
  const { getModeratorToken } = useCurrentUser();

  // The address of the list this report is about, when the queue groups it by
  // one: the pane is then a list's report item, and an action taken in it is
  // also recorded on the address, which is what moves the item out of the queue.
  const seriesAddress = groupTarget?.type === 'address' ? groupTarget.value : undefined;
  const seriesList = seriesAddress ? parseListAddress(seriesAddress) : null;

  // A toast for a failed write. Without a handle, a toast of its own. With one:
  // in place on that toast while it is open, so what it carries stays (the
  // delete's Undo); once it has closed its copy may be out of date (an Undo may
  // have run), so `alone` says only what failed, on a toast of its own that
  // waits for whatever is on screen rather than replacing it.
  const showOn = (handle: ReturnType<typeof toast> | undefined, shown: ReviewToast, alone: ReviewToast) => {
    if (!handle) {
      toast(shown);
    } else if (getToasts().some((t) => t.id === handle.id && t.open)) {
      handle.update({ ...shown, id: handle.id });
    } else {
      whenNoToastOpen(() => toast(alone));
    }
  };

  // Audit logging is a non-critical side effect. It is awaited inside its own
  // caught chain, never inside the action, so a failing /api/decisions write
  // can't make an action whose authoritative step already SUCCEEDED
  // (markAsReviewed label publish, restoreEvent) report failure. Once the writes
  // have settled, re-invalidate the decision log and the queue; on failure, a
  // non-blocking toast. Mirrors UserActions.logAudit.
  // `act` is the api bound to the moderator's login when the action started, so
  // a logout or switch mid-request can't retarget it. Never fails the action.
  // Inside a list item, the same action is then recorded on the list's address
  // (`address`, which the caller passes: only an action the list's item should
  // count), after the version write settles whether or not it succeeded, since
  // the address write is what marks the item handled. The queue is refreshed
  // only once it has landed.
  // Inside a list item nothing here shows a toast: it returns the writes, which
  // never reject, resolving to what failed (AuditNotes). The caller says it on
  // one toast (withNotes) and reports the action done only after they settle.
  // Outside one it returns undefined and a failure has its toast here, as before.
  // The writes themselves, which show nothing: resolve to what failed, never reject.
  const writeAudit = (
    act: ModeratorApi,
    params: Parameters<ModeratorApi['logDecision']>[0],
    address: string | undefined,
  ): Promise<AuditNotes> => {
    const notes: AuditNotes = { auditFailed: false, listNotMarked: false };
    // Started from a resolved promise so that even a synchronous throw lands in
    // the handler below rather than failing the action.
    return Promise.resolve().then(() => act.logDecision(params))
      .then(() => true, (e) => {
        console.warn('[ReportDetail] audit log failed', e);
        notes.auditFailed = true;
        return false;
      })
      .then(async (versionLogged) => {
        let addressRecorded = false;
        if (address) {
          await recordOnSeries(
            act,
            address,
            { action: params.action, reason: params.reason, reportId: params.reportId },
            {
              onRecorded: () => { addressRecorded = true; },
              onFailed: (e) => {
                console.warn('[ReportDetail] list audit log failed', e);
                notes.listNotMarked = true;
              },
            },
          );
        }
        if (versionLogged || addressRecorded) {
          queryClient.invalidateQueries({ queryKey: ['decisions'] });
          // The queue reads its resolved set from the resolution-state
          // projection, not the decision log, and the worker filters both
          // report feeds by the same decisions, so all of them need refreshing
          // or the target stays listed until the next poll.
          invalidateResolutionState(queryClient);
        }
      })
      .catch((e) => console.warn('[ReportDetail] audit refresh failed', e))
      .then(() => notes);
  };
  const logAudit = (
    act: ModeratorApi,
    params: Parameters<ModeratorApi['logDecision']>[0],
    address: string | undefined,
    // What the action itself told the moderator, where it has a toast the audit
    // warning must not replace: a failure is then added to it.
    done?: ReviewToast,
    // That toast's handle, where it is already on screen and carries something
    // a new toast would lose (the delete's Undo): while it is open, a failure
    // changes it in place.
    shownHandle?: ReturnType<typeof toast>,
  ): Promise<AuditNotes> | undefined => {
    const writes = writeAudit(act, params, address);
    if (address) return writes;
    void writes.then((notes) => {
      if (notes.auditFailed) showOn(shownHandle, done ? withAuditNote(done) : { title: AUDIT_NOT_RECORDED }, { title: AUDIT_NOT_RECORDED });
    });
    return undefined;
  };
  // An action's toast with what its writes failed to record: one toast, saying
  // both where both failed. A list item that was not marked handled leads.
  const withNotes = <T extends ReviewToast>(shown: T, notes: AuditNotes): T => {
    const audited = notes.auditFailed ? withAuditNote(shown) : shown;
    return notes.listNotMarked ? listNotMarkedToast(audited) : audited;
  };

  // For an action with no browser audit write of its own (the worker records it,
  // or the pane writes only through its own mutation): after the action
  // succeeded, record it on the list's address too, and say whether that failed.
  // Awaited by the caller, so the queue is refreshed only once the address write
  // has settled. `seriesAddress` is read when the action is clicked: pass it in.
  const recordOnList = async (
    act: ModeratorApi,
    address: string | undefined,
    decision: { action: string; reason?: string },
  ): Promise<boolean> => {
    if (!address) return false;
    let notMarked = false;
    await recordOnSeries(act, address, { ...decision, reportId: report?.id }, {
      onRecorded: () => {},
      onFailed: (e) => {
        console.warn('[ReportDetail] list audit log failed', e);
        notMarked = true;
      },
    });
    return notMarked;
  };
  // One toast shows at a time, so a list item that was not marked handled
  // carries what the action showed rather than replacing it.
  const withListNote = <T extends { title: string; description?: string }>(shown: T, notMarked: boolean): T =>
    notMarked ? listNotMarkedToast(shown) : shown;

  const { config } = useAppContext();
  const navigate = useNavigate();
  const [showThreadModal, setShowThreadModal] = useState(false);

  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [dismissReason, setDismissReason] = useState("");

  const context = useReportContext(report, seriesList?.pubkey);
  const reportedPubkey = context.reportedUser.pubkey;
  // Until the post's author is read, the pane's account is only the one the
  // reporter named, which isn't verified. So what restricts that account waits
  // for the moderator to confirm it. For this report and account only: cleared,
  // not just ignored, when either changes, so coming back asks again.
  const accountNamedOnly = context.accountCheck !== 'confirmed' && !!reportedPubkey;
  const namedAccountKey = `${report?.id}:${reportedPubkey}`;
  const [confirmedNamedAccount, setConfirmedNamedAccount] = useState<string | null>(null);
  if (confirmedNamedAccount !== null && confirmedNamedAccount !== namedAccountKey) setConfirmedNamedAccount(null);
  const namedAccountConfirmed = confirmedNamedAccount === namedAccountKey;
  const accountActionsRef = useRef<HTMLDivElement>(null);
  const withholdAccountActions = accountNamedOnly && !namedAccountConfirmed;
  // Linked-ticket panel inputs, scoped to the report's own target (see
  // linkedTicketTarget): an event-scoped report looks up only its event, a
  // pubkey-scoped report looks up the author.
  const { eventId: linkedTicketEventId, pubkey: linkedTicketPubkey } =
    linkedTicketTarget(context.target, seriesAddress && context.target?.type === 'pubkey'
      ? context.target.value : reportedPubkey);

  // Banned event fallback: if thread found no event and target is an event ID, try management API
  const targetEventId = context.target?.type === 'event' ? context.target.value : undefined;
  const shouldCheckBanned = !context.threadLoading && !context.thread?.event && !!targetEventId;
  const { data: bannedEventRead, isLoading: bannedEventQueryLoading, dataUpdatedAt: bannedEventReadAt } = useBannedEvent(
    targetEventId,
    shouldCheckBanned,
  );
  // A Suspend taints the author's cached banned-event reads
  // (lib/bannedEventKey): the worker refuses that read for a suspended author,
  // so a post read before it must not render outside the audited viewer. The
  // pane the Suspend was taken from is the exception and keeps the banned post
  // it shows, so Block Media and Age Restrict still have their files, until the
  // moderator switches post, leaves, restores it or unsuspends the author.
  // (Another report on the same post keeps it too.) Everywhere else a tainted
  // read counts as not read yet, and the fresh read answers.
  // Which uninterrupted selection of this post the pane is on. The pane stays
  // mounted across selections on the desktop layout, so a Suspend that was
  // started on one selection must not keep its post once another post was
  // selected, even if the moderator came back to it. Reports on the same post
  // are one selection.
  const selection = useRef({ eventId: targetEventId, epoch: 0 });
  if (selection.current.eventId !== targetEventId) {
    selection.current = { eventId: targetEventId, epoch: selection.current.epoch + 1 };
  }
  // The report on screen, read when an action finishes. Set when a render
  // commits (a layout effect): a mutation's callbacks are only refreshed in a
  // passive effect, after that commit, so their `report` can still be the old
  // one; and a render that never commits (a suspended switch) never showed its
  // report.
  const shownReportId = useRef(report?.id);
  useLayoutEffect(() => { shownReportId.current = report?.id; });
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [retainedBanned, setRetainedBanned] = useState<{ eventId: string; event: NostrEvent } | null>(null);
  useEffect(() => {
    setRetainedBanned(kept => (kept && kept.eventId !== targetEventId ? null : kept));
  }, [targetEventId]);
  // A restore of the kept post, from this pane or one already closed, drops it:
  // the post is not banned any more. Only for this pane's cache and environment.
  useEffect(() => subscribeToBannedEventRestores((client, apiUrl, eventId) => {
    if (client !== queryClient || apiUrl !== config.apiUrl) return;
    setRetainedBanned(kept => (kept?.eventId === eventId ? null : kept));
  }), [queryClient, config.apiUrl]);
  // Read for its subscription: an answer equal to the cached one leaves `data`
  // as it was, and only a new answer clears the taint the render below checks.
  void bannedEventReadAt;
  // A taint made elsewhere (another host's Suspend) hides the post at once.
  useBannedEventTaintVersion();
  const retainedBannedEvent = retainedBanned && retainedBanned.eventId === targetEventId
    ? retainedBanned.event : undefined;
  const bannedEvent = retainedBannedEvent
    ?? (bannedEventRead != null && isBannedEventReadTainted(queryClient, config.apiUrl, targetEventId)
      ? undefined : bannedEventRead);

  // Use banned event as fallback for display
  const displayEvent = context.thread?.event || bannedEvent;

  // Inside a list's item, the list is the group address, never the report's own
  // tags: a report can name the list in `a` and any other event in `e` (or
  // `p`). Only an action on a version of that list, or on its author's account,
  // is recorded on the address; one on any other event or account must not
  // mark the list's item handled.
  const displayIsVersion = !!seriesList && !!displayEvent && isVersionOf(displayEvent, seriesList);
  // Known not to be a version: the event was read and does not match. An event
  // that could not be read is not known either way, and gets no address either.
  const displayNotAVersion = !!seriesList && !!displayEvent && !displayIsVersion;
  // Ruling F29: inside a list item the report's own event is shown only once
  // it is read and checked as a version of the list. Until then, or when it
  // is not one, its media, content, thread and repost original stay hidden:
  // the item sits with the list (in the default view, not behind the
  // sensitive switch), and a report can name any event in its e tag. Only the
  // warning and the event's id are shown, for a deliberate look-up.
  const withholdReportedEvent = !!seriesAddress && context.target?.type === 'event' && !displayIsVersion;
  const shownEvent = withholdReportedEvent ? null : displayEvent;
  // The author's card is the other place that event could show, as one of
  // the account's recent posts (ruling F31): it is left out there too, and
  // the card's media start hidden.
  // Both ids are lowercase hex: a relay's, and the report's canonical target.
  const withheldEventId = withholdReportedEvent ? context.target?.value ?? null : null;
  const cardStats = useMemo(
    () => (withheldEventId && context.userStats
      ? { ...context.userStats, recentPosts: context.userStats.recentPosts.filter((p) => p.id !== withheldEventId) }
      : context.userStats),
    [withheldEventId, context.userStats],
  );
  // The full thread is that event's too. The pane stays mounted from one
  // report to the next, so one left open closes when the event is withheld,
  // rather than staying open, or opening again on the way back.
  useEffect(() => {
    if (withholdReportedEvent) setShowThreadModal(false);
  }, [withholdReportedEvent]);
  const eventSeriesAddress = displayIsVersion ? seriesAddress : undefined;
  const accountSeriesAddress = seriesList && context.reportedUser.pubkey?.toLowerCase() === seriesList.pubkey
    ? seriesAddress
    : undefined;
  // The version of the list the panel shows: the newest at the address once
  // read, the reported version until then. A post's delete counts as the
  // list's entry by this, so by what the moderator sees listed. What a panel
  // last showed for another list does not count: the pane is not remounted
  // between reports, and a people list shows no panel to replace it.
  const [panelVersion, setPanelVersion] = useState<NostrEvent | null>(null);
  const shownListVersion = seriesList && panelVersion && isVersionOf(panelVersion, seriesList) ? panelVersion : null;
  const isDisplayedEventBanned = !context.thread?.event && !!bannedEvent;
  // True from the moment thread finishes with no event, until banned check completes.
  const isBannedEventLoading = shouldCheckBanned && (bannedEventQueryLoading || bannedEvent === undefined);

  const historyIncomplete = context.userStats?.reportsIncomplete === true
    || context.userStats?.labelsIncomplete === true;
  const summary = useUserSummary(
    context.reportedUser.pubkey || undefined,
    context.userStats?.recentPosts,
    context.userStats?.existingLabels,
    context.userStats?.previousReports,
    {
      reportsIncomplete: context.userStats?.reportsIncomplete,
      labelsIncomplete: context.userStats?.labelsIncomplete,
    },
  );

  // Unified moderation status: ban lists + WebSocket verification.
  // Auto-runs WebSocket check when event is not found via normal queries or banned event lookup.
  const eventNotFound = !context.threadLoading && !isBannedEventLoading && !displayEvent && !!targetEventId;
  const moderationStatus = useModerationStatus(
    context.reportedUser.pubkey,
    context.target?.type === 'event' ? context.target.value : null,
    eventNotFound,
  );

  // Read the post again. Prefix match: every depth and relay hint of its
  // thread read. Cancel first: with no data yet (the report's first read still
  // out when an account action finishes, or when the restore window closes),
  // invalidating would join that read, which started before, and its answer
  // would land as fresh. Match this pane's API URL: a pending action can
  // finish after RelayManager has cleared the cache and mounted another pane.
  const rereadPost = (eventId: string | undefined) => {
    if (!eventId) return;
    const filters: QueryFilters = {
      queryKey: ['thread', eventId],
      predicate: query => query.queryKey[3] === config.apiUrl,
    };
    void queryClient.cancelQueries(filters).then(() => queryClient.invalidateQueries(filters));
  };

  // Re-check on the post: the live check, and a fresh read of the post itself.
  // The thread read holds a missing post for its staleTime, so without this a
  // post the live check finds again (an unsuspended account's, once the
  // relay's read filter catches up) reads "Event is still on the relay." with
  // nothing under it.
  const recheckPost = () => {
    moderationStatus.recheck();
    rereadPost(targetEventId);
  };

  // After a restore, refresh both reads for the restored post and environment
  // (#445). Cancel any in-flight read first so a pre-restore answer can't
  // become the fresh result.
  const rereadRestoredPost = (eventId: string | undefined) => {
    if (!eventId) return;
    const filters: QueryFilters = { queryKey: bannedEventQueryKey(config.apiUrl, eventId), exact: true };
    void queryClient.cancelQueries(filters).then(() => queryClient.invalidateQueries(filters));
    rereadPost(eventId);
    // The post is not banned any more: a snapshot kept from a Suspend would
    // keep saying it is. Told to every mounted pane, not only this one: an
    // Undo can complete after the pane that created its toast has closed.
    notifyBannedEventRestored(queryClient, config.apiUrl, eventId);
  };

  // A read started before a ban can still answer "not banned". Replace it
  // even if a restore refresh still has a cached post. Also refresh active
  // reads with no post. Leave a settled displayed post and its media in place
  // until the next normal read, since the worker can refuse a refresh.
  const refreshBannedEventReads = (filters: Pick<QueryFilters, 'queryKey' | 'exact'>) => {
    const pending = new Set(queryClient.getQueryCache().findAll({
      ...filters,
      predicate: query => query.state.fetchStatus !== 'idle',
    }));
    // Marked stale now, so a reopen straight away finds the read stale.
    void queryClient.invalidateQueries({ ...filters, refetchType: 'none' });
    void queryClient.cancelQueries(filters).then(() => {
      void queryClient.invalidateQueries({ ...filters, refetchType: 'none' });
      return queryClient.refetchQueries({
        ...filters,
        type: 'active',
        predicate: query => query.state.data == null || pending.has(query),
      });
    });
  };

  const markBannedEventStale = (eventId: string) => {
    refreshBannedEventReads({ queryKey: bannedEventQueryKey(config.apiUrl, eventId), exact: true });
  };
  // Bulk jobs (BulkDeleteByKind, UserActions' Delete All Content) ban events
  // without returning their IDs to the pane.
  const markAllBannedEventsStale = () => {
    refreshBannedEventReads({ queryKey: bannedEventQueryPrefix(config.apiUrl) });
  };

  // Get decision history for this target
  const decisionLog = useDecisionLog(context.target?.value);
  // A list's item is handled by an action in the version's log or on the list's
  // address (the queue groups by it), so the banner and Reopen read both. The
  // version log stays as it is: it also drives the deleted, auto-hidden and
  // pending-review flags, and shows decisions logged before the address existed.
  const addressLog = useDecisionLog(seriesAddress, 'address');
  const addressDecisions = addressLog.decisions.filter(row => row.target_type === 'address');
  const seriesHandling = seriesAddress
    ? latestHandlingAcross(
      context.target?.type === 'event' ? decisionLog.decisions.filter(row => row.target_type === 'event') : [],
      addressDecisions,
    )
    : undefined;
  const hasHandlingDecisions = seriesAddress ? seriesHandling !== undefined : decisionLog.hasHandlingDecisions;
  // Until the address log has answered, a list's item handled only on its address
  // would read as unhandled, so the pane says it is still checking instead.
  const seriesHandlingLoading = !!seriesAddress && addressLog.isPending;

  // The resolution banner uses the same account as the live moderation check.
  const historyAccount = context.target?.type === 'event' ? canonicalHex64(reportedPubkey) : null;
  const pubkeyDecisionLog = useDecisionLog(historyAccount);
  // The messages go to the account either way: an account report's own decisions already show
  // as the target's Decision History, so only its messages are added for it.
  const accountReportTarget = context.target?.type === 'pubkey' ? canonicalHex64(context.target.value) : null;
  const { notices: accountNotices, error: accountNoticesError } = useAccountNotices(historyAccount ?? accountReportTarget);

  // Relay is source of truth for current ban/delete status
  // D1 decisions are audit log only, not status indicators
  const isUserBanned = moderationStatus.isUserBanned;
  const isEventDeleted = moderationStatus.isEventGone;
  // This tab unsuspended the reported account moments ago. The relay can keep
  // hiding its posts for that long after the suspended list drops it
  // (lib/userStatsCache, markRestored).
  const justRestored = useJustRestored(reportedPubkey);
  // When that window closes the relay's read filter has caught up, so read the
  // post again, once, as a Re-check on it would (recheckPost): re-run the live
  // check and read the post again, so a post the relay returns again shows and
  // one still withheld reads as none found. Keyed on the account and
  // environment, so opening another report or switching environment (which
  // runs its own check) is not taken for the window closing. A ban or suspend
  // ends the window early, so this also runs then when the post is owed a
  // re-check (postToRecheck, below), one check beside the action's own
  // recheckAfterAction; whichever starts later supersedes the other, so that
  // is harmless.
  const restoreEnvironment = useRestoreEnvironment();
  const restoreWindowKey = `${restoreEnvironment ?? ''}|${(reportedPubkey ?? '').toLowerCase()}`;
  const lastRestoreWindow = useRef({ key: restoreWindowKey, open: justRestored });
  // The latest recheckPost, read when the window closes: its identity changes
  // on every render, and as an effect dependency it would re-run the effect
  // each time.
  const recheckPostRef = useRef(recheckPost);
  recheckPostRef.current = recheckPost;
  // Whether the window's end owes the post a re-check. Not on an account
  // report, which has no post, nor on a post on screen that the live check
  // has not called gone. One on screen that it did call gone (the thread read
  // found it again since) still needs the check, or the gone badge stays
  // beside it.
  const postToRecheck = !!targetEventId && (!displayEvent || isEventDeleted === true);
  useEffect(() => {
    const last = lastRestoreWindow.current;
    lastRestoreWindow.current = { key: restoreWindowKey, open: justRestored };
    if (last.key !== restoreWindowKey || !last.open || justRestored) return;
    if (postToRecheck) recheckPostRef.current();
  }, [restoreWindowKey, justRestored, postToRecheck]);
  // Why a gone post is gone, from what has actually answered (lib/goneCause).
  // The badge (label, icon, tooltip) and the thread panel all read this one answer.
  const goneCause = deriveGoneCause({
    eventGone: isEventDeleted,
    recordedDelete: !!decisionLog.isDeleted,
    autoHidden: decisionLog.isAutoHidden,
    decisionsUnread: decisionLog.isPending ? 'checking' : decisionLog.error ? 'failed' : null,
    userBanned: isUserBanned,
    userBannedStale: moderationStatus.isUserBannedStale,
    eventBanned: moderationStatus.isEventBanned,
    eventBannedStale: moderationStatus.isEventBannedStale,
    suspended: moderationStatus.isUserSuspended,
    suspendedStale: moderationStatus.isUserSuspendedStale,
    // Per status, so each unknown says "still checking" or "couldn't check"
    // for its own read (the ban part agrees with the thread panel's ban line).
    checking: {
      suspension: moderationStatus.isUserSuspensionChecking,
      accountBan: moderationStatus.isUserBanChecking,
      eventBan: moderationStatus.isEventBanChecking,
    },
    justRestored,
  });
  // Whether the reported post is banned, for the post actions: `null` when
  // nothing has said (EventActions then keeps Ban and Delete and leaves out
  // Restore). Only the banned-events list answers it: its "no" never comes
  // from a failed refresh, and its "yes" counts only from a refresh that
  // succeeded. The live check is no evidence: its "found it" is kept from when
  // it ran and can predate a ban made since. Unknown and not banned offer the
  // same actions, so all leaning on it would buy is dropping the note. Nor is
  // the getbannedevent read: funnelcake also answers it for a post under a
  // moderation hold, which is not a ban and which Restore does not lift.
  const isEventBannedForActions: boolean | null = moderationStatus.isEventBanned === false ? false
    : moderationStatus.isEventBanned === true && !moderationStatus.isEventBannedStale ? true
    : null;
  // A read still out can settle it: the banned-events list, or the live check,
  // which asks the lists to re-read once it answers.
  const isEventBanForActionsPending = isEventBannedForActions === null
    && (moderationStatus.isEventBanChecking || moderationStatus.isChecking);
  // The author's handling covers a post only while the author is banned, as in
  // the queue (spec decision 3, reportResolution.ts). Counted otherwise, a new
  // post report by an author once marked OK would read as resolved here, with
  // a Reopen, while the queue lists it as new.
  const resolvedByAccountBan = seriesAddress ? authorBanned === true : isUserBanned;
  const isResolved = hasHandlingDecisions || resolvedByAccountBan || (!seriesAddress && isEventDeleted);
  // The banner names what handled the report. In a list item the selected
  // report's account history is relevant only if it belongs to the list owner.
  const lastHandlingDecision = (seriesAddress ? seriesHandling : decisionLog.latestHandlingDecision)
    || (resolvedByAccountBan && (!seriesAddress || accountSeriesAddress)
      ? pubkeyDecisionLog.latestHandlingDecision : undefined);

  // A relay ban that keeps this report handled whatever a Reopen does: on a
  // post or list, its author's ban as the queue applies it (#432); on an
  // account report, the account's own. A deleted version cannot keep the
  // list handled after an address reopen.
  const goesByAuthorBan = !!seriesAddress || context.target?.type === 'event';
  const banKeepsHandled = goesByAuthorBan ? authorBanned === true : isUserBanned;
  const canReopen = (hasHandlingDecisions || queueHandled)
    && !banKeepsHandled && !keptByAgeReview && (!!seriesAddress || !isEventDeleted);
  const reopenPromise = goesByAuthorBan && authorBanned === null ? REOPEN_PROMISE_AUTHOR_UNKNOWN : REOPEN_PROMISE;

  // The decision log card's "Already Handled" title and colour.
  const showAlreadyHandled = hasHandlingDecisions && !handledBefore;

  // Auto-hide specific status
  const isPendingReview = !withholdReportedEvent && decisionLog.isPendingReview;

  const reviewMutation = useMutation({
    mutationFn: async ({ status, comment }: { status: ResolutionStatus; comment?: string }): Promise<
      (Awaited<ReturnType<ModeratorApi['markAsReviewed']>> & { notes?: AuditNotes }) | { addressOnly: true }
    > => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      // Inside a list item a label goes only on what is the list's own: its
      // version (read and checked, displayIsVersion) or its author. A report
      // can name the list in `a` and any event or account in e or p, and a
      // label there would resolve that event's or account's own reports
      // elsewhere (ruling F29). Anything else, including an e or p that is
      // not an id, makes the Dismiss address-only. Outside a list item the
      // value is labelled as written, as it always was: the queue groups such
      // a report under that value, so the label and decision clear it.
      const target = context.target;
      const labelTarget = target && (!seriesAddress || (target.type === 'event'
        ? displayIsVersion
        : typeof target.value === 'string' && target.value.toLowerCase() === seriesList?.pubkey))
        ? target
        : null;
      if (!labelTarget) {
        // A report naming a list only by its address (no usable e or p). The
        // address decision is the whole action: a resolution label names an
        // event or an account, so there is none to publish. Critical, so a
        // failure fails the Dismiss and the report stays.
        if (!seriesAddress) throw new Error('No target');
        await act.logDecision({
          targetType: 'address',
          targetId: seriesAddress,
          action: status,
          reason: comment,
          reportId: report?.id,
        });
        return { addressOnly: true };
      }
      const result = await act.markAsReviewed(
        labelTarget.type,
        labelTarget.value,
        status,
        comment,
      );
      // Audit log is non-critical; markAsReviewed (the resolution label) is the
      // authoritative action, so don't let a failed decision write report failure.
      // Inside a list item Dismiss waits for the writes (the address write marks
      // the item handled), and its one toast says what they failed to record.
      const audited = logAudit(act, {
        targetType: labelTarget.type,
        targetId: labelTarget.value,
        action: status,
        reason: comment,
        reportId: report?.id,
      }, seriesAddress, reviewToast(result, status));
      return { ...result, notes: audited && await audited };
    },
    // The report the Dismiss was for: the pane stays mounted when the moderator
    // opens another, and onSuccess runs with the latest render's props.
    onMutate: () => ({ reportId: report?.id }),
    onSuccess: (result, variables, started) => {
      queryClient.invalidateQueries({ queryKey: ['labels'] });
      // The queue filters on the worker-side projections of labels and
      // decisions, not on the raw reads, so those are the keys to refresh,
      // along with both report feeds, which the worker filters the same way.
      queryClient.invalidateQueries({ queryKey: ['resolution-label-targets'] });
      invalidateResolutionState(queryClient);
      queryClient.invalidateQueries({ queryKey: ['decisions'] });
      decisionLog.refetch();
      const done: ReviewToast = 'addressOnly' in result
        ? { title: reviewToast({ recorded: true }, variables.status).title, description: "Recorded on the list's report item" }
        : reviewToast(result, variables.status);
      const shown = 'notes' in result && result.notes ? withNotes(done, result.notes) : done;
      toast(shown);
      if (shown.variant === 'destructive') return;
      // Close only the report this Dismiss was for, if it is still the one shown.
      if (!mountedRef.current || started?.reportId !== shownReportId.current) return;
      onDismiss?.();
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to mark as reviewed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  // What a reopen acts on, captured at click time rather than read from
  // `context` when the mutation runs, so a selection change while the call is in
  // flight cannot send it at another report.
  // Likewise the promise its toast makes, which depends on what was known
  // about the author's ban at the click.
  type ReopenRequest = { target: ReportTarget | null; promise: string };

  const reopenMutation = useMutation({
    mutationFn: async ({ target }: ReopenRequest) => {
      if (!target) throw new Error('No target');
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      // Reopen the target, and only the target. The worker records a dated
      // `reopened` row and keeps the history (#324); the call keeps its old
      // name and route.
      //
      // A post's reopen does not reopen its author's account (#421): that row
      // would bring every handled report on the account back to the queue. The
      // post's own row is enough to bring its report back, because the
      // author's handling only counts for a post report while the author is
      // relay-banned (reportResolution.ts), and Reopen is not offered once the
      // queue applies that ban (authorBanned). It is offered while the queue
      // has no ban list (authorBanned null), and reopening a banned author's
      // post then leaves its report handled by the ban; the toast's promise
      // says so (#432). That is accepted: hiding Reopen until the status is
      // known would hide it through every relay outage.
      return act.deleteDecisions(target.value, target.type);
    },
    onSuccess: (_result, request) => {
      queryClient.invalidateQueries({ queryKey: ['decisions'] });
      invalidateResolutionState(queryClient);
      // The helper above refreshes the report feeds: a reopen moves the target
      // out of resolved history and back into the needs-attention feed. Reopen
      // changes no resolution labels (#324): the reopen row makes older
      // labels stop counting.
      decisionLog.refetch();
      // Report what the reopen did, not where the report ends up: whether it
      // returns to the queue depends on the screen's resolution sources,
      // which a toast cannot see. Under the dated rule a relay ban the
      // decision log dates no longer hides the reopened target's reports
      // (reportResolution.ts), so the copy does not say it does.
      toast({
        title: "Report reopened",
        description: request.promise,
        // Longer than the 5s Radix default can be read in.
        duration: 10000,
      });
    },
    onError: (error: Error) => {
      // A failed call does not prove nothing was written. The worker records
      // the reopen in one transaction, but the row can land and the response
      // still be lost (a dropped connection, a timeout, a response that does
      // not parse), and then the target reads as reopened while this panel
      // reports failure. Refresh the cached decisions and the queue's view
      // rather than leaving the panel calling the target handled.
      queryClient.invalidateQueries({ queryKey: ['decisions'] });
      invalidateResolutionState(queryClient);
      decisionLog.refetch();
      toast({
        title: "Failed to reopen",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  // The original a repost names, only once it checks out as that event (#337):
  // useThread's, which is checked, or else the repost's own copy when its id
  // and signature check (a banned repost shown from the ban list, or one whose
  // fetch missed). The media buttons and the original's preview both use it,
  // so the moderator sees what the buttons act on. A copy that does not check
  // out is the reposter's writing, and gets neither.
  const isRepostEvent = !!displayEvent && isRepostKind(displayEvent.kind);
  // Content that looks like JSON is taken as the repost's copy of the original,
  // well formed or not: only a copy that checks out is read, so a malformed or
  // cut-off one cannot pass its files on as text. Decided once, here, so the
  // card, the preview and the buttons below cannot disagree about it.
  const repostHasCopy = isRepostEvent && !!displayEvent && looksLikeEventCopy(displayEvent.content);
  const checkedOriginal = useMemo(
    () => context.thread?.repostedEvent ?? (displayEvent && isRepostEvent ? verifiedRepostedEvent(displayEvent) : null),
    [context.thread?.repostedEvent, displayEvent, isRepostEvent],
  );
  const repostCopyUnchecked = repostHasCopy && !checkedOriginal;
  // The same for an original that is itself a repost: its JSON content is its own
  // copy of another event, never checked, and read as text it would give up that
  // event's id and author key as files and its URLs to a preview. Plain text in
  // an out-of-spec one is read as any post's is.
  const originalHasCopy = !!checkedOriginal && isRepostKind(checkedOriginal.kind)
    && looksLikeEventCopy(checkedOriginal.content);
  // The checked original as its preview in the repost card shows it.
  const originalPreviewEvent = useMemo(
    () => (checkedOriginal && originalHasCopy ? { ...checkedOriginal, content: '' } : checkedOriginal),
    [checkedOriginal, originalHasCopy],
  );
  // The reported repost as its own media preview shows it: without a copy of
  // the original in its content, so the preview never shows files the buttons
  // were refused. A checked original has its own preview, in the repost card.
  const displayPreviewEvent = useMemo(
    () => (displayEvent && repostHasCopy ? { ...displayEvent, content: '' } : displayEvent),
    [displayEvent, repostHasCopy],
  );

  // Extract media hashes from the reported event AND reposted event if it's a repost.
  // A video's own thumbnails are kept apart so EventActions acts on them after the
  // video, and a thumbnail failure never fails the video's action.
  const { mediaHashes, thumbnailHashes } = useMemo(() => {
    const media = new Set<string>();
    const thumbnails = new Set<string>();
    const add = (content: string, tags: string[][]) => {
      const files = extractMediaFiles(content, tags);
      files.media.forEach(h => media.add(h));
      files.thumbnails.forEach(h => thumbnails.add(h));
    };
    // A repost's content is the original event as JSON, the reposter's copy of
    // it. Its tags still count, and the original's files come from
    // checkedOriginal only: content that looks like JSON is never read for files,
    // well formed or not. Some out-of-spec reposts carry a media URL as plain
    // text instead, which the preview shows, so that is read too, as any post's
    // text is.
    if (shownEvent && isRepostEvent) {
      add('', shownEvent.tags);
      if (checkedOriginal) add(originalHasCopy ? '' : checkedOriginal.content, checkedOriginal.tags);
      if (!repostHasCopy) add(shownEvent.content, []);
    } else if (shownEvent) {
      add(shownEvent.content, shownEvent.tags);
    }
    // As within one extraction, a file any source names as a thumbnail stays one:
    // a repost's text linking the original's thumbnail does not make it a video,
    // which Unblock Media and Remove Restriction would lift.
    return {
      mediaHashes: Array.from(media).filter(h => !thumbnails.has(h)),
      thumbnailHashes: Array.from(thumbnails),
    };
  }, [shownEvent, isRepostEvent, repostHasCopy, checkedOriginal, originalHasCopy]);

  // Check media status from moderation service. Thumbnails are included, so a
  // gated thumbnail gets its own undo button and Age Restrict skips a blocked one.
  const allMediaHashes = useMemo(() => [...mediaHashes, ...thumbnailHashes], [mediaHashes, thumbnailHashes]);
  const mediaStatus = useMediaStatus(allMediaHashes);
  // Which buttons show follows the video, so a thumbnail blocked on its own can't
  // swap the video's Block and Age Restrict for the undo buttons.
  const videoStatuses = mediaStatus.results.filter(r => mediaHashes.includes(r.hash));
  const videoIsBlocked = videoStatuses.some(r => r.isBlocked);
  const videoIsRestricted = videoStatuses.some(r => r.isRestricted);

  // undefined while loading, then true/false once reports are available. A
  // sensitive report in hand is true even when the reports may not be all of
  // them: what is missing can only add to it. Otherwise partial reports are
  // undefined. undefined and true both start media hidden until clicked. The
  // thread, full-thread and repost avatars have no Show: for them undefined and
  // true both hide, and only false shows them.
  const hasHighPriorityReports = useMemo(() => {
    if (!allReportsForTarget) return undefined;
    const sensitive = allReportsForTarget.some(r => {
      const cat = getReportCategory(r);
      return HIGH_PRIORITY_CATEGORIES.includes(cat);
    }) || hasCsamSignal(allReportsForTarget);
    if (sensitive) return true;
    // On purpose, a target that turns partial with nothing sensitive in hand
    // keeps the post media and the account card that were showing: those take
    // undefined as "no change", and nothing known about the target is
    // sensitive. The thread, full-thread and repost avatars, which have no
    // Show, read undefined as hidden and do hide.
    return targetReportsMayBePartial ? undefined : false;
  }, [allReportsForTarget, targetReportsMayBePartial]);
  // The pane's media viewers take "not known yet" as null rather than false:
  // both start hidden, but only under null does a later false (the reports turn
  // out sensitive) forget a Show the moderator made meanwhile. A target that
  // left the list (see targetLeftList) is treated as sensitive, as main does:
  // what showed by default hides, a Show on a target not known to be sensitive
  // is forgotten, and a Show on a sensitive one is kept.
  const mediaShownByDefault = targetLeftList ? false
    : hasHighPriorityReports === undefined ? null : !hasHighPriorityReports;

  // Confirm auto-hidden content (approve the auto-hide decision)
  const confirmAutoHideMutation = useMutation({
    mutationFn: async ({ targetId, targetType }: { targetId: string; targetType: 'event' | 'pubkey' }) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      // And the list, for the same reason: only when the hidden target is a
      // version of it or its author's account.
      const address = targetType === 'event' ? eventSeriesAddress : accountSeriesAddress;
      if (targetType === 'event') {
        await act.confirmAutoHide({
          eventId: targetId,
          reason: 'Auto-hide confirmed by moderator',
          reportId: report?.id,
          reporterPubkey: report?.pubkey,
        });
      } else {
        await act.logDecision({
          targetType,
          targetId,
          action: 'auto_hide_confirmed',
          reason: 'Auto-hide confirmed by moderator',
          reportId: report?.id,
        });
      }
      // The worker (or the write above) recorded the confirm; inside a list's
      // item it is now recorded on the address, before the queue is refreshed.
      // As `reviewed`, a person's handling: the queue leaves auto-hide rows such
      // as auto_hide_confirmed out of handling, so the item would never move
      // while the pane called it handled.
      const listNotMarked = await recordOnList(act, address, {
        action: 'reviewed',
        reason: 'Auto-hide confirmed by moderator',
      });
      return { targetId, listNotMarked };
    },
    onSuccess: async ({ listNotMarked }) => {
      queryClient.invalidateQueries({ queryKey: ['decisions'] });
      // The pending-review view is built from the resolution-state projection's
      // auto-hide states, so a confirm has to refresh it to leave that view.
      invalidateResolutionState(queryClient);

      decisionLog.refetch();
      toast(withListNote({ title: "Auto-hide confirmed", description: "Content will remain hidden" }, listNotMarked));
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to confirm auto-hide",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  // Restore auto-hidden content (reverse the auto-hide)
  const restoreAutoHideMutation = useMutation({
    mutationFn: async ({ eventId }: { eventId: string }) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const address = eventSeriesAddress; // the list, taken at the click too, when this is a version of it
      const result = await act.restoreEvent(eventId, 'Auto-hide reversed by moderator');
      const listNotMarked = await recordOnList(act, address, {
        action: 'restore_event',
        reason: 'Auto-hide reversed by moderator',
      });
      return { result, listNotMarked };
    },
    onSuccess: async ({ result, listNotMarked }, { eventId }) => {
      queryClient.invalidateQueries({ queryKey: ['decisions'] });
      invalidateResolutionState(queryClient);

      moderationStatus.recheckAfterContentAction();
      rereadRestoredPost(eventId);
      decisionLog.refetch();
      toast(withListNote(result.recorded === true && result.reconciled !== false
        ? { title: "Content restored", description: "Auto-hide has been reversed" }
        : {
            title: result.recorded === true
              ? "Restore recorded; final relay state uncertain"
              : "Restore applied but not recorded",
            variant: "destructive" as const,
          }, listNotMarked));
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to restore content",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  // Every action in the pane lands here. Only UserActions' ban, unban, suspend
  // and unsuspend change the account's status, and it says so. The rest (post,
  // media and bulk content actions) preserve the account status. Delete All
  // Content identifies itself so the pane can refresh banned-event reads.
  const handleSuspendApplied = (target: {
    pubkey: string;
    reportTarget?: { eventId?: string; selection?: number };
    apiUrl?: string;
  }) => {
    const apiUrl = target.apiUrl ?? config.apiUrl;
    // Only what the pane shows is kept, and only by the report the Suspend
    // was taken from, in the same environment.
    // A Suspend can land after this pane was closed (a mutation outlives its
    // component and runs its last callbacks): a reopened pane keeps nothing
    // of it and needs its fresh read. And the post must be the suspended
    // account's: a report's p tag can name someone else.
    const keeps = mountedRef.current && apiUrl === config.apiUrl && isDisplayedEventBanned && !!bannedEvent && !!targetEventId
      && target.reportTarget?.eventId === targetEventId
      && target.reportTarget.selection === selection.current.epoch
      && bannedEvent.pubkey?.toLowerCase() === target.pubkey.toLowerCase();
    if (keeps) setRetainedBanned({ eventId: targetEventId, event: bannedEvent });
    suspendBannedEventReads(queryClient, apiUrl, target.pubkey, keeps ? targetEventId : undefined);
  };

  const handleActionComplete = (change?: UserActionChange) => {
    queryClient.invalidateQueries({ queryKey: ['banned-users'] });
    void invalidateDecisionReads(queryClient);
    queryClient.invalidateQueries({ queryKey: ['media-status'] });
    // Reflect any ticket the action auto-closed so the panel flips to "Closed ✓".
    queryClient.invalidateQueries({ queryKey: ['linked-tickets'] });
    if (change?.accountStatusChanged) {
      // The account status on screen predates the action. This check
      // re-reads the account lists (banned and suspended pubkeys) itself.
      moderationStatus.recheckAfterAction();
      // After an Unsuspend or Unban, read the post again: the relay can still
      // withhold it, and the panel should say why rather than show the old read.
      // Not after a Ban or Suspend: the re-read would find no post, and the
      // media actions (Block Media, Age Restrict, Unblock) would lose the files
      // they act on. The earlier read stays, and the header says why it's gone.
      // After a Suspend, the pane the Suspend was taken from keeps the banned
      // post it shows (the media files stay for the actions on them) until the
      // moderator leaves, switches post, restores it or unsuspends the author.
      // The author's cached banned-event reads (kept 5 minutes) are tainted and
      // marked stale, so reopened, none renders before the fresh read, which the
      // worker refuses for a suspended author, and the pane offers the audited
      // viewer instead (#445). Every other host of a Suspend does the same.
      // After an account Ban the read stays usable (the worker refuses
      // getbannedevent only for a suspended author). A post Ban marks the
      // post's read stale (markBannedEventStale).
      if (change.action === 'suspend' && !change.suspendReadsHandled) {
        handleSuspendApplied(change);
      }
      if (change.action === 'unsuspend' || (change.action === 'unban' && change.suspensionEnded)) {
        // The live read works again: drop a kept snapshot of that author's
        // post and read the author's posts again. On an Unban only when it ended
        // the suspension too: it can leave a running one in place.
        setRetainedBanned(kept => (kept?.event.pubkey?.toLowerCase() === change.pubkey.toLowerCase() ? null : kept));
        refreshBannedEventReadsAfterUnsuspend(queryClient, config.apiUrl, change.pubkey);
      }
      if (change.action === 'unsuspend' || change.action === 'unban') {
        // Refresh the report the action started from, even after navigating away.
        // Also refresh a different post on screen if it belongs to that account.
        const origin = change.reportTarget;
        if (origin) rereadPost(origin.eventId);
        if ((!origin || origin.eventId !== targetEventId)
          && reportedPubkey?.toLowerCase() === change.pubkey.toLowerCase()) {
          rereadPost(targetEventId);
        }
      }
      // The acted-on account's Keycast label reads the shared account-status query,
      // and the worker mirrors this action into Keycast. Refresh it, or the label
      // keeps its pre-action answer for the query's minute of staleness. The mirror
      // runs after the worker responds, so the first read can beat it; a second
      // read follows once the mirror has had time to land. Only that account
      // changed, so only its entry is refreshed. It comes from UserActions, not
      // from this pane: the moderator may have opened another report since.
      refreshAccountStatusAfterMirror(queryClient, change.pubkey);
      // UserActions drops the acted-on account's authored-content reads itself
      // (and opens the restore window after an unsuspend).
    } else {
      if (change?.action === 'delete-all') markAllBannedEventsStale();
      queryClient.invalidateQueries({ queryKey: userStatsQueryKey(config.relayUrl, context.reportedUser.pubkey) });
      // A content action leaves the account status as it was, so the previous
      // answer stands while the check runs.
      queryClient.invalidateQueries({ queryKey: ['banned-pubkeys'] });
      queryClient.invalidateQueries({ queryKey: ['suspended-pubkeys'] });
      moderationStatus.recheckAfterContentAction();
    }
    decisionLog.refetch();
  };

  if (!report) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground">
        <div className="text-center">
          <Flag className="h-12 w-12 mx-auto mb-4 opacity-50" />
          <p>Select a report to view details</p>
        </div>
      </div>
    );
  }

  const category = getReportCategory(report);
  const categoryLabel = getCategoryLabel(category);
  // Any report on the target, not just the selected one, so the header agrees
  // with the queue row when an older report carries the CSAM signal.
  const isHighPriorityCategory = HIGH_PRIORITY_CATEGORIES.includes(category)
    || classifyReport(report).csamSignal
    || hasCsamSignal(allReportsForTarget ?? []);

  // The series the displayed video is an episode of, if it names one.
  const displayedEpisodeSeries = displayEvent ? episodeSeriesAddress(displayEvent) : null;

  // Scroll the whole pane, not just an inner region. On a short viewport the
  // tall action footer used to starve the content area (it was a shrink-0 block
  // outside the scroll), squeezing the report context to a sliver and making it
  // unreachable. Scrolling the pane keeps the footer pinned to the bottom when
  // the content fits and lets the content + footer scroll together when it does
  // not.
  return (
    <div className="h-full flex flex-col overflow-y-auto">
      {/* Dialogs - rendered as portals, don't affect flex layout */}
      {/* Ban Confirmation Dialog */}
      {/* Dismiss Report Dialog */}
      <AlertDialog open={confirmDismiss} onOpenChange={(open) => { setConfirmDismiss(open); if (!open) setDismissReason(''); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Dismiss Report</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3">
                <p>No action will be taken. Content stays up, user is not banned.</p>
                <div>
                  <Label htmlFor="dismiss-reason" className="text-sm">Reason (optional)</Label>
                  <Input
                    id="dismiss-reason"
                    placeholder="e.g. Not a violation, duplicate report, context misunderstood..."
                    value={dismissReason}
                    onChange={(e) => setDismissReason(e.target.value)}
                    className="mt-1"
                  />
                </div>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={reviewMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                reviewMutation.mutate({
                  status: 'dismissed' as ResolutionStatus,
                  comment: dismissReason.trim() || 'Dismissed - no action needed',
                });
                setConfirmDismiss(false);
                setDismissReason('');
              }}
              disabled={reviewMutation.isPending}
              className="bg-green-600 text-white hover:bg-green-700"
            >
              {reviewMutation.isPending ? 'Dismissing...' : 'Dismiss Report'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Thread Modal */}
      {context.target?.type === 'event' && !withholdReportedEvent && (
        <ThreadModal
          eventId={context.target.value}
          open={showThreadModal}
          onOpenChange={setShowThreadModal}
          hideAvatars={hasHighPriorityReports !== false}
        />
      )}

      {/* Content area. flex-1 without min-h-0: it keeps its natural height and the
          pane above scrolls, instead of collapsing to a sliver under the footer. */}
      <div className="flex-1">
        <div className="p-4 space-y-4 overflow-x-hidden max-w-full">
          {/* Pending Review Banner - for auto-hidden items awaiting human review */}
          {isPendingReview && (
            <div className="bg-orange-100 dark:bg-orange-950/50 border border-orange-300 dark:border-orange-800 rounded-lg p-3">
              <div className="flex items-center gap-3 mb-3">
                <EyeOff className="h-6 w-6 text-orange-600" />
                <div className="flex-1">
                  {/* Read from this pane's own decision log, not the switchState
                      prop: that comes from /api/resolution-state, which may
                      still be loading or have failed. */}
                  <p className="font-medium text-orange-800 dark:text-orange-300">
                    {decisionLog.isAutoHideRestoreFailed
                      ? 'Auto-Hidden — Restore Failed'
                      : decisionLog.isAutoHideUnresolved
                        ? 'Auto-Hidden — Restore Check Failed'
                        : 'Auto-Hidden — Pending Review'}
                  </p>
                  <p className="text-sm text-orange-600 dark:text-orange-400">
                    {decisionLog.isAutoHideRestoreFailed
                      ? 'A moderator restored this while it was being hidden automatically, and undoing the hide failed. Retry restoring this content.'
                      : decisionLog.isAutoHideUnresolved
                        ? 'This content was hidden automatically, but the worker could not check whether a moderator restored it at the same time. Review and confirm or restore.'
                        : 'This content was automatically hidden based on a report. Please review and confirm or restore.'}
                  </p>
                </div>
              </div>
              <div className="flex gap-2">
                {!decisionLog.isAutoHideRestoreFailed && <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="default"
                      className="bg-green-600 hover:bg-green-700"
                      onClick={() => {
                        if (context.target) {
                          confirmAutoHideMutation.mutate({
                            targetId: context.target.value,
                            targetType: context.target.type,
                          });
                        }
                      }}
                      disabled={confirmAutoHideMutation.isPending}
                    >
                      <CheckCircle className="h-4 w-4 mr-1" />
                      {confirmAutoHideMutation.isPending ? 'Confirming...' : 'Confirm Hide'}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    <p>Confirm this auto-hide decision. The content will remain hidden.</p>
                  </TooltipContent>
                </Tooltip>}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      onClick={() => {
                        if (context.target?.type === 'event' && context.target.value) {
                          restoreAutoHideMutation.mutate({ eventId: context.target.value });
                        }
                      }}
                      disabled={restoreAutoHideMutation.isPending || context.target?.type !== 'event'}
                    >
                      <Eye className="h-4 w-4 mr-1" />
                      {restoreAutoHideMutation.isPending ? 'Restoring...' : 'Restore Content'}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    <p>Reverse the auto-hide. The content will be visible again.</p>
                  </TooltipContent>
                </Tooltip>
              </div>
            </div>
          )}

          {/* Decision log banner - show when there's a recorded moderation action (but not pending review).
              Never on a report handled before (#324): its green check would
              say resolved above the Handled before card, about the report no
              one has answered. */}
          {isResolved && !isPendingReview && lastHandlingDecision && !handledBefore && (
            <div className="bg-green-50 dark:bg-green-950/30 border border-green-200 dark:border-green-800 rounded-lg px-3 py-2 flex items-center gap-2">
              <CheckCircle className="h-4 w-4 text-green-600 shrink-0" />
              <p className="text-sm text-green-700 dark:text-green-400">
                Last action: {lastHandlingDecision.action.replace(/_/g, ' ')} on {new Date(toUtcIso(lastHandlingDecision.created_at) ?? '').toLocaleDateString()}
              </p>
            </div>
          )}

          {seriesHandlingLoading && !isPendingReview && !handledBefore && (
            <p role="status" className="text-sm text-muted-foreground">
              Checking whether this list&apos;s report item was handled
            </p>
          )}

          {/* Header */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 flex-wrap">
              <Badge variant={isHighPriorityCategory ? "destructive" : "outline"}>{categoryLabel}</Badge>
              {switchState === 'not-hidden' && (
                <Badge variant="outline">{SWITCH_STATE_LABELS['not-hidden']}</Badge>
              )}
              <Badge variant="secondary">
                {context.target?.type === 'event' ? 'Event' : 'User'}
              </Badge>
              {isUserBanned && (
                moderationStatus.isUserBannedStale ? (
                  // Carried over from a copy of the list that is not current (its
                  // latest refresh failed, or it has not answered since the latest
                  // check), and no live answer confirms it.
                  <Badge variant="outline" className="flex items-center gap-1 text-muted-foreground">
                    <Ban className="h-3 w-3" />
                    Banned (last known)
                  </Badge>
                ) : (
                  <Badge variant="destructive" className="flex items-center gap-1">
                    <Ban className="h-3 w-3" />
                    User Banned
                  </Badge>
                )
              )}
              {!withholdReportedEvent && isEventDeleted && goneCause.kind !== 'not-gone' && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    {/* Label, icon and tooltip all come from goneCause, so they
                        rank causes the way the thread panel does. Red and
                        ShieldX state a removal the badge names; a post withheld
                        for a suspension, or one nobody has explained, is not one. */}
                    <Badge
                      variant={goneCause.tone === 'removal' ? 'destructive' : 'outline'}
                      className={`flex items-center gap-1 cursor-help${goneCause.tone === 'removal' ? '' : ' text-muted-foreground'}`}
                    >
                      {goneCause.tone === 'withheld' ? <EyeOff className="h-3 w-3" />
                        : goneCause.tone === 'unknown' ? <AlertTriangle className="h-3 w-3" />
                        : <ShieldX className="h-3 w-3" />}
                      {goneCause.badge}
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    {goneCause.kind === 'explained' && goneCause.by === 'delete' ? (
                      <p className="text-xs">
                        Deleted via relay admin
                        {decisionLog.decisions.find(d => d.action === 'delete_event' || d.action === 'delete')?.created_at &&
                          ` on ${new Date(toUtcIso(decisionLog.decisions.find(d => d.action === 'delete_event' || d.action === 'delete')!.created_at) ?? '').toLocaleDateString()}`
                        }
                      </p>
                    ) : (
                      // goneCause's own line, which the thread panel shows too,
                      // so the two give the same reason. An auto-hide covers the
                      // states that need a check as well: the worker writes those
                      // only after the relay ban landed, so the content is hidden
                      // either way.
                      <p className="text-xs">{goneCause.line}</p>
                    )}
                  </TooltipContent>
                </Tooltip>
              )}
              {isPendingReview && (
                <Badge variant="outline" className="flex items-center gap-1 border-orange-500 text-orange-600">
                  <EyeOff className="h-3 w-3" />
                  {/* The queue row's label, so the pane and the row agree. */}
                  {decisionLog.isAutoHideUnresolved || decisionLog.isAutoHideRestoreFailed
                    ? SWITCH_STATE_LABELS['hidden-needs-check']
                    : SWITCH_STATE_LABELS['auto-hidden']}
                </Badge>
              )}
            </div>
            <span className="text-xs text-muted-foreground">
              Reported: {new Date(report.created_at * 1000).toLocaleString(undefined, {
                year: 'numeric',
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
                timeZoneName: 'short'
              })}
            </span>
          </div>

          <ReviewBrief
            scope={seriesAddress ? 'List' : context.target?.type === 'event' ? 'Post' : context.target?.type === 'pubkey' ? 'Account' : 'Unknown target'}
            reports={allReportsForTarget?.length || 1}
            reporters={new Set((allReportsForTarget?.length ? allReportsForTarget : [report]).map(item => item.pubkey)).size}
            later={!!handledBefore}
            sensitive={isHighPriorityCategory || hasHighPriorityReports === true || !!switchState}
            unverified={accountNamedOnly}
            incomplete={historyIncomplete || targetReportsMayBePartial || allReportsForTargetTruncated || targetLeftList || !context.target}
          />
          {/* Linked Zendesk ticket(s), when the report has a valid lookup target. */}
          {!withholdReportedEvent && (linkedTicketEventId || linkedTicketPubkey) && (
            <div className="flex items-start gap-2">
              <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Linked ticket</h4>
              <LinkedTicketPanel eventId={linkedTicketEventId} pubkey={linkedTicketPubkey} />
            </div>
          )}

          {/* Report Reasons - What reporters said */}
          {allReportsForTarget && allReportsForTarget.length > 0 ? (
            <Card className="border-red-200 bg-red-50/50 dark:bg-red-950/20">
              <CardHeader className="py-3">
                <CardTitle className="text-sm flex items-center gap-2 text-red-700 dark:text-red-400">
                  <Flag className="h-4 w-4" />
                  Why This Was Reported ({historyCount(allReportsForTarget.length, allReportsForTargetTruncated)} report{allReportsForTargetTruncated || allReportsForTarget.length !== 1 ? 's' : ''})
                </CardTitle>
              </CardHeader>
              <CardContent className="py-0 pb-3 space-y-3">
                {allReportsForTarget.slice(0, 5).map((r) => {
                  const cat = getReportCategory(r);
                  const catLabel = getCategoryLabel(cat);
                  return (
                    <div key={r.id} className="p-3 bg-background rounded-lg border">
                      {/* Reporter info */}
                      <div className="mb-2">
                        <ReporterInline
                          pubkey={r.pubkey}
                          onViewProfile={(pubkey) => {
                            // Navigate to Events tab filtered by this user
                            navigate(`/events?pubkey=${pubkey}`);
                          }}
                        />
                        <AccountTypeLabel pubkey={r.pubkey} />
                      </div>
                      {/* Report details */}
                      <div className="flex items-center gap-2 mb-1 min-w-0">
                        {/* The app name is reporter-set and can be long; it truncates
                            while the badge and date keep their size. */}
                        <Badge variant="destructive" className="text-xs shrink-0">{catLabel}</Badge>
                        <span className="text-xs text-muted-foreground shrink-0">
                          {new Date(r.created_at * 1000).toLocaleDateString()}
                        </span>
                        <ReportClientText reports={[r]} />
                      </div>
                      {r.content ? (
                        <p className="text-sm text-muted-foreground">{r.content}</p>
                      ) : (
                        <p className="text-sm text-muted-foreground italic">No reason provided</p>
                      )}
                    </div>
                  );
                })}
                {allReportsForTarget.length > 5 && (
                  <p className="text-xs text-muted-foreground">{overflowLine(allReportsForTarget.length - 5, allReportsForTargetTruncated)}</p>
                )}
              </CardContent>
            </Card>
          ) : (
            // Shown even without a reason, so a report with no group list (no
            // target, or its group filtered out) still says which app it names.
            <Card className="border-red-200 bg-red-50/50 dark:bg-red-950/20">
              <CardHeader className="py-3">
                <CardTitle className="text-sm flex items-center gap-2 text-red-700 dark:text-red-400">
                  <Flag className="h-4 w-4" />
                  Report Reason
                </CardTitle>
              </CardHeader>
              <CardContent className="py-0 pb-3">
                {/* Single report - show reporter info */}
                <div className="mb-2">
                  <ReporterInline
                    pubkey={report.pubkey}
                    onViewProfile={(pubkey) => {
                      navigate(`/events?pubkey=${pubkey}`);
                    }}
                  />
                  <AccountTypeLabel pubkey={report.pubkey} />
                  <ReportClientText reports={[report]} />
                </div>
                {report.content ? (
                  <p className="text-sm">{report.content}</p>
                ) : (
                  <p className="text-sm text-muted-foreground italic">No reason provided</p>
                )}
              </CardContent>
            </Card>
          )}

          {/* Handled before (#324): a person handled this item, then this
              report came. Every entry of that handling's history, dated,
              reopens and reversals included, and for an account a prompt to
              look again at its current state. The decision log card stays
              below it for the reasons and the rows that handle nothing. */}
          {handledBefore && (
            <Card className="border-amber-200 bg-amber-50/50 dark:bg-amber-950/20">
              <CardHeader className="py-3">
                <CardTitle className="text-sm flex items-center gap-2 text-amber-700 dark:text-amber-400">
                  <History className="h-4 w-4" />
                  Handled before
                </CardTitle>
              </CardHeader>
              <CardContent className="py-0 pb-3 space-y-2">
                {handledBefore.ban && (
                  <Badge variant="outline" className="text-xs">
                    {handledBeforeBanText(handledBefore.ban)}
                  </Badge>
                )}
                {context.target?.type === 'pubkey' && (
                  <p className="text-sm">{ACCOUNT_HANDLED_BEFORE_PROMPT}</p>
                )}
                {/* Through the post's banned author: not the post's own handling. */}
                {handledBefore.via === 'author' && (
                  <p className="text-xs text-muted-foreground">History of the post's author</p>
                )}
                <div className="space-y-2">
                  {handledBefore.history.map((entry, i) => (
                    <div
                      key={i}
                      data-testid="handled-before-entry"
                      className="flex items-start justify-between text-xs p-2 bg-background rounded"
                    >
                      <Badge variant="outline" className="text-xs">
                        {entry.action.replace(/_/g, ' ')}
                      </Badge>
                      <span className="text-muted-foreground shrink-0">
                        {entry.at === null ? 'date unknown' : new Date(entry.at * 1000).toLocaleDateString()}
                      </span>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Decision History - show if target already has decisions. For a
              report handled before (#324) it is never "Already Handled": this
              report is the one no one has answered. */}
          {!withholdReportedEvent && decisionLog.hasDecisions && (
            <Card className={showAlreadyHandled ? 'border-green-200 bg-green-50/50 dark:bg-green-950/20' : undefined}>
              <CardHeader className="py-3">
                <CardTitle className={`text-sm flex items-center gap-2 ${showAlreadyHandled ? 'text-green-700 dark:text-green-400' : 'text-muted-foreground'}`}>
                  <History className="h-4 w-4" />
                  {showAlreadyHandled ? 'Already Handled' : 'Decision History'} ({decisionLog.decisions.length} action{decisionLog.decisions.length !== 1 ? 's' : ''})
                </CardTitle>
              </CardHeader>
              <CardContent className="py-0 pb-3">
                <DecisionList key={context.target?.value} decisions={decisionLog.decisions} />
              </CardContent>
            </Card>
          )}

          {seriesAddress && addressDecisions.length > 0 && (
            <Card role="region" aria-label="List actions">
              <CardHeader className="py-3">
                <CardTitle className="text-sm flex items-center gap-2 text-muted-foreground">
                  <History className="h-4 w-4" />
                  List actions
                </CardTitle>
              </CardHeader>
              <CardContent className="py-0 pb-3">
                <DecisionList key={seriesAddress} decisions={addressDecisions} />
              </CardContent>
            </Card>
          )}

          {/* Section: Reported Content (event reports only; user reports skip to profile card) */}
          {context.target?.type === 'event' && (
            <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
              {shownEvent ? `Reported ${getKindLabel(shownEvent.kind)}` : 'Reported Content'}
            </h4>
          )}

          {/* Thread Context - the text content being reported */}
          {context.target?.type === 'event' && (
            <>
              {!withholdReportedEvent && isDisplayedEventBanned && (
                <div className="flex items-center gap-2 px-3 py-2 rounded-md bg-red-50 border border-red-200 dark:bg-red-950/30 dark:border-red-800">
                  <Ban className="h-4 w-4 text-red-600" />
                  <span className="text-sm font-medium text-red-700 dark:text-red-400">Event is banned on relay</span>
                  <span className="text-xs text-red-600/70 dark:text-red-400/70">Content retrieved via admin API</span>
                </div>
              )}
              {shownEvent && displayedEpisodeSeries && (
                <EpisodeBanner
                  episode={shownEvent}
                  seriesItem={seriesItems?.get(displayedEpisodeSeries)}
                  onOpenSeriesItem={onOpenReport}
                  onActionComplete={handleActionComplete}
                />
              )}
              {withholdReportedEvent ? (
                !displayNotAVersion && typeof context.target.value === 'string' && (
                  <div className="text-xs text-muted-foreground space-y-1">
                    <p>Not yet confirmed as a version of this list.</p>
                    <CopyableId value={context.target.value} type="note" label="Event:" size="xs" />
                  </div>
                )
              ) : (
                <ThreadContext
                  ancestors={context.thread?.ancestors || []}
                  reportedEvent={displayEvent || null}
                  onViewFullThread={() => setShowThreadModal(true)}
                  isLoading={context.threadLoading}
                  isCheckingBanned={isBannedEventLoading || (moderationStatus.isChecking && !displayEvent)}
                  apiUrl={config.apiUrl}
                  fetchSource={context.thread?.fetchSource}
                  triedExternalRelay={context.thread?.triedExternalRelay || context.relayHint}
                  reportTags={context.reportTags}
                  targetEventId={context.target?.type === 'event' ? context.target.value : undefined}
                  replies={context.thread?.replies}
                  reportedPubkey={context.reportedUser.pubkey}
                  isEventDeleted={moderationStatus.isEventGone}
                  isUserBanned={moderationStatus.isUserBanned}
                  isUserBannedStale={moderationStatus.isUserBannedStale}
                  goneCause={goneCause}
                  isUserBanChecking={moderationStatus.isUserBanChecking}
                  checkedAt={moderationStatus.checkedAt}
                  onRecheck={recheckPost}
                  isRechecking={moderationStatus.isChecking}
                  hideAvatars={hasHighPriorityReports !== false}
                  // The audited viewer, for a post the confirmed suspension
                  // explains, or may explain beside a ban nothing could check
                  // (Matt, 2026-11-09: a banned post then reads as hidden for
                  // another reason). The target id comes from the report's own
                  // tags, so only a 64-hex id is offered, the worker checks it
                  // again, and the post is checked against the reported account.
                  suspendedViewer={(goneCause.kind === 'suspended'
                    || (goneCause.kind === 'unknown' && goneCause.suspensionNamed))
                    && targetEventId && isHex64(targetEventId) ? (
                    <SuspendedPostViewer
                      key={targetEventId}
                      eventId={targetEventId}
                      surface="report"
                      showMediaByDefault={mediaShownByDefault}
                      expectedAuthor={reportedPubkey || undefined}
                      subject="the reported account"
                    />
                  ) : undefined}
                />
              )}
            </>
          )}

          {displayNotAVersion && (
            <div role="alert" className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md bg-amber-50 border border-amber-300 dark:bg-amber-950/30 dark:border-amber-800">
              <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
              <span className="text-sm text-amber-800 dark:text-amber-300">{NOT_A_VERSION_WARNING}</span>
              {context.target?.type === 'event' && typeof context.target.value === 'string' && (
                <CopyableId value={context.target.value} type="note" label="Event:" size="xs" />
              )}
            </div>
          )}

          {/* A list's content is empty or encrypted, so summarize it from its tags.
              Inside a list's item the panel is read from the group address, even
              when no version can be read, and is handed the reported version only
              when it is one. */}
          {seriesList ? (
            <SeriesPanel
              list={seriesList}
              reportedVersion={displayIsVersion ? displayEvent : null}
              seriesAddress={seriesAddress}
              onActionComplete={handleActionComplete}
              onShownVersion={setPanelVersion}
            />
          ) : !seriesList && displayEvent && displayEvent.kind === LIST_KIND.videos ? (
            <SeriesPanel
              list={{
                kind: LIST_KIND.videos,
                pubkey: displayEvent.pubkey.toLowerCase(),
                d: firstValuedD(displayEvent.tags) ?? '',
              }}
              reportedVersion={displayEvent}
              onActionComplete={handleActionComplete}
            />
          ) : shownEvent && isListKind(shownEvent.kind) ? (
            <ReportedListCard event={shownEvent} />
          ) : null}

          {/* Repost Original Content - show when the reported event is a repost */}
          {!withholdReportedEvent && (context.thread?.isRepost || isRepostEvent) && (
            <Card className="border-blue-200 bg-blue-50/50 dark:bg-blue-950/20">
              <CardHeader className="py-3">
                <CardTitle className="text-sm flex items-center gap-2 text-blue-700 dark:text-blue-400">
                  <Repeat2 className="h-4 w-4" />
                  This is a Repost - Original Content Below
                </CardTitle>
              </CardHeader>
              <CardContent className="py-0 pb-3">
                {checkedOriginal ? (
                  <div className="space-y-3">
                    {/* Original author */}
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-muted-foreground">Original author:</span>
                      <UserIdentifier
                        pubkey={checkedOriginal.pubkey}
                        showAvatar
                        hideAvatarImage={hasHighPriorityReports !== false}
                        avatarSize="sm"
                        variant="inline"
                        linkToProfile
                      />
                    </div>
                    {/* Original content */}
                    <div className="bg-background p-3 rounded-lg border">
                      <p className="text-sm whitespace-pre-wrap break-words">
                        {checkedOriginal.content}
                      </p>
                      <div className="flex items-center gap-2 mt-2 text-xs text-muted-foreground">
                        <span>Kind {checkedOriginal.kind}</span>
                        <span>·</span>
                        <span>{new Date(checkedOriginal.created_at * 1000).toLocaleString()}</span>
                      </div>
                    </div>
                    {/* Media in original post. Keyed by report, like the other
                        viewers: a revealed one must not carry over to the next
                        report. */}
                    <MediaPreview
                      key={report.id}
                      event={originalPreviewEvent ?? checkedOriginal}
                      showByDefault={mediaShownByDefault}
                      maxItems={6}
                    />
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground italic">
                    {repostCopyUnchecked
                      ? "No copy of the original that checks out was found, so its files aren't offered"
                      : 'Could not load the original event that was reposted'}
                  </p>
                )}
              </CardContent>
            </Card>
          )}

          {/* Media Preview - show the actual content being reported */}
          {/* Keyed by report: the thread of the next report is often cached, so
              this stays mounted. MediaPreview itself starts again for a new
              event, and hides when its default turns false, but another report
              on the same event with the same default would keep a Show the
              moderator made on this one. A fresh mount starts from
              showByDefault. */}
          {!withholdReportedEvent && displayPreviewEvent && (
            <MediaPreview
              key={report.id}
              event={displayPreviewEvent}
              showByDefault={mediaShownByDefault}
              maxItems={6}
            />
          )}

          {/* User moderation status - for user reports where there's no ThreadContext to show it */}
          {context.target?.type === 'pubkey' && (moderationStatus.checkedAt || moderationStatus.isChecking) && (
            <div className="rounded-md border bg-muted/30 p-3 space-y-2">
              {moderationStatus.isUserBanned === true && moderationStatus.isUserBannedStale ? (
                // Carried over from a copy of the list that is not current (its
                // latest refresh failed, or it has not answered since the latest
                // check), and no live answer confirms it. Green would present it
                // as confirmed, which right after an Unban can be exactly wrong.
                // Ahead of the checking branch below so the last-known ban stays
                // on screen; while something that can settle the ban is still
                // out (every Unban), it has not failed to confirm anything yet.
                <div className="flex items-center gap-2 p-2 rounded bg-muted">
                  <Ban className="h-4 w-4 text-muted-foreground shrink-0" />
                  <span className="text-sm font-medium text-muted-foreground">
                    {moderationStatus.isUserBanChecking
                      ? 'Last known: banned. Checking now.'
                      : 'Last known: banned. The latest check could not confirm it.'}
                  </span>
                </div>
              ) : moderationStatus.isUserBanned === true ? (
                <div className="flex items-center gap-2 p-2 rounded bg-green-100 dark:bg-green-950/50">
                  <Ban className="h-4 w-4 text-green-600 shrink-0" />
                  <span className="text-sm font-medium text-green-700 dark:text-green-400">
                    User is banned on the relay
                  </span>
                </div>
              ) : moderationStatus.isUserBanned === false && moderationStatus.checkedAt ? (
                <div className="flex items-center gap-2 p-2 rounded bg-yellow-100 dark:bg-yellow-950/50">
                  <User className="h-4 w-4 text-yellow-600 shrink-0" />
                  <span className="text-sm font-medium text-yellow-700 dark:text-yellow-400">
                    User is not banned
                  </span>
                </div>
              ) : moderationStatus.isAccountStatusLoading ? (
                // Not answered yet. isAccountStatusLoading rather than
                // isChecking: after a live check that could not answer, the
                // lists' re-read can still settle the ban, and this keeps the
                // panel in step with the "Checking account status" note.
                <div className="flex items-center gap-2 p-2 rounded bg-muted">
                  <RefreshCw className="h-4 w-4 text-muted-foreground shrink-0 animate-spin" />
                  <span className="text-sm font-medium text-muted-foreground">
                    Checking ban status...
                  </span>
                </div>
              ) : moderationStatus.checkedAt ? (
                // The check ran and could not answer. Saying "not banned" here
                // would state a fact nothing observed.
                <div className="flex items-center gap-2 p-2 rounded bg-muted">
                  <RefreshCw className="h-4 w-4 text-muted-foreground shrink-0" />
                  <span className="text-sm font-medium text-muted-foreground">
                    Could not check ban status
                  </span>
                </div>
              ) : null}
              <div className="flex items-center justify-between">
                {moderationStatus.checkedAt && (
                  <span className="text-xs text-muted-foreground">
                    Checked: {moderationStatus.checkedAt.toLocaleTimeString()}
                  </span>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={moderationStatus.recheck}
                  disabled={moderationStatus.isChecking}
                  className="h-6 text-xs px-2"
                >
                  <RefreshCw className={`h-3 w-3 mr-1 ${moderationStatus.isChecking ? 'animate-spin' : ''}`} />
                  {moderationStatus.isChecking ? 'Checking...' : 'Re-check'}
                </Button>
              </div>
            </div>
          )}

          {/* Reported User - who created the reported content. Don't show skeleton while still searching for event. */}
          {(context.reportedUser.pubkey || (!context.isLoading && !isBannedEventLoading)) && (
          <>
          <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">{accountNamedOnly ? 'Account named by the reporter' : 'Reported User'}</h4>
          <AccountTypeLabel pubkey={context.reportedUser.pubkey} />
          <UserProfileCard
            key={report.id}
            profile={context.reportedUser.profile}
            pubkey={context.reportedUser.pubkey}
            stats={cardStats}
            isLoading={false}
            isFunnelcakeUser={context.reportedUser.isFunnelcakeUser}
            isSuspended={moderationStatus.isUserSuspended}
            isSuspendedStale={moderationStatus.isUserSuspendedStale}
            isSuspensionChecking={moderationStatus.isUserSuspensionChecking}
            hideMediaByDefault={withholdReportedEvent || (mediaShownByDefault === null ? null : !mediaShownByDefault)}
            suspendedViewerSurface="report"
            onViewActivity={reportedPubkey ? () => {
              // Same drill-down the reporter rows get: Events tab filtered to this
              // user (#156). Encoded: the p tag comes from an attacker-authored
              // 1984 event, so it isn't guaranteed to be clean hex.
              navigate(`/events?pubkey=${encodeURIComponent(reportedPubkey)}`);
            } : undefined}
            onDeleteEvent={withholdAccountActions ? undefined : async (eventId) => {
              try {
                const act = api.asModerator(getModeratorToken()); // take the login at the click
                // The list this delete was made in, only when the post is one of
                // its own entries in the version the panel shows (ruling F22):
                // deleting any other post by the author does not act on the
                // list. Read here, at the delete, so its Undo follows the delete
                // even if the version shown changes in between.
                const post = context.userStats?.recentPosts?.find((p) => p.id.toLowerCase() === eventId.toLowerCase());
                const listAddress = shownListVersion && isListEntry(shownListVersion, eventId, post)
                  ? seriesAddress
                  : undefined;
                await act.deleteEvent(eventId, 'Deleted from report review');
                markBannedEventStale(eventId);
                // Shown first, and its handle kept: a failed write later changes
                // this toast in place, so its Undo stays on screen.
                const deleted = { title: "Event deleted", description: "The event has been removed from the relay." };
                const deletedToast = toast({
                  ...deleted,
                  action: (
                    // data-event-id: a late warning about another post says so (showLateResult).
                    <ToastAction altText="Undo delete" data-event-id={eventId} onClick={async () => {
                      // The undo is its own action, by whoever clicks it.
                      // Only the restore call is guarded: a throw from the success
                      // handling below must not be reported as a failed restore.
                      // Taken at the click: once it settles, its entry is dropped.
                      const deleteWrites = pendingEventAudit(queryClient, config.apiUrl, eventId);
                      const undo = api.asModerator(getModeratorToken()); // take the login at the click
                      let result: Awaited<ReturnType<ModeratorApi['restoreEvent']>>;
                      try {
                        result = await undo.restoreEvent(eventId, 'Deletion undone by moderator');
                      } catch (error) {
                        // Without this the rejection is unhandled and the moderator
                        // gets no sign of it (#448). A 5xx or timeout can follow an
                        // applied restore, so the copy does not claim the state.
                        toast({
                          title: "Failed to restore event",
                          description: `The post may still be deleted. Check it and try again. ${error instanceof Error ? error.message : String(error)}`,
                          variant: "destructive",
                        });
                        return;
                      }
                      rereadRestoredPost(eventId);
                      // Reserve the restore row before waiting for earlier
                      // deletes, so a later delete cannot overtake it.
                      await queueEventAudit(queryClient, config.apiUrl, eventId, async (earlierRecorded, isLatest) => {
                        const priorRecorded = earlierRecorded && (await deleteWrites) !== false;
                        let auditRecorded = true;
                        try {
                          await undo.logDecision({
                            targetType: 'event',
                            targetId: eventId,
                            action: 'restore_event',
                            reason: 'Deletion undone by moderator',
                            reportId: report?.id,
                          });
                        } catch (error) {
                          auditRecorded = false;
                          console.warn('[ReportDetail] undo audit log failed', error);
                        }
                        // Inside a list's item the restore is recorded on the
                        // address too, before the queue is refreshed.
                        // `listAddress` is the list the delete was made in.
                        const listNotMarked = await recordOnList(undo, listAddress, {
                          action: 'restore_event',
                          reason: 'Deletion undone by moderator',
                        });
                        // Re-read the decision log and resolution state after
                        // the rows land, even if there is a newer action.
                        handleActionComplete();
                        // The result waited for its row, so another action's
                        // toast may be open by now (showLateResult). Only the
                        // post's newest action reports a missing row, and then
                        // nothing is queued behind it to pass it on to. The
                        // restore's relay state and an unmarked list item are its
                        // own to say, since no later action carries them.
                        const restored = result.recorded === true && result.reconciled !== false;
                        const relayCopy = result.recorded === true
                          ? "Restore recorded; final relay state uncertain"
                          : "Restore applied but not recorded";
                        if (isLatest()) {
                          const priorNote = priorRecorded
                            ? {}
                            : { description: EARLIER_NOT_RECORDED };
                          showLateResult(toast, eventId, withListNote(restored
                            ? { title: withAuditTitle("Event restored", auditRecorded), ...priorNote }
                            : {
                                title: withAuditTitle(relayCopy, auditRecorded),
                                ...priorNote,
                                variant: "destructive" as const,
                              }, listNotMarked), !(restored && auditRecorded && priorRecorded && !listNotMarked));
                          return true;
                        }
                        if (!restored || listNotMarked) {
                          showLateResult(toast, eventId, withListNote(restored
                            ? { title: "Event restored" }
                            : { title: relayCopy, variant: "destructive" as const }, listNotMarked), true);
                        }
                        return priorRecorded && auditRecorded;
                      });
                    }}>
                      Undo
                    </ToastAction>
                  ),
                });
                // The delete's event row is enqueued as soon as the delete applies
                // (eventAuditQueue). Only the post's newest action reports a
                // missing row; a failed write is carried forward until the latest
                // action can show it. Inside a list item the delete is then
                // recorded on the address, after the event row settles whether or
                // not it succeeded: a list item left unmarked is said here either
                // way, since no later action carries it.
                const params = {
                  targetType: 'event' as const,
                  targetId: eventId,
                  action: 'delete_event',
                  reason: 'Deleted from report review',
                  reportId: report?.id,
                };
                // Changes the delete's toast in place while it is open, built on
                // the toast as it is now: it may carry another post's warning
                // (showLateResult), which stays.
                const onDeleteToast = (gaps: AuditGaps): boolean => {
                  const own = getToasts().find((t) => t.id === deletedToast.id && t.open);
                  if (!own) return false;
                  deletedToast.update({
                    ...withGaps({
                      title: own.title === undefined ? deleted.title : String(own.title),
                      description: own.description === undefined ? deleted.description : String(own.description),
                    }, gaps),
                    id: deletedToast.id,
                  });
                  return true;
                };
                let eventLogged = false;
                const eventRow = queueEventAudit(queryClient, config.apiUrl, eventId, async (earlierRecorded, isLatest) => {
                  try {
                    await act.logDecision(params);
                    eventLogged = true;
                  } catch (error) {
                    console.warn('[ReportDetail] audit log failed', error);
                  }
                  if (isLatest() && !(earlierRecorded && eventLogged)) {
                    const gaps: AuditGaps = { auditFailed: !eventLogged, earlierFailed: !earlierRecorded, listNotMarked: false };
                    if (!onDeleteToast(gaps)) {
                      const alone = gapsAloneToast(gaps);
                      if (getToasts().some((t) => t.open && t.action)) {
                        showLateResult(toast, eventId, alone, true);
                      } else {
                        whenNoToastOpen(() => toast(alone));
                      }
                    }
                  }
                  return earlierRecorded && eventLogged;
                });
                const audited = eventRow.then(async () => {
                  const listNotMarked = await recordOnList(act, listAddress, { action: params.action, reason: params.reason });
                  if (eventLogged || (listAddress && !listNotMarked)) {
                    queryClient.invalidateQueries({ queryKey: ['decisions'] });
                    invalidateResolutionState(queryClient);
                  }
                  // Once the delete's toast has closed, its copy may be out of
                  // date (an Undo may have run), so this waits for whatever is on
                  // screen rather than replacing it.
                  if (listNotMarked && !onDeleteToast({ auditFailed: false, earlierFailed: false, listNotMarked: true })) {
                    whenNoToastOpen(() => toast(listNotMarkedAloneToast(false)));
                  }
                }).catch((e) => console.warn('[ReportDetail] audit refresh failed', e));
                // Inside a list item the delete is done only once its writes
                // settle: handleActionComplete refreshes the queue, which must
                // not read the item before its address row exists.
                if (listAddress) await audited;
                handleActionComplete();
              } catch (error) {
                toast({ title: "Failed to delete event", description: String(error), variant: "destructive" });
              }
            }}
          />
          </>
          )}

          {historyAccount && (
            <AccountHistoryCard
              account={historyAccount}
              history={pubkeyDecisionLog}
              notices={accountNotices}
              noticesError={accountNoticesError}
              title={accountNamedOnly ? 'Actions on the account named by the reporter' : undefined}
            />
          )}
          {accountReportTarget && (
            <AccountHistoryCard
              account={accountReportTarget}
              history={NO_DECISIONS_TO_SHOW}
              notices={accountNotices}
              noticesError={accountNoticesError}
            />
          )}

          <Separator />

          {/* Section: Investigation Helpers */}
          <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Investigation Helpers</h4>

          {displayEvent ? (
            <>
              {/* Hive AI Content Moderation */}
              <HiveAIReport eventTags={displayEvent.tags} />

              {/* AI Detection (Reality Defender multi-provider) */}
              <AIDetectionReport
                eventTags={displayEvent.tags}
                eventId={displayEvent.id}
              />

              {/* AI Summary */}
              <AISummary
                summary={summary.data?.summary}
                riskLevel={summary.data?.riskLevel}
                isLoading={summary.isLoading && !historyIncomplete}
                error={historyIncomplete ? new Error('Account history unavailable') : summary.error as Error | null}
              />
            </>
          ) : context.target?.type === 'pubkey' ? (
            <p className="text-sm text-muted-foreground">
              User report. AI analysis is only available for reported content events.
            </p>
          ) : context.isLoading || isBannedEventLoading ? (
            <p className="text-sm text-muted-foreground">Waiting for content to load...</p>
          ) : (
            <p className="text-sm text-muted-foreground">
              No AI analysis available.
              {context.relayHint
                ? ` The reported content could not be found on our relay or on ${context.relayHint}.`
                : ' The reported content could not be found on our relay. No external relay hint was provided in the report.'}
            </p>
          )}

          <Separator />

          {/* Related Reports: every report naming this account, read in full,
              not just the loaded queue */}
          <RelatedReportsCard pubkey={context.reportedUser.pubkey ?? ''} currentTarget={groupTarget ?? context.target} />

          {/* Section: Technical Details */}
          <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Technical Details</h4>

          {/* Event Metadata - Show IDs and tags for copying */}
          <Card>
            <CardHeader className="py-3">
              <CardTitle className="text-sm flex items-center gap-2">
                <FileCode className="h-4 w-4" />
                Reported Event Details
              </CardTitle>
            </CardHeader>
            <CardContent className="py-0 pb-3 space-y-3">
              {/* Report Event ID */}
              <div className="space-y-1">
                <span className="text-xs font-medium text-muted-foreground">Report Event</span>
                <div className="flex flex-col gap-1">
                  <CopyableId value={report.id} type="note" label="ID:" size="xs" />
                  <CopyableId value={report.pubkey} type="npub" label="Reporter:" size="xs" />
                </div>
              </div>

              {/* Reported Target */}
              {context.target && (
                <div className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    Reported {context.target.type === 'event' ? 'Event' : 'User'}
                  </span>
                  <div className="flex flex-col gap-1">
                    {/* A report's e or p tag can carry no value at all, and the
                        target then has none to show (CopyableId needs a string). */}
                    {typeof context.target.value === 'string' ? (
                      <CopyableId
                        value={context.target.value}
                        type={context.target.type === 'event' ? 'note' : 'npub'}
                        label={context.target.type === 'event' ? 'ID:' : 'npub:'}
                        size="xs"
                      />
                    ) : (
                      <span className="text-xs text-muted-foreground">No id in the report</span>
                    )}
                    {context.reportedUser.pubkey && context.target.type === 'event' && (
                      <CopyableId value={context.reportedUser.pubkey} type="npub" label={accountNamedOnly ? 'Account named in report:' : 'Author:'} size="xs" />
                    )}
                  </div>
                </div>
              )}

              {/* Report Tags */}
              {report.tags.length > 0 && (
                <CopyableTags tags={report.tags} maxTags={8} />
              )}

              {/* Reported Event Tags (if different from report) */}
              {shownEvent && shownEvent.tags.length > 0 && (
                <div className="pt-2 border-t">
                  <span className="text-xs font-medium text-muted-foreground block mb-1">
                    Reported Event Tags
                  </span>
                  <CopyableTags tags={shownEvent.tags} maxTags={8} />
                </div>
              )}
            </CardContent>
          </Card>

          <Separator />


        </div>
      </div>

      {/* Action buttons. Pinned to the bottom when the pane fits; scrolls into
          view with the content above on short viewports. */}
      <div className="border-t bg-background p-4 space-y-3 shrink-0">
            {/* Resolution actions - dismiss or reopen */}
            <div className="flex flex-wrap gap-2">
              {/* Reopen: only when something handled the target since its last
                  reopen, by the decision log or, for a label, by the queue. Not
                  the author's log: it covers a post only while the author is
                  banned, and Reopen is not offered once the queue applies that
                  ban (banKeepsHandled; see reopenMutation for when the queue
                  cannot say). */}
              {canReopen && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      className="border-orange-500 text-orange-600 hover:bg-orange-50"
                      // A list's item is reopened on its address, which is what the queue
                      // groups it by, not on the one version the pane shows.
                      onClick={() => reopenMutation.mutate({
                        target: seriesAddress ? { type: 'address', value: seriesAddress } : context.target,
                        promise: reopenPromise,
                      })}
                      disabled={reopenMutation.isPending}
                    >
                      <History className="h-4 w-4 mr-1" />
                      {reopenMutation.isPending ? 'Reopening...' : 'Reopen'}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    <p>Reopen this report for review. {reopenPromise}</p>
                  </TooltipContent>
                </Tooltip>
              )}
              {/* Dismiss: always available. Logs a "reviewed" decision to resolve the report. */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    className="border-green-500 text-green-600 hover:bg-green-50"
                    onClick={() => setConfirmDismiss(true)}
                    disabled={reviewMutation.isPending}
                  >
                    <CheckCircle className="h-4 w-4 mr-1" />
                    Dismiss Report
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-xs">
                  <p>Dismiss this report. Logs a review decision so it moves out of the pending queue.</p>
                </TooltipContent>
              </Tooltip>
            </div>

            {/* Event & media actions */}
            {!withholdReportedEvent && context.target?.type === 'event' && context.target.value && (
              <EventActions
                eventId={context.target.value}
                onEventRestored={rereadRestoredPost}
                onEventBanned={markBannedEventStale}
                // Deleting the post messages this account that its post was
                // removed, so never the p tag's: that is the reporter's claim.
                pubkey={context.postAuthor || ''}
                mediaHashes={mediaHashes}
                thumbnailHashes={thumbnailHashes}
                mediaHashStatuses={mediaStatus.results}
                // Whatever explains a missing post (a suspension, nothing at
                // all, a cause still unknown), Restore needs a confirmed ban.
                isEventBanned={isEventBannedForActions}
                statusPending={isEventBanForActionsPending}
                hasBlockedMedia={videoIsBlocked}
                hasRestrictedMedia={videoIsRestricted}
                // Not isLoading, which covers only a first load that is fetching. A
                // re-check after an action keeps showing the old status until it
                // answers (isFetching), a first load held back offline has no
                // status at all yet (isPending), and a re-check held back offline
                // shows the old status while neither pending nor fetching (isPaused).
                mediaStatusLoading={mediaStatus.isPending || mediaStatus.isFetching || mediaStatus.isPaused}
                onActionComplete={handleActionComplete}
                // Only a version of the list counts for its item, and that
                // version's Ban Event and Delete Event still do not (listVersion).
                seriesAddress={eventSeriesAddress}
                // The note calls the list a series only when the shown version
                // carries the series marker: the version the buttons act on.
                listVersion={!displayIsVersion || !displayEvent ? undefined : isSeriesList(displayEvent) ? 'series' : 'list'}
              />
            )}

            {/* User actions */}
            {accountNamedOnly && reportedPubkey && (
              <NamedAccountNotice
                key={namedAccountKey}
                pubkey={reportedPubkey}
                name={context.reportedUser.profile?.display_name || context.reportedUser.profile?.name}
                checking={context.accountCheck === 'checking'}
                confirmed={namedAccountConfirmed}
                onConfirm={() => setConfirmedNamedAccount(namedAccountKey)}
                focusActions={() => accountActionsRef.current?.focus()}
              />
            )}
            {context.reportedUser.pubkey && (
              <UserActions
                pubkey={context.reportedUser.pubkey}
                context="report"
                undoOnly={withholdAccountActions}
                groupRef={accountActionsRef}
                reportTarget={{ eventId: targetEventId, selection: selection.current.epoch }}
                reportCategory={ageReviewCategory(report)}
                // Pass null through. `?? undefined` handed UserActions an
                // absent prop, which its default turned into a confirmed
                // "not banned" / "not suspended".
                isBanned={isUserBanned}
                isSuspended={moderationStatus.isUserSuspended}
                statusPending={moderationStatus.isAccountStatusLoading}
                statusStale={moderationStatus.isUserBannedStale || moderationStatus.isUserSuspendedStale}
                onSuspendApplied={handleSuspendApplied}
                onActionComplete={handleActionComplete}
                seriesAddress={accountSeriesAddress}
              />
            )}

            {/* Report-specific actions */}
            <div className="flex flex-wrap gap-2">
              {context.reportedUser.pubkey && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    {/* Withheld rather than unmounted, so a job started from an
                        earlier report on this account is still followed. */}
                    <div className={withholdAccountActions ? 'hidden' : undefined}>
                      <BulkDeleteByKind
                        // An open dialog closes if the account changes.
                        key={context.reportedUser.pubkey}
                        withheld={withholdAccountActions}
                        pubkey={context.reportedUser.pubkey}
                        reportId={report?.id}
                        getModeratorToken={getModeratorToken}
                        isBanned={isUserBanned}
                        isSuspended={moderationStatus.isUserSuspendedFromList}
                        onComplete={() => { markAllBannedEventsStale(); handleActionComplete(); }}
                        seriesAddress={accountSeriesAddress}
                      />
                    </div>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    <p>Delete all events of a specific kind (e.g., all video views) from this user without banning them entirely.</p>
                  </TooltipContent>
                </Tooltip>
              )}

            </div>
        </div>
    </div>
  );
}
