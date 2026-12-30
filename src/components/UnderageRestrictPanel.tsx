// ABOUTME: The under-16 report's account action: one Restrict that suspends the account, age-restricts
// ABOUTME: its posts and messages the person through the account's open Age Review case.

import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, Loader2, RefreshCw } from "lucide-react";
import { useAdminApi } from "@/hooks/useAdminApi";
import { useAgeReviewCaseUpdate } from "@/hooks/useAgeReviewCaseUpdate";
import { ApiError } from "@/lib/adminApi";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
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
import {
  DEADLINE_DAYS,
  moderatorDaysRemaining,
  isAccountRestrictedAgeReviewState,
  restrictionStateForBand,
  type AgeBand,
  type AgeReviewCase,
} from "../../shared/age-review";

interface UnderageRestrictPanelProps {
  pubkey: string;
  /** The account's name as the report shows it; falls back to "this account". */
  displayName?: string;
  /** Another account action is running. */
  disabled?: boolean;
  /** The restriction landed: the page re-reads the account's status. */
  onRestricted?: () => void;
}

// A case still waiting on a moderator's decision, so Restrict applies.
const RESTRICTABLE_STATES: readonly AgeReviewCase['state'][] = ['open_reported', 'under_moderator_review'];

export function UnderageRestrictPanel({ pubkey, displayName, disabled = false, onRestricted }: UnderageRestrictPanelProps) {
  const api = useAdminApi();
  const caseHref = `/age-review?pubkey=${encodeURIComponent(pubkey)}`;
  // The same key and freshness UserActions uses for this account's open case.
  const activeCase = useQuery({
    queryKey: ['age-review-active-case', pubkey],
    queryFn: () => api.getActiveAgeReviewCase(pubkey),
    staleTime: 30_000,
  });

  if (activeCase.isPending) {
    return (
      <Button variant="destructive" disabled>
        <Loader2 className="h-4 w-4 mr-1 animate-spin" />
        Checking case…
      </Button>
    );
  }

  if (activeCase.isError) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-red-600">Couldn't load the case</span>
        <Button variant="outline" size="sm" onClick={() => { void activeCase.refetch(); }}>
          <RefreshCw className="h-3 w-3 mr-1" />
          Retry
        </Button>
      </div>
    );
  }

  const c = activeCase.data?.case ?? null;
  if (!c) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">No open age-review case</span>
        <Button variant="outline" size="sm" asChild>
          <Link to={caseHref}>Open Age Review</Link>
        </Button>
      </div>
    );
  }

  const viewCase = (
    <Button variant="outline" asChild>
      <Link to={caseHref}>
        <ArrowRight className="h-4 w-4 mr-1" />
        View case
      </Link>
    </Button>
  );

  if (c.appeal_deadline_at || !RESTRICTABLE_STATES.includes(c.state)) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted-foreground">{caseStatusLine(c)}</span>
        {viewCase}
      </div>
    );
  }

  return (
    <>
      {/* Keyed by case, so a band picked or an error shown for one account's
          case never carries over to the next report's. */}
      <RestrictButton
        key={c.id}
        reviewCase={c}
        accountName={displayName}
        disabled={disabled}
        onSettled={() => { void activeCase.refetch(); }}
        onRestricted={onRestricted}
      />
      {viewCase}
    </>
  );
}

// What a case that is past Restrict is waiting for, with its deadline.
function caseStatusLine(c: AgeReviewCase): string {
  const days = moderatorDaysRemaining(c);
  if (c.appeal_deadline_at) {
    const due = new Date(c.appeal_deadline_at).toLocaleString();
    return days != null && days <= 0
      ? `Appeal overdue · moderator review was due ${due}`
      : `Appealed · moderator review due ${due}`;
  }
  const left = days == null ? null
    : days <= 0 ? 'deadline passed'
    : `${Math.ceil(days)} day${Math.ceil(days) === 1 ? '' : 's'} left${c.clock_paused ? ' (clock paused)' : ''}`;
  if (c.state === 'restricted_pending_parental_consent') {
    const retired = 'Restricted; Greenlight is retired, a moderator needs to decide';
    return !c.clock_paused && left ? `${retired} · ${left}` : retired;
  }
  const status = isAccountRestrictedAgeReviewState(c.state) ? 'Restricted, waiting for the person'
    : c.state === 'submitted_for_review' ? 'The person responded; a moderator needs to review it'
    : c.state === 'needs_follow_up' ? 'Restricted; a moderator needs to follow up'
    : 'Age review open';
  return left ? `${status} · ${left}` : status;
}

interface RestrictButtonProps {
  reviewCase: AgeReviewCase;
  accountName?: string;
  disabled: boolean;
  onSettled: () => void;
  onRestricted?: () => void;
}

// Split out so the case update hook is only used once there is a case to update.
function RestrictButton({ reviewCase, accountName, disabled, onSettled, onRestricted }: RestrictButtonProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  // Starts from the case's own band, so confirming without touching it keeps a
  // band a moderator already set on the case. A claimed 16+ band is the
  // account's own claim, offered only when the case already has it.
  const [band, setBand] = useState<AgeBand>(reviewCase.suspected_age_band);
  const updateCase = useAgeReviewCaseUpdate(reviewCase, { resultsWhere: 'on the case (View case)' });

  const restrict = async () => {
    try {
      await updateCase.mutateAsync({
        state: restrictionStateForBand(band),
        ...(band !== reviewCase.suspected_age_band && { suspected_age_band: band }),
      });
      setOpen(false);
      onRestricted?.();
    } catch (error) {
      // A version conflict has already reloaded the case and told the moderator;
      // close so they read the new state before acting. Any other error stays in
      // the dialog for a retry.
      if (error instanceof ApiError && error.code === 'version_conflict') setOpen(false);
    } finally {
      void queryClient.invalidateQueries({ queryKey: ['age-review-active-case', reviewCase.pubkey] });
      onSettled();
    }
  };

  const name = accountName || 'this account';
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!updateCase.isPending) setOpen(next); }}>
      <Button variant="destructive" disabled={disabled || updateCase.isPending} onClick={() => setOpen(true)}>
        <AlertTriangle className="h-4 w-4 mr-1" />
        {updateCase.isPending ? 'Restricting…' : 'Restrict: under 16'}
      </Button>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Restrict {name} as under 16?</AlertDialogTitle>
          <AlertDialogDescription>
            This suspends the account, age-restricts every post, and sends them a message asking them to
            confirm with support within {DEADLINE_DAYS} days that they're 16 or older. If they do, you can
            clear it from the case.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <RadioGroup value={band} onValueChange={(v) => setBand(v as AgeBand)} aria-label="Reported age" className="gap-3">
          <div className="flex items-start gap-2">
            <RadioGroupItem value="age_13_15" id="restrict-band-13-15" aria-label="13–15" className="mt-0.5" />
            <Label htmlFor="restrict-band-13-15" className="font-normal leading-snug">
              <span className="font-medium">13–15</span>
              <span className="block text-xs text-muted-foreground">If the deadline passes without them confirming 16+, a moderator decides.</span>
            </Label>
          </div>
          <div className="flex items-start gap-2">
            <RadioGroupItem value="under_13" id="restrict-band-under-13" aria-label="Under 13" className="mt-0.5" />
            <Label htmlFor="restrict-band-under-13" className="font-normal leading-snug">
              <span className="font-medium">Under 13</span>
              <span className="block text-xs text-muted-foreground">The account is closed automatically if nobody confirms 16+ by the deadline.</span>
            </Label>
          </div>
          {reviewCase.suspected_age_band === 'age_16_plus_claimed' && (
            <div className="flex items-start gap-2">
              <RadioGroupItem value="age_16_plus_claimed" id="restrict-band-16-plus" aria-label="Claimed 16+" className="mt-0.5" />
              <Label htmlFor="restrict-band-16-plus" className="font-normal leading-snug">
                <span className="font-medium">Claimed 16+</span>
                <span className="block text-xs text-muted-foreground">The account says it is 16 or older; support confirms it.</span>
              </Label>
            </div>
          )}
        </RadioGroup>
        {updateCase.isError && !(updateCase.error instanceof ApiError && updateCase.error.code === 'version_conflict') && (
          <p className="text-sm text-red-600">Restrict failed: {updateCase.error.message}</p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={updateCase.isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={updateCase.isPending}
            onClick={(e) => { e.preventDefault(); void restrict(); }}
          >
            {updateCase.isPending ? 'Restricting…' : 'Restrict'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
