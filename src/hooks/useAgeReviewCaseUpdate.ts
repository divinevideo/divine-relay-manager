// ABOUTME: The moderator's age-review case update: sends the change with the case version, then keeps
// ABOUTME: every cached view of the case and account in step and tells the moderator what applied.

import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { suspendBannedEventReads, useBannedEventApiUrl } from "@/lib/bannedEventKey";
import { markHidden, markRestored, resetAccountContentReads, useRestoreEnvironment } from "@/lib/userStatsCache";
import { useAdminApi } from "@/hooks/useAdminApi";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useToast } from "@/hooks/useToast";
import { invalidateAccountStatus } from "@/lib/accountStatusCache";
import { noteAccountAction } from "@/lib/accountNoticeRefresh";
import { invalidateDecisionReads } from "@/lib/queueInvalidation";
import { ApiError, type BulkNote } from "@/lib/adminApi";
import { reconcileCaseIntoList, type AgeReviewListParams } from "@/lib/ageReviewCache";
import { countIssues } from "../../shared/bulk-moderation";
import {
  TERMINAL_STATES,
  isAccountRestrictedAgeReviewState,
  type AgeReviewCase,
  type AgeReviewState,
  type CaseNoticeOutcome,
} from "../../shared/age-review";

// After a step that left results (#299): where to find them.
function resultsPointer(problems: number, files: number, where: string): string | null {
  const parts = [problems ? `${problems} problem(s)` : null, files ? `${files} file(s) to check` : null].filter(Boolean);
  return parts.length ? `${parts.join(' and ')} are listed ${where}.` : null;
}

const ENFORCEMENT_STATES: AgeReviewState[] = [
  'restricted_pending_user_response',
  'restricted_pending_parental_consent',
  'restricted_pending_support_email',
  'cleared',
  'denied_closed',
];

/** A transition's bulk results (#299): files left for a person and failure lines. */
export interface AgeReviewTransitionResults {
  caseId: string;
  state: AgeReviewState;
  notes: BulkNote[];
  failures: string[];
}

export interface AgeReviewCaseUpdateOptions {
  /** Called with a transition's bulk results when it has any. */
  onResults?: (results: AgeReviewTransitionResults) => void;
  /** Where the moderator finds those results, ending "are listed <where>." */
  resultsWhere?: string;
}

/**
 * Update an age-review case as the signed-in moderator. `mutate(updates)` sends the
 * updates with `expected_version: c.version`, so a case changed since it was read is
 * refused (409) and reloaded rather than overwritten.
 */
// What the case update toast says about the person's message, by noticeOutcome.
const NOTICE_LINES: Record<CaseNoticeOutcome, string> = {
  sent: 'Message sent to the person.',
  unconfirmed: 'The message to the person was not confirmed; check the account history before contacting them another way.',
  pending: 'The message to the person was still sending. Check the account history for confirmation.',
  skipped: 'No message was sent to the person.',
  unchecked: "No message was sent to the person: the relay could not be read to confirm the account's state.",
};

const BANNED_LOGIN_LINE = 'Their Divine login is banned too, and a banned login cannot decrypt messages: if they sign in only with it, they cannot read this one, so contact them another way if they need to know.';

export function useAgeReviewCaseUpdate(c: AgeReviewCase, opts: AgeReviewCaseUpdateOptions = {}) {
  const api = useAdminApi();
  const { getModeratorToken } = useCurrentUser();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const bannedEventApiUrl = useBannedEventApiUrl();
  const pendingStateRef = useRef<string | undefined>();
  // The environment an update started in, for the restore window (lib/userStatsCache).
  const restoreEnvironment = useRestoreEnvironment();

  return useMutation({
    mutationFn: (updates: Record<string, unknown>) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      pendingStateRef.current = updates.state as string | undefined;
      const deciding = TERMINAL_STATES.includes(updates.state as AgeReviewState);
      return act.updateAgeReviewCase(c.id, {
        ...updates, expected_version: c.version,
        ...(deciding && c.appeal_deadline_at ? { expected_appeal_deadline_at: c.appeal_deadline_at } : {}),
      });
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
        opts.onResults?.({ caseId: ctx.caseId, state: resultsState, notes, failures });
      }
      const pointer = resultsPointer(countIssues(failures), notes.length, opts.resultsWhere ?? 'at the top of this case');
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
      // The message to the person (restricted, restored or banned). Not an enforcement
      // step, so it never makes a toast destructive, but a message that may not
      // have arrived must be said: the moderator would otherwise assume the
      // person knows. A worker that predates it sends no notice, and says nothing.
      // noticeOutcome says what became of it; a worker that predates that field
      // sends only notice, read as sent or unconfirmed.
      const noticeOutcome: CaseNoticeOutcome | undefined = enforcement?.noticeOutcome
        ?? (enforcement?.notice === 'ok' ? 'sent' : enforcement?.notice === 'failed' ? 'unconfirmed' : undefined);
      let noticeLine = noticeOutcome ? NOTICE_LINES[noticeOutcome] : null;
      // A banned Divine login cannot decrypt messages, so a person who signs in
      // only with it cannot read the ban message. keycast 'ok' on a deny means
      // the account has a Divine login and Keycast banned it.
      if (requestedState === 'denied_closed' && enforcement?.keycast === 'ok'
        && (noticeOutcome === 'sent' || noticeOutcome === 'pending' || noticeOutcome === 'unconfirmed')) {
        noticeLine = `${noticeLine} ${BANNED_LOGIN_LINE}`;
      }
      if (updates.undo_appeal && noticeLine) {
        toast({ title: 'Appeal undone', description: noticeLine });
      }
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
          description: 'The case is closed, but the account was NOT recorded as a protected minor, so it is restored without minor protections. Escalate now; it cannot be re-approved from this case.' + others + (pointer ? ` ${pointer}` : '') + (noticeLine ? ` ${noticeLine}` : ''),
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
            description: 'Recorded as a protected minor, so future under-16 reports clear automatically. Keycast refused the minor flag because this account has no login credentials, so the app protections and key-export block do not apply yet. The flag is retried automatically and applies once the account is claimed.' + others + (pointer ? ` ${pointer}` : '') + (noticeLine ? ` ${noticeLine}` : ''),
            variant: 'destructive',
          });
        } else if (data.enforcementComplete === false) {
          toast({
            title: 'Enforcement incomplete',
            description: [
              `Case updated, but these did not apply: ${retryable.join(', ') || 'one or more enforcement steps'}.`,
              retryWords(minorClearFailed || enforcement?.keycastMinorSet === 'failed'),
              pointer,
              noticeLine,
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
            description: [
              'The Keycast step was not applicable: this account has no Divine login (self-custody), so there was no Keycast account to change.',
              pointer ?? (enforcement?.notice === 'failed' ? null : 'Nothing else was left outstanding.'),
              noticeLine,
            ].filter(Boolean).join(' '),
          });
        } else if (pointer) {
          // The panel opens at the top of the case, which may be out of view.
          toast({ title: 'Case updated', description: [pointer, noticeLine].filter(Boolean).join(' ') });
        } else if (noticeLine && requestedState.startsWith('restricted_')) {
          toast({ title: 'Account restricted', description: `Suspended and posts age-restricted. ${noticeLine}` });
        } else if (noticeLine) {
          // A clear or deny messages the person too (restored, banned).
          toast({ title: 'Case updated', description: noticeLine });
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
      if (updates.state === undefined && !conflict) {
        // Undo may send a corrected deadline without changing account status.
        if (updates.undo_appeal) noteAccountAction(ctx.casePubkey);
        return;
      }
      void invalidateAccountStatus(queryClient, ctx.casePubkey);
      // Restrict, clear and deny can each message the person, recorded as the
      // message goes, so an open account history reads again for a while.
      noteAccountAction(ctx.casePubkey);
      // Restrict, clear and deny write a decision row on the account, which
      // answers its under-16 reports in the Reports queue (reportHandling).
      void invalidateDecisionReads(queryClient);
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
}
