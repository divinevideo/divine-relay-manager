import { useState, useEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { suspendBannedEventReads, useBannedEventApiUrl } from "@/lib/bannedEventKey";
import { markHidden, markRestored, resetAccountContentReads, useRestoreEnvironment } from "@/lib/userStatsCache";
import { useAdminApi } from "@/hooks/useAdminApi";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useAccountStatus } from "@/hooks/useAccountStatus";
import { invalidateAccountStatus } from "@/lib/accountStatusCache";
import { deriveProtectedMinorView } from "@/lib/protectedMinorView";
import { useUserStats } from "@/hooks/useUserStats";
import { AccountTypeIndicator } from "@/components/AccountTypeIndicator";
import { AgeReviewContent } from "@/components/AgeReviewContent";
import { useReportedEvent } from "@/hooks/useReportedEvent";
import { listMembership, useSuspendedPubkeys } from "@/hooks/useRelayBanLists";
import { ApiError, type BulkNote } from "@/lib/adminApi";
import { reconcileCaseIntoList, type AgeReviewListParams } from "@/lib/ageReviewCache";
import { deriveAccountVerdict } from "@/lib/accountVerdict";
import { useToast } from "@/hooks/useToast";
import { DeleteConfirmDialog } from "@/components/DeleteConfirmDialog";
import { UserActions } from "@/components/UserActions";
import { BulkNotesPanel } from "@/components/BulkNotesPanel";
import { countIssues } from "../../shared/bulk-moderation";
import { useAgeReviewBulkNotes } from "@/hooks/useBulkJobNotes";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Clock,
  Play,
  Pause,
  CheckCircle,
  XCircle,
  AlertTriangle,
  Loader2,
  ExternalLink,
  ShieldCheck,
  EyeOff,
  MessageSquareLock,
  KeyRound,
} from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { CopyableId } from "@/components/CopyableId";
import { UserIdentifier } from "@/components/UserIdentifier";
import {
  AGE_BANDS,
  TERMINAL_STATES,
  getDaysRemaining,
  isAccountRestrictedAgeReviewState,
  type AgeReviewCase,
  type AgeReviewState,
  type AgeBand,
  type ClearResolution,
} from "../../shared/age-review";

const STATE_LABELS: Record<AgeReviewState, string> = {
  open_reported: "Open — Reported",
  under_moderator_review: "Under Moderator Review",
  restricted_pending_user_response: "Restricted — Pending User Response",
  restricted_pending_parental_consent: "Restricted — Pending Parental Consent (Greenlight retired)",
  restricted_pending_support_email: "Restricted — Pending Support Email",
  submitted_for_review: "Submitted for Review",
  needs_follow_up: "Needs Follow-up",
  cleared: "Cleared",
  denied_closed: "Denied — Closed",
};

const CLEAR_RESOLUTION_LABELS: Record<ClearResolution, string> = {
  approved_minor: 'Approved minor',
  // Names the action, not the person: the account may be a 16-17 year old, or
  // already an approved minor whose protections this Clear leaves on.
  not_minor: 'Cleared without approval',
};

const BAND_LABELS: Record<AgeBand, string> = {
  under_13: "Under 13",
  age_13_15: "Age 13–15",
  age_16_plus_claimed: "16+ (Claimed)",
};

function getRestrictionStateForBand(band: AgeBand): AgeReviewState {
  switch (band) {
    case 'under_13':
    case 'age_16_plus_claimed':
      return 'restricted_pending_support_email';
    case 'age_13_15':
      return 'restricted_pending_user_response';
  }
}

function stateColor(state: AgeReviewState): string {
  if (state === 'cleared') return 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400';
  if (state === 'denied_closed') return 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400';
  if (state.startsWith('restricted_')) return 'bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-400';
  if (state === 'needs_follow_up') return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-400';
  return 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400';
}

function bandColor(band: AgeBand): string {
  if (band === 'under_13') return 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400';
  if (band === 'age_13_15') return 'bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-400';
  return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-400';
}

interface Props {
  caseData: AgeReviewCase;
}

// The worker records an approval only for a lowercase 64-char hex pubkey (HEX_64 in
// worker/src/keycast-client.ts). A case opened before #313 stored the report's p
// tag verbatim, so a mixed-case pubkey is possible there and could never be
// approved; cases are opened in lowercase now.
const APPROVABLE_PUBKEY = /^[0-9a-f]{64}$/;

// After a step that left results (#299): where to find them.
function resultsPointer(problems: number, files: number): string | null {
  const parts = [problems ? `${problems} problem(s)` : null, files ? `${files} file(s) to check` : null].filter(Boolean);
  return parts.length ? `${parts.join(' and ')} are listed at the top of this case.` : null;
}

const ENFORCEMENT_STATES: AgeReviewState[] = [
  'restricted_pending_user_response',
  'restricted_pending_parental_consent',
  'restricted_pending_support_email',
  'cleared',
  'denied_closed',
];

export function AgeReviewDetail({ caseData: c }: Props) {
  const api = useAdminApi();
  const { getModeratorToken } = useCurrentUser();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const bannedEventApiUrl = useBannedEventApiUrl();
  const [resolutionNote, setResolutionNote] = useState(c.resolution_note ?? "");
  const pendingStateRef = useRef<string | undefined>();
  // The bulk leg's problems and notes for a person (#299). The worker keeps
  // each transition's under the case, so they are read back when the case is
  // opened (and after a reload). A transition's own response shows them at
  // once, for the case it came from. Dismissing hides them until the case is
  // opened again or a later transition brings new ones.
  const [freshResults, setFreshResults] = useState<{
    caseId: string; state: AgeReviewState; at: string; notes: BulkNote[]; failures: string[];
  } | null>(null);
  const [notesDismissedFor, setNotesDismissedFor] = useState<string | null>(null);
  const keptNotes = useAgeReviewBulkNotes(c.id);
  const summaryRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setResolutionNote(c.resolution_note ?? "");
  }, [c.id, c.resolution_note]);

  // This detail stays mounted when another case is opened, so opening a case
  // starts it afresh: the kept results (read again) replace a response from
  // an earlier visit, and a dismissed panel shows again.
  useEffect(() => {
    setFreshResults(null);
    setNotesDismissedFor(null);
  }, [c.id]);

  const isTerminal = TERMINAL_STATES.includes(c.state);
  const daysRemaining = getDaysRemaining(c);
  const claimLinkExpired = c.claim_link_expires_at != null && new Date(c.claim_link_expires_at).getTime() < Date.now();

  // The environment an update started in, for the restore window (lib/userStatsCache).
  const restoreEnvironment = useRestoreEnvironment();

  const updateCase = useMutation({
    mutationFn: (updates: Record<string, unknown>) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      pendingStateRef.current = updates.state as string | undefined;
      return act.updateAgeReviewCase(c.id, { ...updates, expected_version: c.version });
    },
    // Capture the mutated case's identity at mutate time: onSuccess/onError
    // fire with the LATEST render's closure, so after a mid-flight case
    // switch a closure-read c would misroute every cache write below
    // (review: wrong case's keys written, the acted-on case left stale)
    onMutate: () => ({ caseId: c.id, casePubkey: c.pubkey, environment: restoreEnvironment, bannedEventApiUrl, priorState: c.state }),
    onSuccess: (data, updates, ctx) => {
      // Keep the per-case entry in step: the hand-off seeds
      // ['age-review-case', id] (30s staleTime), and a terminal action drops
      // the case from the active list, so the detail falls back to that
      // entry — left stale, it shows actionable controls with the old
      // expected_version (review). The PATCH returns the updated row; write
      // it through (keyed from the RESPONSE), or invalidate the mutate-time
      // keys if a response ever omits it.
      if (data.case) {
        const updated = data.case;
        queryClient.setQueryData(['age-review-case', updated.id], { success: true, case: updated });
        // ...and every cached LIST: selectedCase prefers the list row, so a
        // retained pre-action row out-votes both repaired entries while the
        // invalidation refetch is pending — or forever if it fails (review).
        // Reconcile the response row into each list per its filter params;
        // the refetch still supersedes with full server truth when it lands.
        queryClient.getQueriesData<{ success: boolean; cases: AgeReviewCase[] }>({ queryKey: ['age-review-cases'] })
          .forEach(([key, old]) => {
            if (!old?.cases) return;
            const params = (key[1] ?? {}) as AgeReviewListParams;
            const reconciled = reconcileCaseIntoList(params, old.cases, updated);
            // Same-reference result = no change; skip the write so untouched
            // entries keep their invalidation state and timestamps
            if (reconciled !== old.cases) {
              queryClient.setQueryData(key, { ...old, cases: reconciled });
            }
          });
        // ...and the hand-off's lookup key: left stale, re-entering the
        // ?pubkey= hand-off within its cache lifetime re-seeds the per-case
        // entry with the pre-action ACTIVE row, resurrecting the exact hole
        // above. Terminal states have no active case; write that truth. The
        // route matches the pubkey exactly (#313), so the case's own pubkey is
        // the only key that can answer with it.
        queryClient.setQueryData(
          ['age-review-active-case', updated.pubkey],
          { success: true, case: TERMINAL_STATES.includes(updated.state) ? null : updated },
        );
      } else {
        queryClient.invalidateQueries({ queryKey: ['age-review-case', ctx.caseId] });
        queryClient.removeQueries({ queryKey: ['age-review-active-case', ctx.casePubkey] });
      }
      // Invalidate AFTER the cache writes: setQueryData clears isInvalidated
      // and fresh-stamps the entry, so writing after invalidating would
      // suppress refetch-on-mount for every unobserved list cache (review) —
      // this order keeps reconciled data rendering now AND every list due a
      // real refetch.
      queryClient.invalidateQueries({ queryKey: ['age-review-cases'] });
      // The queue's per-state chip counts are derived from a separate query; a
      // moderation action moves a case between states, so refresh them alongside
      // the list or the chips disagree with the list until their 30s interval.
      queryClient.invalidateQueries({ queryKey: ['age-review-counts'] });
      // The transition's own results (#299): its bulk failures and notes, shown
      // at once at the top of this case. The worker keeps them too, so they are
      // read back on reopen (keptNotes).
      const notes = data.enforcement?.bulkNotes ?? [];
      const failures = data.enforcement?.bulkFailures ?? [];
      const resultsState = (data.case?.state ?? pendingStateRef.current) as AgeReviewState | undefined;
      if ((notes.length > 0 || failures.length > 0) && ctx && resultsState) {
        setFreshResults({ caseId: ctx.caseId, state: resultsState, at: new Date().toISOString(), notes, failures });
        setNotesDismissedFor(null);
      }
      const pointer = resultsPointer(countIssues(failures), notes.length);
      // The transition may have kept new notes.
      if (ctx) queryClient.invalidateQueries({ queryKey: ['age-review-bulk-notes', ctx.caseId] });
      const requestedState = pendingStateRef.current as AgeReviewState | undefined;
      // Surface only actual failed enforcement legs. `not_attempted` is valid
      // for transitions where a leg does not apply.
      const enforcement = data.enforcement;
      const failed: string[] = [];
      if (enforcement?.relay === 'failed') failed.push('relay (existing posts and feed)');
      if (enforcement?.bulk === 'failed') failed.push('media and content');
      if (enforcement?.keycast === 'failed') failed.push('Keycast account status');
      if (enforcement?.subjectClear === 'failed') failed.push('protected-minor registry');
      if (enforcement?.keycastMinorClear === 'failed') failed.push('protected-minor account projection');
      if (enforcement?.keycastMinorSet === 'failed') failed.push('protected-minor account flag');
      // An approval is only real once the worker reports it recorded the
      // protected subject. A worker that predates approvals (Pages deployed
      // before it) clears the case and never mentions subjectActivate, so absent
      // counts as not recorded rather than as success. This is the one toast
      // shown, so it also names any other leg that failed. The case is closed
      // and a second approval is refused, so the moderator must escalate.
      if (updates.resolution === 'approved_minor' && enforcement?.subjectActivate !== 'ok') {
        const others = failed.length > 0 ? ` Also did not apply: ${failed.join(', ')}.` : '';
        toast({
          title: 'Protected-minor approval not recorded',
          description: 'The case is closed, but the account was NOT recorded as a protected minor, so it is restored without minor protections. Escalate now; it cannot be re-approved from this case.' + others + (pointer ? ` ${pointer}` : ''),
          variant: 'destructive',
        });
        return;
      }
      if (requestedState && ENFORCEMENT_STATES.includes(requestedState)) {
        // keycast refuses to flag a row with no login credentials until the account
        // is claimed, and the worker retries it hourly, so that toast says the
        // flag applies once the account is claimed: a bare "retried
        // automatically" would not say what the moderator is waiting for.
        const unclaimed = enforcement?.keycastMinorSetUnclaimed === true;
        const retryable = unclaimed ? failed.filter((leg) => leg !== 'protected-minor account flag') : failed;
        // Only the protected-minor steps have a retry: the deadline cron
        // retries the protected-subject clear and the Keycast projection (the
        // minor flag's clear and set). Nothing retries the relay, media or
        // Keycast status steps, so say so rather than promise one.
        const minorClearFailed = enforcement?.subjectClear === 'failed' || enforcement?.keycastMinorClear === 'failed';
        const otherStepFailed = enforcement?.relay === 'failed' || enforcement?.bulk === 'failed' || enforcement?.keycast === 'failed';
        const retryWords = (minorStepFailed: boolean) => (!minorStepFailed
          ? 'These steps are not retried automatically; escalate if they still need to apply.'
          : otherStepFailed
            ? 'The protected-minor steps are retried automatically; the other steps are not, so escalate if they still need to apply.'
            : 'The protected-minor steps are retried automatically.');
        if (unclaimed) {
          // One toast: the store keeps only the newest, so a second toast for the
          // other failed legs would evict this refusal. The minor flag's own
          // retry is said above; `others` are the remaining steps.
          const others = data.enforcementComplete === false && retryable.length > 0
            ? ` Also did not apply: ${retryable.join(', ')}. ${retryWords(minorClearFailed)}`
            : '';
          toast({
            title: 'Approved, but keycast refused the minor flag',
            description: 'Recorded as a protected minor, so future under-16 reports clear automatically. Keycast refused the minor flag because this account has no login credentials, so the app protections and key-export block do not apply yet. The flag is retried automatically and applies once the account is claimed.' + others + (pointer ? ` ${pointer}` : ''),
            variant: 'destructive',
          });
        } else if (data.enforcementComplete === false) {
          toast({
            title: 'Enforcement incomplete',
            description: [
              `Case updated, but these did not apply: ${retryable.join(', ') || 'one or more enforcement steps'}.`,
              retryWords(minorClearFailed || enforcement?.keycastMinorSet === 'failed'),
              pointer,
            ].filter(Boolean).join(' '),
            variant: 'destructive',
          });
        } else if (enforcement?.keycast === 'not_applicable') {
          // Enforcement is complete, so this is not a failure and must not read
          // as one, but it cannot be silent either. Without it the moderator
          // walks away believing a Keycast account was suspended when the account
          // has no Divine login and never had one (issue #191). "Nothing else"
          // only when the panel has nothing either.
          toast({
            title: 'Case updated',
            description: `The Keycast step was not applicable: this account has no Divine login (self-custody), so there was no Keycast account to change. ${pointer ?? 'Nothing else was left outstanding.'}`,
          });
        } else if (pointer) {
          // The panel opens at the top of the case, which may be out of view.
          toast({ title: 'Case updated', description: pointer });
        }
      }
    },
    // Approve and deny write the protected-minor registry and keycast flag, and
    // every decision can change Keycast status. Settled, not success: a conflict
    // or a lost response can follow a write that did commit. Only this case's
    // account can have changed, and only by a state change: a clock or band edit
    // leaves both statuses and the relay's suspended list alone, unless it lost
    // a version conflict, since the winning write may have been a decision.
    onSettled: async (data, error, updates, ctx) => {
      if (!ctx) return;
      const conflict = error instanceof ApiError && error.code === 'version_conflict';
      if (updates.state === undefined && !conflict) return;
      void invalidateAccountStatus(queryClient, ctx.casePubkey);
      // The viewer uses the relay's suspended list (#437). A deny can also
      // ban the account and run Delete All Content, even if the response is lost.
      const relayLists = [['suspended-pubkeys']];
      if (updates.state === 'denied_closed') {
        relayLists.push(['banned-pubkeys'], ['banned-events']);
      }
      // Cancel pre-decision reads first. React Query would otherwise reuse a
      // pending read on a cold cache, leaving Reports waiting until its poll.
      const listFilters = relayLists.map((queryKey) => ({ queryKey, exact: true }));
      await Promise.all(listFilters.map((filter) => queryClient.cancelQueries(filter)));
      for (const filter of listFilters) {
        void queryClient.invalidateQueries(filter);
      }
      const subject = ctx.casePubkey.toLowerCase();
      // Restrict suspends the account, clear unsuspends it and deny bans it,
      // so the shared authored-content reads describe the other state
      // (lib/userStatsCache). Settled for the same reason as above: the reset
      // is harmless whatever happened. The restore window says the account was
      // just restored, so it opens only for a clear that lifted a suspension:
      // the worker confirmed its relay unsuspend in the response (a rejected
      // update, such as a version conflict before enforcement, has none, and a
      // failed relay leg says so), and the case was in a restricted state when
      // the clear started. The worker calls unsuspendpubkey on every clear, but
      // only entering a restricted state suspends, so a case cleared from
      // review never suspended the account. A case restricted earlier and
      // since moved on (submitted for review, needs follow-up, back to review)
      // is still suspended, but nothing on the case says it was restricted, so
      // that clear opens no window rather than guessing. Another leg failing
      // does not change what the relay shows.
      // A restrict (suspend) or deny (ban) whose suspend or ban applied hides
      // the account again, so it ends a window an earlier restore left open.
      // For a deny that is not the same as its relay leg reporting ok: the
      // worker reports the leg failed when the ban applied but its content
      // purge was not confirmed, with an error starting "Ban applied;"
      // (failUnlessPurgeConfirmed in worker/src/age-review.ts). The response
      // has no structured field for this, so that prefix is the signal; if the
      // worker's wording changes, such a deny falls back to only resetting.
      // The environment is the one the update started in (onMutate).
      const relayOk = data?.enforcement?.relay === 'ok';
      const state = typeof updates.state === 'string' ? updates.state : undefined;
      const restricted = state?.startsWith('restricted_') ?? false;
      // A restriction is a Suspend like any other: a banned-event read cached
      // before it must not show the account's post outside the audited viewer
      // (#445). Whatever the relay leg said: a suspend that failed or timed out
      // may still have applied, and one re-read is the cost of guessing wrong
      // the other way. The environment is the one the update started in.
      if (restricted && ctx.bannedEventApiUrl) suspendBannedEventReads(queryClient, ctx.bannedEventApiUrl, subject);
      const denyBanApplied = state === 'denied_closed' && (relayOk
        || (data?.enforcement?.relay === 'failed' && data.enforcement.relayError?.startsWith('Ban applied;') === true));
      const liftedSuspension = isAccountRestrictedAgeReviewState(ctx.priorState);
      if (state === 'cleared' && relayOk && liftedSuspension) void markRestored(queryClient, subject, ctx.environment);
      else if ((restricted && relayOk) || denyBanApplied) void markHidden(queryClient, subject, ctx.environment);
      else void resetAccountContentReads(queryClient, subject);
    },
    onError: (error, _updates, ctx) => {
      // A concurrent writer (another moderator, or the deadline cron) changed
      // the case between our read and this write. Reload the current state so
      // the moderator can review it before re-applying; we deliberately do not
      // blindly replay a possibly-stale transition.
      if (error instanceof ApiError && error.code === 'version_conflict') {
        queryClient.invalidateQueries({ queryKey: ['age-review-cases'] });
        queryClient.invalidateQueries({ queryKey: ['age-review-counts'] });
        // Mutate-time identity (ctx), not the render closure: a mid-flight
        // case switch must reload the case that conflicted
        queryClient.invalidateQueries({ queryKey: ['age-review-case', ctx?.caseId] });
        // Remove (not invalidate) the lookup entry: the hand-off effect seeds
        // synchronously from cached data before any refetch could land
        queryClient.removeQueries({ queryKey: ['age-review-active-case', ctx?.casePubkey] });
        toast({
          title: 'Case changed since you opened it',
          description: 'Another moderator or an automated deadline action modified this case. Reloaded the latest state; review it and re-apply if still needed.',
          variant: 'destructive',
        });
      }
      // Other errors surface inline via updateCase.isError below.
    },
  });

  const { data: ageReviewConfig } = useQuery({
    queryKey: ['age-review-config'],
    queryFn: () => api.getAgeReviewConfig(),
  });

  // Protected-minor status from keycast (verified_minor) and the D1 registry
  // (protected_minor). Best-effort: a keycast blip resolves to success:false, and
  // without a registry answer we show status unavailable.
  // Normalized once here: a case opened before #313 stored the pubkey verbatim
  // from the report's untrusted `p` tag, while relays and the worker both
  // require lowercase hex. Passing it raw makes a mixed-case tag look like an
  // account with no content and no available enforcement.
  const subjectPubkey = c.pubkey.toLowerCase();
  const { data: accountStatus, isError: accountStatusFailed, isLoading: accountStatusLoading, refetch: refetchAccountStatus } = useAccountStatus(subjectPubkey);
  const { data: userStats, isError: userStatsFailed, isFetching: userStatsFetching, refetch: refetchUserStats } = useUserStats(subjectPubkey);
  // isFetching, not isLoading: isLoading stays false while an errored query
  // refetches, so a Retry click would leave the error copy on screen with no
  // sign anything happened.
  const { data: reportedEvent, isFetching: reportedEventFetching, isError: reportedEventFailed, refetch: refetchReported } = useReportedEvent(c.report_id ?? undefined, subjectPubkey);
  // Whether the relay's suspended list holds the subject: what the viewer
  // endpoints serve from, and what report detail and the user cards gate their
  // viewer on (Matt, 2026-11-11). The same shared query and the same reading of
  // it: a listing kept from a copy whose refresh failed still counts, absence is
  // confirmed only by a read that succeeded, and an unanswered list is unknown.
  // Keycast's status keeps everything else on this screen.
  const suspendedPubkeys = useSuspendedPubkeys();
  const relaySuspended = listMembership(
    suspendedPubkeys,
    entry => typeof entry.pubkey === "string" && entry.pubkey.toLowerCase() === subjectPubkey,
  );
  // Content presence is trustworthy only once the relay read resolves without
  // error; a failed/in-flight read must not read as "no content" (would
  // under-state available enforcement).
  // A truncated relay read leaves userStats defined with isError false and a
  // zero count, which would read as "this account has no content" and render the
  // content-enforcement legs as n/a, under-stating what a moderator can do.
  const contentPresenceKnown =
    userStats !== undefined &&
    !userStatsFailed &&
    !userStats.authoredContentIncomplete;
  const accountVerdict = deriveAccountVerdict({
    accountStatus,
    accountStatusError: accountStatusFailed,
    postCount: userStats?.postCount,
    contentPresenceKnown,
    ticketLinked: !!c.zendesk_ticket_id,
  });
  // keycast's verified_minor plus the D1 registry (#192): the registry is the only
  // signal for an approved minor who holds their own key.
  const protectedMinor = deriveProtectedMinorView({ accountStatus, accountType: accountVerdict.accountType });
  const protectedMinorStatusUnavailable = !accountStatusLoading && protectedMinor.statusUnavailable;
  const verifiedMinorAtDate = accountStatus?.verified_minor_at
    ? new Date(accountStatus.verified_minor_at)
    : null;
  const verifiedMinorAtLabel =
    verifiedMinorAtDate && !Number.isNaN(verifiedMinorAtDate.getTime())
      ? // UTC so every moderator sees the same approval date regardless of their
        // local timezone (a near-midnight-UTC timestamp would otherwise shift a day).
        verifiedMinorAtDate.toLocaleDateString(undefined, { timeZone: 'UTC' })
      : null;

  // The results to show: this visit's transition, else what the case kept
  // from its latest step that kept any (labelled with that step, not the
  // case's current state). Dismissing is not stored: they show again on
  // reopen, with restored files marked Restored. A file is restored for good
  // once marked (the mark is per file), so the kept results' restoredAt wins
  // over the transition response, which was read before any Restore.
  const fresh = freshResults && freshResults.caseId === c.id ? freshResults : null;
  const kept = keptNotes.data && (keptNotes.data.notes.length > 0 || keptNotes.data.failures.length > 0) ? keptNotes.data : null;
  const restoredAt = new Map((keptNotes.data?.notes ?? []).flatMap((note) => (
    note.kind === 'still-hidden' && note.restoredAt ? [[note.sha256, note.restoredAt] as const] : []
  )));
  const shown = fresh
    ? {
      state: fresh.state,
      at: fresh.at,
      notes: fresh.notes.map((note) => (note.kind === 'still-hidden' && restoredAt.has(note.sha256)
        ? { ...note, restoredAt: restoredAt.get(note.sha256) }
        : note)),
      failures: fresh.failures,
    }
    : kept
      ? { state: kept.state as AgeReviewState, at: kept.keptAt, notes: kept.notes, failures: kept.failures }
      : null;
  const keptReadFailed = !fresh && keptNotes.isError;

  return (
    // The viewport's inner wrapper is display: table by default, which sizes it
    // to its widest line and clips the pane on a narrow window. Block lets
    // long IDs wrap inside it.
    <ScrollArea className="h-full [&_[data-radix-scroll-area-viewport]>div]:!block">
      <div className="space-y-4 p-4">
        {shown && notesDismissedFor !== c.id && (
          // Below md the case opens in a sheet whose close button sits over
          // this pane's top right corner, where the panel's Dismiss is: keep
          // it clear, or a tap meant for Dismiss closes the case.
          <div className="max-md:pr-8">
            <BulkNotesPanel
              pubkey={subjectPubkey}
              origin={{ kind: 'age-review', state: shown.state, at: shown.at }}
              failures={shown.failures}
              notes={shown.notes}
              onDismiss={() => {
                setNotesDismissedFor(c.id);
                summaryRef.current?.focus();
              }}
            />
          </div>
        )}
        {keptReadFailed && (
          <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-red-600">
            <span>Could not check this case for results to look at: {(keptNotes.error as Error).message}</span>
            <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => { void keptNotes.refetch(); }}>
              Try again
            </Button>
          </div>
        )}

        {/* Header */}
        <div ref={summaryRef} role="group" aria-label="Case summary" tabIndex={-1} className="space-y-2 outline-none">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge className={stateColor(c.state)}>{STATE_LABELS[c.state]}</Badge>
            {c.clear_resolution && (
              <Badge variant="outline">{CLEAR_RESOLUTION_LABELS[c.clear_resolution]}</Badge>
            )}
            <Badge className={bandColor(c.suspected_age_band)}>{BAND_LABELS[c.suspected_age_band]}</Badge>
            {c.clock_paused ? (
              <Badge variant="outline" className="gap-1">
                <Pause className="h-3 w-3" /> Clock Paused
              </Badge>
            ) : null}
            {protectedMinor.protected ? (
              <>
                <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">
                  Approved protected minor (13-15)
                </Badge>
                {protectedMinor.note ? (
                  <span className="text-xs text-muted-foreground">{protectedMinor.note}</span>
                ) : null}
                {verifiedMinorAtLabel ? (
                  <span className="text-xs text-muted-foreground">
                    approved {verifiedMinorAtLabel}
                  </span>
                ) : null}
              </>
            ) : protectedMinorStatusUnavailable ? (
              // Couldn't determine (keycast down/misconfig, or no registry
              // answer): don't let a blip read the same as a confirmed non-minor;
              // keep the safety signal. Self-custody (not_found) is definitive
              // for keycast but not for protection, which only the registry
              // knows for those accounts, so it is unavailable without one.
              <span className="text-xs text-muted-foreground">
                protected-minor status unavailable
              </span>
            ) : null}
          </div>

          <AccountTypeIndicator
            accountStatus={accountStatus}
            accountStatusLoading={accountStatusLoading}
            accountStatusError={accountStatusFailed}
            postCount={userStats?.postCount}
            contentPresenceKnown={contentPresenceKnown}
            ticketLinked={!!c.zendesk_ticket_id}
          />

          <AgeReviewContent
            postCount={userStats?.postCount}
            contentLoading={userStatsFetching}
            contentError={userStatsFailed}
            contentIncomplete={userStats?.authoredContentIncomplete}
            accountStatus={accountStatus}
            accountStatusFailed={accountStatusFailed}
            recentPosts={userStats?.recentPosts ?? []}
            onRetry={() => { void refetchUserStats(); void refetchAccountStatus(); }}
            reportedEvent={reportedEvent}
            // Loading only while there is no settled answer, or the answer on
            // screen is the error a Retry is replacing. A background refetch
            // (focus after staleTime) keeps the answer: under a missing target
            // sits the suspended-content viewer, and swapping in "Loading"
            // would close it, so reopening writes one more audit row.
            reportedEventLoading={reportedEventFetching && (!reportedEvent || reportedEventFailed)}
            reportedEventError={reportedEventFailed}
            onRetryReported={() => { void refetchReported(); }}
            hasReportId={!!c.report_id}
            subjectPubkey={subjectPubkey}
            relaySuspended={relaySuspended}
          />

          {/* Protections that apply to an approved protected minor (#143).
              POLICY-DERIVED from verified_minor: these are client-enforced
              (the relay can't attribute NIP-17 DMs, and the content lock is
              in-app), so there is no per-device signal to observe. We state
              what policy applies and who enforces it — never "confirmed on
              their device", which would be false assurance. */}
          {accountStatus?.verified_minor ? (
            <div className="rounded-md border p-2.5 space-y-2 text-xs">
              {/* Shipped protections only. A row under this heading is read as
                  protecting the teen TODAY, so nothing rollout-only may live
                  here regardless of caveats — the heading's claim wins. */}
              <div className="space-y-1.5">
                <h4 className="flex items-center gap-1.5 font-medium">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                  Protections that apply to this account
                </h4>
                <div className="flex items-start gap-1.5 text-muted-foreground">
                  <EyeOff className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                  <span>
                    Adult content lock: adult content is hidden and the 18+ visibility toggle is disabled, so they cannot re-enable it.
                  </span>
                </div>
                {/* Released in mobile 1.0.16 (divinevideo/support-trust-safety#176). */}
                <div className="flex items-start gap-1.5 text-muted-foreground">
                  <MessageSquareLock className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                  <span>
                    DM restriction: DMs limited to the pinned official accounts, Divine HQ (_@divinehq.divine.video) and Divine Moderation (moderation@divine.video); everything else is blocked on send and hidden on receive.
                  </span>
                </div>
                <div className="flex items-start gap-1.5 text-muted-foreground">
                  <KeyRound className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                  <span>
                    Key export blocked: Divine login will not export or change this account's key.
                  </span>
                </div>
                <div className="text-muted-foreground/80">
                  Derived from the approved protected-minor status above; enforced client-side by the Divine apps on supported versions, and key export by keycast. Not confirmed per device.
                </div>
              </div>
            </div>
          ) : null}

          {/* Deadline */}
          {!isTerminal && daysRemaining != null && (
            <div className={`flex items-center gap-1.5 text-sm ${
              daysRemaining <= 2 ? 'text-red-600 font-medium' : 'text-muted-foreground'
            }`}>
              <Clock className="h-3.5 w-3.5" />
              {daysRemaining <= 0
                ? "Deadline expired"
                : `${Math.ceil(daysRemaining)} day${Math.ceil(daysRemaining) !== 1 ? 's' : ''} remaining`}
            </div>
          )}
        </div>

        <Separator />

        {/* Identity */}
        <div className="space-y-1.5">
          <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Flagged User</h4>
          <UserIdentifier
            pubkey={c.pubkey}
            variant="block"
            showAvatar={true}
            avatarSize="md"
            showCopyButton={false}
            showNip05={true}
            linkToProfile={true}
          />
          <div className="flex flex-wrap items-center gap-2">
            <CopyableId
              value={c.pubkey}
              type="hex"
              size="xs"
              label="Hex pubkey:"
              truncateStart={16}
              truncateEnd={8}
            />
            <a
              href={`/users/${c.pubkey}`}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <ExternalLink className="h-3 w-3" />
              View in Users tab
            </a>
          </div>
          {(c.created_via === 'greenlight_application' || c.greenlight_requested_at) && (
            <p className="text-xs text-muted-foreground">Family requested Greenlight (before it was retired)</p>
          )}
          {c.state === 'restricted_pending_parental_consent' && (
            <p className="text-xs text-muted-foreground">
              Divine Greenlight is retired, so the app can no longer send parental consent for this case.
              {/* The reply webhook finds a case only by its linked ticket, and
                  Zendesk calls it only for a public comment from an end user. */}
              {c.zendesk_ticket_id
                ? ' A public reply from the family on its Zendesk ticket moves it to Submitted for Review. Staff replies and internal notes do not. Otherwise, decide it here.'
                : ' It has no linked Zendesk ticket, so no reply can move it. Decide it here.'}
            </p>
          )}
          {/* A reporter with no report event is a private report: a case it
              opened, or a family's Greenlight case it attached to. */}
          {(c.created_via === 'private_report' || (c.reporter_pubkey && !c.report_id)) && (
            <p className="text-xs text-muted-foreground">
              Private DM report: the reporter named this account in an encrypted message.
              {' '}It is an unverified allegation, and nothing was published.
            </p>
          )}
          {c.reporter_pubkey && (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>Reported by:</span>
              <UserIdentifier
                pubkey={c.reporter_pubkey}
                variant="compact"
                showAvatar={false}
                linkToProfile={false}
                copyOnClick={false}
              />
            </div>
          )}
          {c.parent_contact_email && (
            <div className="text-xs text-muted-foreground">
              {/* A claimed 16+ account holder gives their own address through the
                  same field; only a 13-15 case's address came from a parent. */}
              {c.suspected_age_band === 'age_13_15' ? 'Parent email' : 'Contact email'}:{' '}
              <span className="font-medium">{c.parent_contact_email}</span>
            </div>
          )}
        </div>

        <Separator />

        {/* Timestamps */}
        <div className="grid grid-cols-2 gap-2 text-xs">
          <div>
            <span className="text-muted-foreground">Created:</span>{" "}
            {new Date(c.created_at).toLocaleDateString()}
          </div>
          <div>
            <span className="text-muted-foreground">Updated:</span>{" "}
            {new Date(c.updated_at).toLocaleDateString()}
          </div>
          {c.deadline_at && (
            <div>
              <span className="text-muted-foreground">Deadline:</span>{" "}
              {new Date(c.deadline_at).toLocaleDateString()}
            </div>
          )}
          {c.report_id && (
            <div>
              <span className="text-muted-foreground">Report:</span>{" "}
              <code className="bg-muted px-1 rounded font-mono break-all">{c.report_id}</code>
            </div>
          )}
        </div>

        {!isTerminal && (
          <>
            <Separator />

            {/* Moderator Actions */}
            <div className="space-y-3">
              <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Actions</h4>

              {/* State transitions */}
              <div className="flex flex-wrap gap-2">
                {c.state === 'open_reported' && (
                  <Button
                    size="sm"
                    className="h-7 text-xs"
                    disabled={updateCase.isPending}
                    onClick={() => updateCase.mutate({ state: 'under_moderator_review' })}
                  >
                    <Play className="h-3 w-3 mr-1" />
                    Begin Review
                  </Button>
                )}
                {c.state === 'under_moderator_review' && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={updateCase.isPending}
                    onClick={() => updateCase.mutate({
                      state: getRestrictionStateForBand(c.suspected_age_band),
                    })}
                  >
                    <AlertTriangle className="h-3 w-3 mr-1" />
                    Restrict Account
                  </Button>
                )}
                {c.state === 'submitted_for_review' && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={updateCase.isPending}
                    onClick={() => updateCase.mutate({ state: 'under_moderator_review' })}
                  >
                    Re-review
                  </Button>
                )}

                {/* Clock controls */}
                {!c.clock_paused ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={updateCase.isPending}
                    onClick={() => updateCase.mutate({ clock_paused: true })}
                  >
                    <Pause className="h-3 w-3 mr-1" />
                    Pause Clock
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={updateCase.isPending}
                    onClick={() => updateCase.mutate({ clock_paused: false })}
                  >
                    <Play className="h-3 w-3 mr-1" />
                    Resume Clock
                  </Button>
                )}
              </div>

              {/* Age band change */}
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Age band:</span>
                <Select
                  value={c.suspected_age_band}
                  onValueChange={(val) => updateCase.mutate({ suspected_age_band: val })}
                  disabled={updateCase.isPending}
                >
                  <SelectTrigger className="h-7 w-40 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {AGE_BANDS.map((band) => (
                      <SelectItem key={band} value={band} className="text-xs">
                        {BAND_LABELS[band]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Resolution note */}
              <div className="space-y-1.5">
                <Textarea
                  placeholder="Resolution note..."
                  value={resolutionNote}
                  onChange={(e) => setResolutionNote(e.target.value)}
                  rows={2}
                  className="text-xs"
                />
              </div>

              {/* Terminal actions */}
              {c.suspected_age_band === 'age_13_15' && !APPROVABLE_PUBKEY.test(c.pubkey) && (
                <p className="text-xs text-muted-foreground">
                  This case's pubkey is not lowercase 64-character hex, so it cannot be approved as a protected minor. "Clear without approval" is still available.
                </p>
              )}
              <div className="flex gap-2 pt-1">
                {c.suspected_age_band === 'age_13_15' && APPROVABLE_PUBKEY.test(c.pubkey) && (
                  <ConfirmDialog
                    trigger={
                      <Button
                        size="sm"
                        variant="default"
                        className="h-7 text-xs bg-green-600 hover:bg-green-700"
                        disabled={updateCase.isPending}
                      >
                        <ShieldCheck className="h-3 w-3 mr-1" />
                        Approve as protected minor (13-15)
                      </Button>
                    }
                    title="Approve as a protected minor?"
                    summary={protectedMinor.approveSummary}
                    confirmLabel="Approve"
                    confirmVariant="approve"
                    onConfirm={async () => {
                      try {
                        await updateCase.mutateAsync({
                          state: 'cleared',
                          resolution: 'approved_minor',
                          resolution_note: resolutionNote || undefined,
                        });
                      } catch (error) {
                        // Another writer changed the case: close the confirm so a
                        // replay cannot approve on top of that change. onError has
                        // already reloaded the case and told the moderator. Any
                        // other error keeps the confirm open for a retry.
                        if (error instanceof ApiError && error.code === 'version_conflict') return;
                        // The inline error renders under this confirm's overlay; toast it so
                        // the moderator sees why approval failed before choosing to retry.
                        toast({
                          title: 'Approval failed',
                          description: error instanceof Error ? error.message : String(error),
                          variant: 'destructive',
                        });
                        throw error;
                      }
                    }}
                    isPending={updateCase.isPending}
                  />
                )}
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  disabled={updateCase.isPending}
                  onClick={() => updateCase.mutate({
                    state: 'cleared',
                    resolution: 'not_minor',
                    resolution_note: resolutionNote || undefined,
                  })}
                >
                  <CheckCircle className="h-3 w-3 mr-1" />
                  Clear without approval
                </Button>
                {ageReviewConfig?.auto_delete_on_deny ? (
                  <DeleteConfirmDialog
                    trigger={
                      <Button size="sm" variant="destructive" className="h-7 text-xs" disabled={updateCase.isPending}>
                        <XCircle className="h-3 w-3 mr-1" />
                        Deny &amp; Delete
                      </Button>
                    }
                    title="Deny & Delete Content"
                    summary="Denying this case will permanently delete all events and media for this user. This cannot be undone."
                    onConfirm={async () => {
                      await updateCase.mutateAsync({
                        state: 'denied_closed',
                        resolution_note: resolutionNote || undefined,
                      });
                    }}
                    isPending={updateCase.isPending}
                  />
                ) : (
                  <Button
                    size="sm"
                    variant="destructive"
                    className="h-7 text-xs"
                    disabled={updateCase.isPending}
                    onClick={() => updateCase.mutate({
                      state: 'denied_closed',
                      resolution_note: resolutionNote || undefined,
                    })}
                  >
                    <XCircle className="h-3 w-3 mr-1" />
                    Deny &amp; Close
                  </Button>
                )}
              </div>
              {protectedMinor.protected && (
                <p className="text-xs text-muted-foreground">
                  Already an approved protected minor. "Clear without approval" closes this case and keeps protections on; Deny bans the account and lifts its protections.
                </p>
              )}

              {updateCase.isPending && (
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Updating...
                </div>
              )}
              {updateCase.isError && !(updateCase.error instanceof ApiError && updateCase.error.code === 'version_conflict') && (
                <div className="text-xs text-red-600">
                  Failed to update: {(updateCase.error as Error).message}
                </div>
              )}
            </div>
          </>
        )}

        {isTerminal && c.resolution_note && (
          <>
            <Separator />
            <div className="space-y-1">
              <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Resolution</h4>
              {c.created_via === 'minor_onboarding' && (
                <Badge className="bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-400 text-[10px]">
                  Minor Onboarding
                </Badge>
              )}
              {c.created_via === 'minor_onboarding' && c.claim_link_url && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-muted-foreground">Claim Link</span>
                    {claimLinkExpired && (
                      <Badge className="bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400 text-[10px] gap-1">
                        <AlertTriangle className="h-3 w-3" />
                        Expired
                      </Badge>
                    )}
                  </div>
                  <CopyableId value={c.claim_link_url} type="url" size="xs" truncateStart={32} truncateEnd={12} />
                  <div className="text-xs text-muted-foreground">
                    Expires: {c.claim_link_expires_at ? new Date(c.claim_link_expires_at).toLocaleDateString() : 'N/A'}
                  </div>
                </div>
              )}
              {c.resolution_note.startsWith('Auto-cleared:') && (
                <Badge className="bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400 text-[10px]">
                  Auto-cleared
                </Badge>
              )}
              <p className="text-sm">{c.resolution_note}</p>
            </div>
          </>
        )}

        {isTerminal && c.state === 'denied_closed' && !ageReviewConfig?.auto_delete_on_deny && (
          <div className="border-t pt-4 mt-4">
            <p className="text-xs text-muted-foreground mb-2">Auto-delete is disabled. You can manually delete content:</p>
            <UserActions
              // Normalized, like the reads above: the worker forwards this
              // verbatim to the relay, which keys on lowercase hex, so a
              // mixed-case `p` tag would enforce against nothing while
              // reporting success.
              pubkey={subjectPubkey}
              context="age-review"
              onActionComplete={() => {
                queryClient.invalidateQueries({ queryKey: ['age-review-cases'] });
                queryClient.invalidateQueries({ queryKey: ['age-review-counts'] });
              }}
            />
          </div>
        )}

      </div>
    </ScrollArea>
  );
}
