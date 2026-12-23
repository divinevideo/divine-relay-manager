import { useEffect, useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useToast } from '@/hooks/useToast';
import { useAdminApi, type ModeratorApi } from '@/hooks/useAdminApi';
import { useAgeReviewGuardRedirect } from '@/hooks/useAgeReviewGuardRedirect';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { UNDERAGE_REPORT_CATEGORY } from '@/lib/constants';
import { suspendBannedEventReads, useBannedEventApiUrl } from '@/lib/bannedEventKey';
import { markRestored, resetAccountContentReads, runHidingAction, useRestoreEnvironment } from '@/lib/userStatsCache';
import { banFailureToast, banSuccessNote, refreshAfterUnconfirmedBan } from '@/lib/banFeedback';
import { invalidateResolutionState } from '@/lib/queueInvalidation';
import { AUDIT_NOT_RECORDED, withAuditNote } from '@/lib/auditToast';
import { bulkJobLanded, listNotMarkedToast, recordOnSeries, settleBulkWrites, type BulkWrites } from '@/lib/seriesDecision';
import { isTerminal, useBulkModerateJob } from '@/hooks/useBulkModerateJob';
import { useBulkJobNotes } from '@/hooks/useBulkJobNotes';
import { countIssues } from '../../shared/bulk-moderation';
import { formatSuspensionEnd, type SuspensionDuration, type UnbanSuspensionChoice } from '../../shared/suspension';
import type { SuspensionMessage } from '../../shared/suspension-message';
import { ApiError, isSuspensionChanged, type SuspendOutcome } from '@/lib/adminApi';
import { TIMED_SUSPENSIONS_KEY, useTimedSuspension } from '@/hooks/useTimedSuspensions';
import { useChangeSuspensionEnd } from '@/hooks/useChangeSuspensionEnd';
import { ConfirmDialog } from './ConfirmDialog';
import { BulkNotesPanel } from './BulkNotesPanel';
import { SuspensionDurationDialog } from './SuspensionDurationDialog';
import { SuspensionEndLine } from './SuspensionEndLine';
import { UnbanSuspensionDialog } from './UnbanSuspensionDialog';
import { unbanAuditFailedToast, unbanOutcomeToast } from '@/lib/unbanOutcomeToast';
import { useNavigate } from 'react-router-dom';
import { UserX, UserCheck, ShieldAlert, Trash2, Pause, Play, ArrowRight, CalendarClock } from 'lucide-react';

// Approved wording; BulkDeleteByKind keeps its own dialog-specific variant on purpose.
const LOST_TRACK_TITLE = 'Lost track of the bulk action';
const LOST_TRACK_BODY = 'It may still be running on the server. Wait a minute and check again before running it again.';

// One toast for a suspend (the app shows one at a time), most important first:
// a timer record that was not written, then a missing decision row, then plain
// success. Every suspend replaces the record, open-ended ones included, so
// `recorded: false` always matters: with a length, nothing will lift the
// suspension; with no end date, an earlier timer stays and may still lift it.
function suspendToast(outcome: SuspendOutcome, duration: SuspensionDuration | null): { title: string; description?: string } {
  if (!outcome.recorded) {
    return duration !== null
      ? { title: 'User suspended, but the end date was not saved', description: 'Use Change end date to set it.' }
      : {
        title: 'User suspended, but the end date could not be cleared',
        description: 'An earlier end date may still lift this suspension. Check its end date.',
      };
  }
  const done = outcome.endsAt ? `User suspended until ${formatSuspensionEnd(outcome.endsAt)}` : 'User suspended, no end date';
  return outcome.decisionRecorded ? { title: done } : { title: AUDIT_NOT_RECORDED, description: done };
}

// Adds that the note may be missing from the history. It may still have been sent, so this says
// nothing about that. Only the note: the decision row has the other choices in words.
function withNoteNotSaved(base: { title: string; description?: string }): { title: string; description: string } {
  const unsaved = "We couldn't confirm the note was saved in this account's history.";
  if (!base.description) return { ...base, description: unsaved };
  return { ...base, description: `${base.description.replace(/\.$/, '')}. ${unsaved}` };
}

interface UserActionsProps {
  pubkey: string;
  context?: 'report' | 'age-review' | 'users';
  reportCategory?: string;
  /**
   * `null` means the status is not confirmed: its relay list read is still in
   * flight, or did not complete. That is different from a confirmed `false`.
   * Callers without any status omit these entirely and get the `false` default.
   * `statusPending` says which of the two a `null` is.
   */
  isBanned?: boolean | null;
  isSuspended?: boolean | null;
  /**
   * The account's status is being read or re-checked. Before a list first
   * answers, its status is null for the same reason a failed read makes it null,
   * so this is what separates "still checking" from "tried and could not
   * confirm". It also shows the note on its own: the report pane passes it
   * while any check it runs is still out. After a ban, unban, suspend or
   * unsuspend that matters most, because until that check answers the status
   * on screen is from before the action.
   */
  statusPending?: boolean;
  /**
   * A shown ban or suspension is carried over from a copy of the list that is
   * not current: its latest refresh failed, or it has not answered since the
   * latest check asked it to re-read. The matching undo is still offered --
   * that is why it is shown -- but the moderator is told it may no longer be
   * current.
   */
  statusStale?: boolean;
  /** Offer only Unban and Unsuspend: the host hasn't confirmed this is the right account. */
  undoOnly?: boolean;
  /** The actions' group, for a host that moves focus to it. */
  groupRef?: RefObject<HTMLDivElement>;
  reportTarget?: AccountActionTarget['reportTarget'];
  /**
   * Called as soon as a Suspend succeeds on the worker, before any list address
   * write settles, so the report pane can taint cached banned-event reads right
   * away while keeping the post it shows (#445).
   */
  onSuspendApplied?: (target: AccountActionTarget & { apiUrl?: string }) => void;
  onActionComplete?: (change: UserActionChange) => void;
  /**
   * The address of the list this account's report item is about, when the host
   * pane is a list's report item. Every action is then also recorded on the
   * address, so the item leaves the queue whatever was done inside it. Omitted
   * everywhere else.
   */
  seriesAddress?: string;
}

interface AccountActionTarget {
  pubkey: string;
  /** `selection`: which uninterrupted selection of the post the report pane was on (ReportDetail). */
  reportTarget?: { eventId?: string; selection?: number };
}

/**
 * What a finished action changed. `accountStatusChanged`: the action was a ban,
 * unban, suspend or unsuspend; the bulk content actions leave the account's
 * status as it was, and so does a Change end date the worker refused because
 * the account is banned or no longer suspended (sent so the host re-reads the
 * status it shows). Delete All Content also identifies itself so callers can
 * refresh event ban status. `pubkey` is the account the action was taken on and
 * `reportTarget` the report it was taken from, both captured when it started:
 * TanStack hands a pending mutation the latest render's callbacks, so a value
 * read at completion is whatever is on screen by then, not the one acted on.
 */
// Each account action also drops the acted-on account's authored-content
// reads, here rather than in each host so every host gets it (report detail,
// user management, age review): the relay hides a banned or suspended
// account's content, so a count read before the action describes the other
// state (lib/userStatsCache). Suspend and ban reset whatever the call did; a
// reset after a failed call only costs a re-read. Unsuspend opens the restore
// window, and only once the call succeeded: after a failed one the account is
// still hidden, and "just restored" would be wrong. Unban only resets: a ban
// usually purged the posts, so "posts can take a few minutes to reappear"
// would mislead.
export type UserActionChange =
  | { accountStatusChanged: false; action?: 'delete-all' }
  | (AccountActionTarget & {
    accountStatusChanged: true;
    action: 'suspend' | 'unsuspend' | 'ban' | 'unban';
    /** An unban whose outcome confirms the suspension ended too. */
    suspensionEnded?: boolean;
    /** A suspend whose banned-event read tainting was already handled via onSuspendApplied. */
    suspendReadsHandled?: boolean;
  });

// Only the account and report a change reports, not the action's other
// variables (a suspend's duration and message, an unban's choice and version).
const accountOf = ({ pubkey, reportTarget }: AccountActionTarget): AccountActionTarget => ({ pubkey, reportTarget });

export function UserActions({
  pubkey,
  context = 'users',
  reportCategory,
  isBanned = false,
  isSuspended = false,
  statusPending = false,
  statusStale = false,
  undoOnly = false,
  groupRef,
  reportTarget,
  onSuspendApplied,
  onActionComplete,
  seriesAddress,
}: UserActionsProps) {
  const { toast } = useToast();
  const api = useAdminApi();
  const { getModeratorToken } = useCurrentUser();
  const queryClient = useQueryClient();
  const bannedEventApiUrl = useBannedEventApiUrl();
  const restoreEnvironment = useRestoreEnvironment();
  const accountTarget: AccountActionTarget = { pubkey, reportTarget };
  // The api bound to the moderator's login at bulk-job start; a logout/switch
  // during the long job must not retarget its completion audit write (#178).
  const bulkActRef = useRef<ModeratorApi>();
  // The list address the job was started from, for the same reason.
  const bulkSeriesRef = useRef<string>();
  // Per account, its latest finished bulk job inside a list item and whether
  // that job's audit and address writes have settled. Its bulk buttons stay
  // off until they have, or a second job could start and the first one's late
  // toast replace its result. Released only by the job that set it.
  const [bulkWrites, setBulkWrites] = useState<BulkWrites>({});
  // The jobs started from a list item, by the id their enqueue returned. A
  // failed enqueue adds none, so the job still shown from before (a regular
  // report's) is never taken for a list job with writes pending.
  // Ids are never removed: one stays per successful list enqueue until this
  // component unmounts. Each is a fresh job id, so a stale one never matches a
  // later job and cannot affect the buttons; the only cost is a few bytes per
  // enqueue, bounded by the bulk jobs started in one pane session, so pruning
  // is not worth the extra state.
  const listJobIds = useRef(new Set<string>());
  const navigate = useNavigate();

  // An under-16 report must be worked through the Age Review flow, not the
  // generic Suspend/Unsuspend (which would enforce without advancing the case).
  // Exact category only: CSAM/child-safety are a separate, non-reversible path.
  const isUnderageReport = context === 'report' && reportCategory === UNDERAGE_REPORT_CATEGORY;

  // Bulk content actions are hidden in the age-review context (the case screen
  // has its own enforcement controls) and for an underage report (content
  // enforcement runs through the case; the /api/bulk-moderate guard refuses it
  // on an open case regardless). Ban stays as the severe-action escape hatch.
  const showBulkActions = context !== 'age-review' && !isUnderageReport;

  // Shared: the worker refuses suspend/unsuspend/unban on an account under age
  // review. See useAgeReviewGuardRedirect for why this is not copied per site.
  const redirectIfGuarded = useAgeReviewGuardRedirect();

  // Whether this account has an open age-review case, which changes the Ban
  // copy (a ban purges content the review may still need). For an underage
  // report we already know one exists; otherwise look it up. Skipped once
  // banned (no Ban button) and in the age-review context (already on the case).
  // If the lookup errors we read only `data`, so hasActiveAgeCase stays false
  // and the ban falls back to the generic copy — a non-critical enrichment that
  // degrades quietly rather than blocking the action.
  const { data: activeAgeCase } = useQuery({
    queryKey: ['age-review-active-case', pubkey],
    queryFn: () => api.getActiveAgeReviewCase(pubkey),
    enabled: !isBanned && !isUnderageReport && context !== 'age-review',
    staleTime: 30_000,
  });
  const hasActiveAgeCase = isUnderageReport || !!activeAgeCase?.case;

  // Audit logging is a non-critical side effect. It runs in its own caught chain,
  // never awaited by the action, so a slow or
  // hung /api/decisions write can never stall the moderation action or leave the
  // confirm dialog stuck on "Banning…". Inside a list's report item the action
  // does wait for the writes, since the address write is what marks the item
  // handled; each is bounded by the API timeout.
  // The relay action is the source of truth; on failure we surface a
  // non-blocking toast so the moderator knows the decision log lagged, without
  // blocking the action or the dialog close.
  //
  // When the write SUCCEEDS, re-invalidate the decision log. Some actions derive
  // resolved-state ONLY from the D1 decision row (unlike ban/delete, which read
  // live relay state; suspend's row is now written by the worker, before it
  // answers, so suspend refreshes in its own onSuccess), and onActionComplete refetches
  // decisions synchronously in onSuccess — racing this detached write. Without a
  // post-write invalidation the report reads back before the row exists and stays
  // "pending" until a manual refresh. The ['decisions'] prefix covers
  // useDecisionLog's ['decisions', targetId]; the queue's resolved set is the
  // separate ['resolution-state'] projection, refreshed with both report feeds
  // by invalidateResolutionState.
  // A report legitimately stays unresolved when no row was written (the .catch
  // path), which is correct.
  // Audit write, run in its own caught chain, so it never fails the action.
  // `act` is the api bound to the moderator's login when the action started, so
  // a logout or switch mid-request can't retarget it.
  // `failToast` is the warning shown on failure. The app shows one toast at a
  // time, so it carries what the action just showed (a ban's note, an unban's
  // outcome) rather than replacing it.
  // Inside a list's report item (`seriesAddress`), the same action is then
  // recorded on the list's address, after the account write settles whether or
  // not it succeeded: the address write is what moves the item out of the queue,
  // so a failed account audit must not skip it.
  // The queue is refreshed only once the address write has landed, or the
  // refresh would read the item as still open.
  // Inside a list item nothing here shows a toast: it returns the writes, which
  // never reject, resolving to the one warning that stands in for the action's
  // own toast (undefined when both landed). The action shows a single toast and
  // reports done only once they have settled. Outside one it returns undefined
  // and a failure has its toast here, as before.
  type ActionToast = { title: string; description?: string; variant?: 'destructive' };
  const logAudit = (
    act: ModeratorApi,
    params: Parameters<ModeratorApi['logDecision']>[0],
    failToast: ActionToast,
    // What the action itself told the moderator, for a list item that was not
    // marked handled to carry. Where the audit write failed too, `failToast`
    // already carries it, and says so.
    done: ActionToast,
  ): Promise<ActionToast | undefined> | undefined => {
    let warning: ActionToast | undefined;
    // Started from a resolved promise so that even a synchronous throw lands in
    // the handler below rather than failing the action.
    const writes = Promise.resolve().then(() => act.logDecision(params))
      .then(() => true, (e) => {
        console.warn('[UserActions] audit log failed', e);
        if (seriesAddress) warning = failToast;
        else toast(failToast);
        return false;
      })
      .then(async (accountLogged) => {
        let addressRecorded = false;
        if (seriesAddress) {
          await recordOnSeries(
            act,
            seriesAddress,
            { action: params.action, reason: params.reason, reportId: params.reportId },
            {
              onRecorded: () => { addressRecorded = true; },
              onFailed: (e) => {
                console.warn('[UserActions] list audit log failed', e);
                // One toast, saying both where both writes failed.
                warning = listNotMarkedToast(accountLogged ? done : failToast);
              },
            },
          );
        }
        if (accountLogged || addressRecorded) {
          queryClient.invalidateQueries({ queryKey: ['decisions'] });
          invalidateResolutionState(queryClient);
        }
      })
      .catch((e) => console.warn('[UserActions] audit refresh failed', e))
      .then(() => warning);
    return seriesAddress ? writes : undefined;
  };

  // The worker writes the suspend's decision row itself (with the end date it
  // saved) and reports whether it did, so there is no browser audit write here.
  // A worker that predates timed suspensions writes none; the deploy order
  // (worker before frontend) covers that (F15).
  const suspendUserMutation = useMutation({
    // The environment the click happened in, not the one on screen when it lands.
    // The list address and the login, taken with it: onSuccess runs with the
    // latest render's props, which may be another report's by then.
    onMutate: () => ({ bannedEventApiUrl, seriesAddress, act: api.asModerator(getModeratorToken()) }),
    mutationFn: async ({ pubkey: target, duration, message }: AccountActionTarget & {
      duration: SuspensionDuration | null; message?: SuspensionMessage;
    }) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const env = restoreEnvironment; // the environment the action ran in
      return runHidingAction(queryClient, target, env, () => act.suspendPubkey(target, 'Suspended by moderator', duration, message));
    },
    onSuccess: async (outcome, variables, started) => {
      // A banned-event read cached before this Suspend must not show the
      // author's post outside the audited viewer, in any host (#445). Taint
      // immediately when the suspend succeeds — before awaiting any list
      // address write — so navigating to another report while the address
      // write is still in flight cannot render a stale cached banned post.
      // The report pane handles this itself (via onSuspendApplied) so it can
      // keep the post it shows.
      if (context !== 'report') {
        if (started?.bannedEventApiUrl) {
          suspendBannedEventReads(queryClient, started.bannedEventApiUrl, variables.pubkey);
        }
      } else {
        onSuspendApplied?.({ ...accountOf(variables), apiUrl: started?.bannedEventApiUrl });
      }
      // The worker writes the account's own row, so there is no browser audit
      // write to chain onto; inside a list's report item the address write is
      // awaited here (it never rejects), so the item is marked before the host
      // is told the action is done and refreshes.
      let listNotMarked = false;
      if (started?.seriesAddress) {
        await recordOnSeries(
          started.act,
          started.seriesAddress,
          { action: 'suspend_user', reason: 'Suspended by moderator' },
          {
            onRecorded: () => {},
            onFailed: (e) => {
              console.warn('[UserActions] list audit log failed', e);
              listNotMarked = true;
            },
          },
        );
      }
      // Suspend resolution comes only from the decision row, already written.
      queryClient.invalidateQueries({ queryKey: ['decisions'] });
      invalidateResolutionState(queryClient);
      // Reset, not invalidate: a cached answer from before the suspend (no
      // timer, or an old end) must not stand in for the new end if the re-read
      // fails; the line then says the end is unavailable.
      void queryClient.resetQueries({ queryKey: TIMED_SUSPENSIONS_KEY });
      const done = suspendToast(outcome, variables.duration);
      const shown = variables.message?.note !== undefined && outcome.messageRecorded !== true ? withNoteNotSaved(done) : done;
      // One toast shows at a time, so a list item that was not marked handled
      // carries what the suspend showed rather than replacing it.
      toast(listNotMarked ? listNotMarkedToast(shown) : shown);
      onActionComplete?.({
        ...accountOf(variables),
        accountStatusChanged: true,
        action: 'suspend',
        ...(context === 'report' && onSuspendApplied && { suspendReadsHandled: true }),
      });
    },
    onError: (error: Error, { pubkey: target }, started) => {
      // A suspend that errored or timed out may still have applied: one re-read
      // is the cost of guessing wrong the other way (as in age review). In every
      // context, the report pane too, which hears nothing from a failed action
      // and keeps no post for it.
      if (started?.bannedEventApiUrl) suspendBannedEventReads(queryClient, started.bannedEventApiUrl, target);
      if (redirectIfGuarded(error, target)) return;
      toast({ title: 'Failed to suspend user', description: error.message, variant: 'destructive' });
    },
  });

  const unsuspendUserMutation = useMutation({
    mutationFn: async ({ pubkey: target }: AccountActionTarget) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const env = restoreEnvironment; // captured before the call
      await act.unsuspendPubkey(target);
      void markRestored(queryClient, target, env);
      const listWrite = logAudit(act, {
        targetType: 'pubkey',
        targetId: target,
        action: 'unsuspend_user',
        reason: 'Unsuspended by moderator',
      }, { title: AUDIT_NOT_RECORDED }, { title: 'User unsuspended' });
      return { listWrite };
    },
    onSuccess: async ({ listWrite }, target) => {
      // A manual unsuspend also cancels the account's timer. Reset, not
      // invalidate: if the re-read fails, the old end must not stay on screen.
      void queryClient.resetQueries({ queryKey: TIMED_SUSPENSIONS_KEY });
      // Inside a list item, one toast once the writes have settled.
      const warning = listWrite ? await listWrite : undefined;
      toast(warning ?? { title: 'User unsuspended' });
      onActionComplete?.({ ...target, accountStatusChanged: true, action: 'unsuspend' });
    },
    onError: (error: Error, { pubkey: target }) => {
      if (redirectIfGuarded(error, target)) return;
      toast({ title: 'Failed to unsuspend user', description: error.message, variant: 'destructive' });
    },
  });

  const banUserMutation = useMutation({
    mutationFn: async ({ pubkey: target }: AccountActionTarget) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const env = restoreEnvironment; // the environment the action ran in
      const outcome = await runHidingAction(queryClient, target, env, () => act.banPubkey(target, 'Banned by moderator'));
      const listWrite = logAudit(act, {
        targetType: 'pubkey',
        targetId: target,
        action: 'ban_user',
        reason: 'Banned by moderator',
      }, { title: AUDIT_NOT_RECORDED, description: banSuccessNote(outcome) },
      { title: 'User banned from relay', description: banSuccessNote(outcome) });
      return { outcome, listWrite };
    },
    onSuccess: async ({ outcome, listWrite }, target) => {
      // Inside a list item, one toast once the writes have settled.
      const warning = listWrite ? await listWrite : undefined;
      toast(warning ?? { title: 'User banned from relay', description: banSuccessNote(outcome) });
      onActionComplete?.({ ...target, accountStatusChanged: true, action: 'ban' });
    },
    onError: (error: Error) => {
      refreshAfterUnconfirmedBan(error, queryClient);
      toast(banFailureToast(error));
    },
  });

  // The account whose unban prompt is on screen, or null (kept in step below). A refusal
  // is left to the prompt only while it still shows for that account; a closed prompt is
  // unmounted and can't say why nothing happened.
  const unbanPromptFor = useRef<string | null>(null);
  // `choice` is what happens to a timed suspension; with none the body carries
  // no choice and the worker keeps its default (resume). `version` is the timer
  // version the prompt showed, so the worker can refuse a choice made against an
  // older read (null: no timer shown; undefined: nothing to compare).
  const unbanUserMutation = useMutation({
    mutationFn: async ({ pubkey: target, choice, version }: AccountActionTarget & { choice?: UnbanSuspensionChoice; version?: number | null }) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const outcome = choice === undefined ? await act.unbanPubkey(target)
        : version === undefined ? await act.unbanPubkey(target, choice)
          : await act.unbanPubkey(target, choice, version);
      // A ban usually purged the posts, so no restore window: reset only.
      void resetAccountContentReads(queryClient, target);
      // The switch from the cached timers list; false when unknown.
      const toastOpts = { autoLift: timer.autoLift };
      const outcomeToast = unbanOutcomeToast(outcome, toastOpts);
      // The audit warning replaces the outcome toast, so it carries the outcome,
      // and a failure keeps its title and severity (G4).
      const listWrite = logAudit(act, {
        targetType: 'pubkey',
        targetId: target,
        action: 'unban_user',
        reason: 'Unbanned by moderator',
      }, unbanAuditFailedToast(outcome, toastOpts), outcomeToast);
      // The unban ended the suspension too (not when the choice was skipped or the
      // suspension continues): hosts that kept a post from a Suspend drop it.
      return { outcomeToast, suspensionEnded: !outcome.choiceSkipped && outcome.suspension.state === 'ended', listWrite };
    },
    onSuccess: async ({ outcomeToast, suspensionEnded, listWrite }, variables) => {
      // Reset, not invalidate: the unban may have ended or changed the timer,
      // and a failed re-read must not leave the old end on screen as current.
      void queryClient.resetQueries({ queryKey: TIMED_SUSPENSIONS_KEY });
      // Inside a list item, one toast once the writes have settled.
      const warning = listWrite ? await listWrite : undefined;
      toast(warning ?? outcomeToast);
      onActionComplete?.({ ...accountOf(variables), accountStatusChanged: true, action: 'unban', ...(suspensionEnded && { suspensionEnded }) });
    },
    onError: async (error: Error, { pubkey: target }) => {
      if (redirectIfGuarded(error, target)) return;
      // The timer moved since the prompt read it and nothing was done: read it again, and
      // the prompt, if still open, says why and asks against the current end.
      // Awaited: the mutation stays pending (Confirm disabled) until the re-read settles. A
      // failed re-read shows the end as unavailable, and the next confirm sends no version.
      // A prompt closed before then can say nothing, so the toast below does (still banned).
      if (isSuspensionChanged(error)) {
        await queryClient.invalidateQueries({ queryKey: TIMED_SUSPENSIONS_KEY });
        if (unbanPromptFor.current === target) return;
      }
      toast({ title: 'Failed to unban user', description: error.message, variant: 'destructive' });
    },
  });

  // Bulk actions are async jobs: enqueue returns a jobId immediately, then the
  // hook polls until the queue consumer finishes and reports the outcome.
  const bulkJob = useBulkModerateJob({
    pubkey,
    onComplete: async (job) => {
      const partial = job.status === 'failed' || job.failures.length > 0;
      // Files the worker left alone because a decision it must not override was
      // already in place (#291). Absent from a worker that predates the count.
      // Delete All deletes restricted files, so it only leaves blocked and deleted ones.
      const leftAlone = job.mediaSkipped
        ? `${job.mediaSkipped} file(s) left as they were (already ${job.action === 'delete-all' ? 'blocked or deleted' : 'restricted, blocked or deleted'}).`
        : undefined;
      // The job's problems and files to check are listed in the panel below the
      // buttons, which stays until dismissed (#299); the toast only points to
      // it. countIssues: a "+N more" marker stands for N failures, not one.
      const listed = [
        job.failures.length ? `${countIssues(job.failures)} problem(s)` : null,
        job.noteCount ? `${job.noteCount} file(s) to check` : null,
      ].filter(Boolean);
      const pointer = listed.length ? `${listed.join(' and ')} are listed below.` : undefined;
      let bulkToast: { title: string; description?: string; variant?: 'destructive' };
      if (partial) {
        const counts = `${job.mediaProcessed} media across ${job.eventsProcessed} events.`;
        const detail = [counts, job.failures.length ? null : 'The job did not complete cleanly.', pointer, leftAlone]
          .filter(Boolean).join(' ');
        // A failed job did not finish: its panel says it stopped, and so does this.
        const ending = job.status === 'failed' ? 'stopped before it finished' : 'finished with issues';
        bulkToast = {
          title: `Bulk ${job.action === 'delete-all' ? 'delete' : 'age-restrict'} ${ending}`,
          description: detail,
          variant: 'destructive',
        };
      } else {
        const verb = job.action === 'delete-all' ? 'Deleted' : 'Age-restricted';
        const extra = [pointer, leftAlone].filter(Boolean).join(' ') || undefined;
        bulkToast = { title: `${verb} ${job.mediaProcessed} media file(s) across ${job.eventsProcessed} events`, description: extra };
      }
      // Non-critical audit log; never fails the action. Attribute to the
      // login taken at job START (not now), so a mid-job logout/switch can't
      // retarget it. With no start on record, the write carries no login rather
      // than whoever is signed in now: unattributed, or refused (and only
      // warned about below) once REQUIRE_MODERATOR_LOGIN is on.
      const act = bulkActRef.current ?? api.asModerator(undefined);
      const listAddress = bulkSeriesRef.current;
      const bulkAction = job.action === 'delete-all' ? 'bulk_delete' : 'bulk_age_restrict';
      const bulkReason = `Bulk ${job.action}: ${job.mediaProcessed} media file(s)`;
      // Outside a list item the toast shows now and the writes run on their own.
      // Inside one, the toast and done wait for them: one toast, carrying what
      // failed, and the host refreshes once the item is marked.
      if (listAddress) setBulkWrites((w) => ({ ...w, [job.pubkey]: { jobId: job.jobId, settled: false } }));
      else toast(bulkToast);
      let accountLogged = true;
      let listNotMarked = false;
      const writes = Promise.resolve()
        .then(() => act.logDecision({ targetType: 'pubkey', targetId: pubkey, action: bulkAction, reason: bulkReason }))
        .then(() => {
          queryClient.invalidateQueries({ queryKey: ['decisions', job.pubkey], exact: true });
        }, (e) => {
          console.warn('[UserActions] bulk audit log failed', e);
          accountLogged = false;
        })
        .then(async () => {
          // Inside a list's report item, then on the list's address, after the
          // account write settles. The queue is refreshed only once it lands.
          // A job whose every write failed marks nothing handled; one that
          // changed anything, or found files already in that state, did act
          // (bulkJobLanded).
          if (!listAddress || !bulkJobLanded(job)) return;
          await recordOnSeries(act, listAddress, { action: bulkAction, reason: bulkReason }, {
            onRecorded: () => {
              queryClient.invalidateQueries({ queryKey: ['decisions'] });
              invalidateResolutionState(queryClient);
            },
            onFailed: (e) => {
              console.warn('[UserActions] list audit log failed', e);
              listNotMarked = true;
            },
          });
        })
        .catch((e) => console.warn('[UserActions] audit refresh failed', e));
      if (listAddress) {
        await writes;
        const shown = accountLogged ? bulkToast : withAuditNote(bulkToast);
        toast(listNotMarked ? listNotMarkedToast(shown) : shown);
        setBulkWrites((w) => settleBulkWrites(w, job.pubkey, job.jobId));
      }
      onActionComplete?.(job.action === 'delete-all'
        ? { accountStatusChanged: false, action: 'delete-all' }
        : { accountStatusChanged: false });
    },
    onError: (error, target) => {
      // A guard-refused enqueue (open age-review case) routes to the case, for
      // the contexts where the buttons still render (Users tab, non-underage
      // report on an account that also has an open case). The case is the one
      // for the account enqueued, which may no longer be the one shown.
      if (redirectIfGuarded(error, target)) return;
      // The enqueue failed, so no job started.
      toast({ title: 'Bulk action failed', description: error.message, variant: 'destructive' });
    },
    // A status poll that gave out is not a failed job: it may still be running.
    onTrackingLost: () => {
      toast({ title: LOST_TRACK_TITLE, description: LOST_TRACK_BODY });
    },
  });

  const changeEnd = useChangeSuspensionEnd();
  // A draft belongs to one account and environment, including when another tab
  // switches environments. Keep the mode during the close animation.
  const dialogTarget = JSON.stringify([restoreEnvironment, bannedEventApiUrl, pubkey]);
  const [durationDialog, setDurationDialog] = useState<{
    mode: 'suspend' | 'change'; target: string; opening: number; open: boolean;
  }>();
  const dialogTargetChanged = durationDialog?.target !== dialogTarget;
  if (durationDialog?.open && dialogTargetChanged) {
    setDurationDialog({ ...durationDialog, open: false });
  }
  const dialogMode = durationDialog?.mode ?? 'suspend';
  const durationDialogOpen = durationDialog?.open === true && !dialogTargetChanged;
  const openDurationDialog = (mode: 'suspend' | 'change') => {
    setDurationDialog(current => ({ mode, target: dialogTarget, opening: (current?.opening ?? 0) + 1, open: true }));
  };
  // The end-time line and Change end date show only for a confirmed suspension
  // (St7), and the timer read runs only then: null (unconfirmed) shows neither.
  const confirmedSuspended = isSuspended === true && !isBanned && !isUnderageReport;
  // Unban asks what happens to the suspension unless the account is confirmed
  // not suspended (St7): an unconfirmed status (null) asks, failing toward asking.
  const unbanAsks = isSuspended !== false;
  const suspendDialogOpen = dialogMode === 'suspend' && durationDialogOpen;
  // The timer is also read for a banned account that may be suspended, so the
  // unban prompt can name its end, and for the suspend dialog, which says when
  // automatic lifting is off.
  const timer = useTimedSuspension(confirmedSuspended || (isBanned && unbanAsks) || suspendDialogOpen ? pubkey : null);
  // Open for one account, like the duration dialog above.
  const [unbanDialogPubkey, setUnbanDialogPubkey] = useState<string | null>(null);
  // The prompt shows only under isBanned (see below), and Unban is disabled while one is
  // pending, so the account identifies the opening. Cleared on unmount, when none shows.
  const unbanPromptShown = isBanned && unbanDialogPubkey === pubkey ? pubkey : null;
  useEffect(() => {
    unbanPromptFor.current = unbanPromptShown;
    return () => { unbanPromptFor.current = null; };
  }, [unbanPromptShown]);
  // An account switch does not fire onOpenChange. Drop the unban target so
  // going back to the first account cannot reopen its abandoned prompt.
  const [targetsFor, setTargetsFor] = useState(pubkey);
  if (targetsFor !== pubkey) {
    setTargetsFor(pubkey);
    setUnbanDialogPubkey(null);
  }
  // Nor may the duration dialog reopen by itself when the actions come back.
  if (undoOnly && durationDialog?.open) setDurationDialog({ ...durationDialog, open: false });

  const anyPending = suspendUserMutation.isPending || unsuspendUserMutation.isPending ||
    banUserMutation.isPending || unbanUserMutation.isPending || changeEnd.isPending || bulkJob.isRunning;
  // Lost tracking keeps only the bulk buttons (and Delete All Content's confirm,
  // which their disabled trigger can't open) off: a second bulk job could start
  // under one that is still going. Ban, Suspend and Unban stay on their usual
  // rule; Ban is the severe-action escape hatch. A finished job's list writes
  // still running keep them off too (bulkWrites), from the render that shows
  // the job finished: that render comes before onComplete records the writes.
  const heldWrites = bulkWrites[pubkey];
  const finishedListJob = !!bulkJob.job && listJobIds.current.has(bulkJob.job.jobId)
    && bulkJob.job.pubkey === pubkey && isTerminal(bulkJob.job.status) ? bulkJob.job : undefined;
  const bulkWritesPending = (!!heldWrites && !heldWrites.settled)
    || (!!finishedListJob && heldWrites?.jobId !== finishedListJob.jobId);
  const bulkBlocked = anyPending || bulkJob.trackingLost || bulkWritesPending;

  // Starts a bulk job with the login and list taken at the click; a list job is
  // recorded by its own id once the enqueue returns one (listJobIds).
  const startBulkJob = async (action: 'age-gate-all' | 'delete-all') => {
    const token = getModeratorToken();
    const address = seriesAddress;
    bulkActRef.current = api.asModerator(token);
    bulkSeriesRef.current = address;
    const { jobId } = await bulkJob.startAsync(action, undefined, token);
    if (address) listJobIds.current.add(jobId);
  };

  // A default-parameter value applies to `undefined`, not to `null`, so a caller
  // that passes an explicit null keeps it and lands here.
  const accountStatusUnconfirmed = isBanned === null || isSuspended === null;
  const showStatusNote = accountStatusUnconfirmed || statusStale || statusPending;

  // The finished job's problems (its stored failures) and notes for a person
  // (#299), until the moderator dismisses them. Only a job of the account
  // shown: the hook detaches from a job when the account changes.
  const notesJob = bulkJob.job && bulkJob.job.pubkey === pubkey && isTerminal(bulkJob.job.status) ? bulkJob.job : undefined;
  const notes = useBulkJobNotes(notesJob);
  const [dismissedNotesJob, setDismissedNotesJob] = useState<string | null>(null);
  const ownRef = useRef<HTMLDivElement>(null);
  const actionsRef = groupRef ?? ownRef;
  const showNotes = notesJob !== undefined && notesJob.jobId !== dismissedNotesJob
    && (notesJob.failures.length > 0 || notes.isLoading || notes.isError || (notes.data?.length ?? 0) > 0);

  // With nothing to undo and nothing to say, the group would be empty.
  const canUndo = isBanned || (isSuspended === true && !isUnderageReport);
  if (undoOnly && !canUndo && !bulkJob.trackingLost && !showStatusNote && !showNotes) return null;

  return (
    <div ref={actionsRef} role="group" aria-label="Account actions" tabIndex={-1} className="flex flex-wrap gap-2 outline-none">
      {bulkJob.trackingLost && (
        <div className="basis-full flex flex-wrap items-center gap-2 rounded-md border p-2 text-xs">
          <span className="font-medium">{LOST_TRACK_TITLE}</span>
          <span className="text-muted-foreground">{LOST_TRACK_BODY}</span>
          <Button variant="outline" size="sm" onClick={bulkJob.checkAgain}>Check again</Button>
        </div>
      )}
      {showStatusNote && (
        <p className="basis-full text-xs text-muted-foreground">
          {statusPending
            ? 'Checking account status'
            : accountStatusUnconfirmed
              ? 'Account status could not be confirmed'
              : 'Account status may be out of date'}
        </p>
      )}
      {isBanned ? (
        <>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="outline" disabled={anyPending}
                onClick={() => (unbanAsks ? setUnbanDialogPubkey(pubkey) : unbanUserMutation.mutate(accountTarget))}>
                <UserCheck className="h-4 w-4 mr-1" />
                {unbanUserMutation.isPending ? 'Unbanning...' : 'Unban User'}
              </Button>
            </TooltipTrigger>
            <TooltipContent><p>Unban this user. They can post new content, but previously purged content is not restored.</p></TooltipContent>
          </Tooltip>
          <UnbanSuspensionDialog
            // Keyed like Ban's: on an account change the old prompt unmounts at
            // once, so its closing animation can't confirm for the new account.
            key={`unban:${pubkey}`}
            open={unbanDialogPubkey === pubkey}
            onOpenChange={(open) => { if (!open) setUnbanDialogPubkey(null); }}
            // A failed refresh over an older copy is unknown here: that copy may
            // predate a suspend, and its "no timer" would default to no end date.
            record={timer.refreshFailed ? undefined : timer.record}
            suspensionConfirmed={isSuspended === true}
            isPending={unbanUserMutation.isPending}
            timersLoading={timer.isLoading}
            autoLift={timer.autoLift}
            undoOnly={undoOnly}
            // The account and report are taken at the click, like every action here.
            onConfirm={async (choice, version) => { await unbanUserMutation.mutateAsync({ ...accountTarget, choice, version }); }}
          />
        </>
      ) : (
        <>
          {/* The underage hand-off comes first (F18): Age Review owns that
              account's suspension, so it gets no end line or Change end date
              here even when it is suspended. */}
          {isUnderageReport ? !undoOnly && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" className="border-blue-500 text-blue-600 hover:bg-blue-50"
                  onClick={() => navigate(`/age-review?pubkey=${encodeURIComponent(pubkey)}`)} disabled={anyPending}>
                  <ArrowRight className="h-4 w-4 mr-1" />
                  Handle in Age Review
                </Button>
              </TooltipTrigger>
              <TooltipContent><p>This account was reported as under 16. Account and content enforcement run through the Age Review flow so the case, content age-restriction, and deadline stay in sync.</p></TooltipContent>
            </Tooltip>
          ) : isSuspended === true ? (
            <>
              <SuspensionEndLine pubkey={pubkey} />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="outline" className="border-green-500 text-green-600 hover:bg-green-50"
                    onClick={() => unsuspendUserMutation.mutate(accountTarget)} disabled={anyPending}>
                    <Play className="h-4 w-4 mr-1" />
                    {unsuspendUserMutation.isPending ? 'Unsuspending...' : 'Unsuspend User'}
                  </Button>
                </TooltipTrigger>
                <TooltipContent><p>Unsuspend this user. Their content will be visible again.</p></TooltipContent>
              </Tooltip>
              {!undoOnly && (
                <Button variant="outline" onClick={() => openDurationDialog('change')} disabled={anyPending}>
                  <CalendarClock className="h-4 w-4 mr-1" />
                  Change end date
                </Button>
              )}
            </>
          ) : !undoOnly && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" className="border-amber-500 text-amber-600 hover:bg-amber-50"
                  onClick={() => openDurationDialog('suspend')} disabled={anyPending}>
                  <Pause className="h-4 w-4 mr-1" />
                  {suspendUserMutation.isPending ? 'Suspending...' : 'Suspend User'}
                </Button>
              </TooltipTrigger>
              <TooltipContent><p>Suspend this user. Hides their content without deleting it. Can be reversed.</p></TooltipContent>
            </Tooltip>
          )}

          <SuspensionDurationDialog
            // Exit animations can keep the previous form mounted after closing.
            key={`${dialogTarget}:${durationDialog?.opening ?? 0}`}
            open={durationDialogOpen}
            onOpenChange={(open) => {
              if (!open) {
                setDurationDialog(current => current && current === durationDialog ? { ...current, open: false } : current);
              }
            }}
            mode={dialogMode}
            // undefined while the timer is unknown, so the dialog states no end it doesn't have.
            currentEndsAt={timer.record === undefined ? undefined : timer.record?.endsAt ?? null}
            // autoLift is also false while the list is unread; a record or null means it has answered.
            endNotTold={timer.record !== undefined && !timer.autoLift}
            // The account the message preview is for (suspend mode only; the dialog decides).
            pubkey={pubkey}
            isPending={dialogMode === 'change' ? changeEnd.isPending : suspendUserMutation.isPending}
            onConfirm={async (duration, message) => {
              // The account and report are taken at the click, like every action here.
              const target = accountTarget;
              if (dialogMode === 'change') {
                if (duration === null) return; // change mode has no "No end date"
                await changeEnd.mutateAsync({ pubkey: target.pubkey, duration, seriesAddress }).catch((error: unknown) => {
                  // The worker found the account banned or no longer suspended,
                  // so the status on screen is out of date: have the host re-read
                  // it, as after any action here. Nothing changed, hence false.
                  if (error instanceof ApiError && (error.code === 'not_suspended' || error.code === 'account_banned')) {
                    onActionComplete?.({ accountStatusChanged: false });
                  }
                  throw error;
                });
              } else {
                await suspendUserMutation.mutateAsync({ ...target, duration, message });
              }
            }}
          />

          {/* Keyed, like Delete All Content's: an open one closes if the account changes. */}
          {!undoOnly && <ConfirmDialog
            key={`ban:${pubkey}`}
            trigger={
              <Button variant="destructive" disabled={anyPending}>
                <UserX className="h-4 w-4 mr-1" />
                Ban User
              </Button>
            }
            title="Ban User"
            summary={hasActiveAgeCase
              ? "This account is under age review. Banning purges all their content across 16+ tables and cannot be fully reversed, which destroys evidence the review may need. Resolve through the Age Review flow unless this is a separate severe violation (e.g. CSAM) that requires an immediate ban."
              : "Permanently ban this user and purge all their content from the relay. This destroys events across 16+ tables and cannot be fully reversed — unbanning allows new posts but does not restore purged content."}
            confirmLabel="Ban User"
            pendingLabel="Banning..."
            onConfirm={async () => { await banUserMutation.mutateAsync(accountTarget); }}
            isPending={banUserMutation.isPending}
          />}
        </>
      )}

      {showBulkActions && !undoOnly && (
        <>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="outline" className="border-orange-500 text-orange-600 hover:bg-orange-50"
                onClick={() => { void startBulkJob('age-gate-all').catch(() => { /* the hook's onError reports it */ }); }} disabled={bulkBlocked}>
                <ShieldAlert className="h-4 w-4 mr-1" />
                {bulkJob.runningAction === 'age-gate-all' ? 'Restricting...' : 'Age Restrict All'}
              </Button>
            </TooltipTrigger>
            <TooltipContent><p>Put all of this user's videos behind the 18+ gate. Undo one video at a time with Remove Restriction.</p></TooltipContent>
          </Tooltip>

          <ConfirmDialog
            key={`delete-all:${pubkey}`}
            trigger={
              <Button variant="destructive" disabled={bulkBlocked}>
                <Trash2 className="h-4 w-4 mr-1" />
                {bulkJob.runningAction === 'delete-all' ? 'Deleting...' : 'Delete All Content'}
              </Button>
            }
            title="Delete All Content"
            summary="This will permanently delete all events and media from this user. This cannot be undone."
            confirmLabel="Confirm Delete"
            pendingLabel="Starting..."
            onConfirm={() => startBulkJob('delete-all')}
            isPending={bulkJob.runningAction === 'delete-all'}
          />
        </>
      )}

      {showNotes && (
        <div className="basis-full">
          <BulkNotesPanel
            pubkey={pubkey}
            origin={{ kind: 'job', status: notesJob.status === 'failed' ? 'failed' : 'done' }}
            failures={notesJob.failures}
            notes={notes.data ?? []}
            notesLoading={notes.isLoading}
            notesError={notes.isError ? (notes.error as Error).message : null}
            onRetry={() => { void notes.refetch(); }}
            onDismiss={() => {
              setDismissedNotesJob(notesJob.jobId);
              // Back to the actions the panel sat under, not the page body.
              actionsRef.current?.focus();
            }}
          />
        </div>
      )}
    </div>
  );
}
