// ABOUTME: Bulk delete all events of a specific kind from a user
// ABOUTME: Runs as the worker's async bulk-moderate job; counts come from a full relay listing

import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAdminApi, type ModeratorApi } from "@/hooks/useAdminApi";
import { isTerminal, useBulkModerateJob } from "@/hooks/useBulkModerateJob";
import { useAgeReviewGuardRedirect } from "@/hooks/useAgeReviewGuardRedirect";
import { bulkJobLanded, listNotMarkedToast, recordOnSeries, settleBulkWrites, type BulkWrites } from "@/lib/seriesDecision";
import { useToast } from "@/hooks/useToast";
import { getKindName } from "@/lib/kindNames";
import { ApiError, type BulkJob } from "@/lib/adminApi";
import { countIssues, isVersionedKind, parseFailure } from "../../shared/bulk-moderation";
import { describeBulkFailure } from "@/lib/bulkFailures";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Trash2, Loader2 } from "lucide-react";

// Video kinds per NIP-71
const VIDEO_KINDS = [
  { value: "34235", label: "Video - Addressable (34235)", priority: true },
  { value: "34236", label: "Short Video - Addressable (34236)", priority: true },
  { value: "21", label: "Video (21)", priority: true },
  { value: "22", label: "Short Video (22)", priority: true },
];

const OTHER_KINDS = [
  { value: "0", label: "Profile Metadata (0)" },
  { value: "1", label: "Text Notes (1)" },
  { value: "6", label: "Reposts (6)" },
  { value: "7", label: "Reactions (7)" },
  { value: "1063", label: "File Metadata (1063)" },
  { value: "30023", label: "Long-form Articles (30023)" },
];

const HIDDEN_ACCOUNT = "The relay doesn't list a banned or suspended account's content, so it can't be counted or deleted here.";
const RERUN_SAFE = "Running it again is safe; it only picks up what's left.";
// Differs from UserActions' approved lost-track copy on purpose: this one names the dialog.
const LOST_TRACK_TITLE = "Lost track of the bulk delete";
const LOST_TRACK_BODY = "It may still be running on the server. Wait a minute and reopen this dialog to check before running it again.";
// A failure detail can carry a full 64-hex event id, which has no break
// opportunity. Let it wrap anywhere so it stays whole on a narrow screen.
const WRAP_IDS = "[overflow-wrap:anywhere]";

interface BulkDeleteByKindProps {
  pubkey: string;
  onComplete?: () => void;
  /** Report the delete is taken from, recorded on each decision row */
  reportId?: string;
  /** The acting moderator's login token, taken once at the click so a
   *  logout/switch mid-delete can't retarget the attribution (#178).
   *  Required, so a new caller cannot leave its deletes unattributed. */
  getModeratorToken: () => string | undefined;
  /** Account status where the caller already has it: true, false, or
   *  null/undefined when unknown. The relay hides a banned or suspended
   *  account's events from every listing, so its counts read as zero. */
  isBanned?: boolean | null;
  isSuspended?: boolean | null;
  /** Hide the button and close the dialog: the host hasn't confirmed this is the
   *  right account. Kept mounted meanwhile, so a running job is still followed. */
  withheld?: boolean;
  /** The address of the list whose report item this is taken from. A job that
   *  got anywhere (bulkJobLanded) is then recorded on the address too, so the item leaves
   *  the queue. Omitted everywhere else. */
  seriesAddress?: string;
}

// What the moderator confirmed when the job started: the count and the kind.
// The kind is kept here because a worker from before delete-kind reports a
// finished job without one.
interface ExpectedCount {
  count: number;
  complete: boolean;
  kind: number;
}

// " of Y" (or " of at least Y") after a deleted count, or nothing where it would
// read as nonsense: past the count ("20 of 1", a sweep also deletes older
// versions and later posts), or against an incomplete zero ("of at least 0").
function ofTotal(expected: ExpectedCount | undefined, deleted: number): string {
  if (!expected || deleted > expected.count || (!expected.complete && expected.count === 0)) return "";
  return ` of ${expected.complete ? "" : "at least "}${expected.count}`;
}

// What a finished job tells the moderator. Only a job that ran to completion
// with no failures, on an account the relay still lists, reads as done. A job
// that ended clean after the account was hidden says so instead. A job with
// failures, or one that stopped early, says how far it got and that a re-run
// picks up the rest, unless the account is now hidden, where a re-run would
// find nothing.
function describeOutcome(job: BulkJob, expected: ExpectedCount | undefined, contentHidden: boolean) {
  const kind = job.kind ?? expected?.kind;
  const kindName = kind !== undefined ? `${getKindName(kind)} ` : "";
  const deleted = job.eventsProcessed;
  const clean = job.status === "done" && job.failures.length === 0;
  // Once the account is hidden, the relay lists none of its events, so the
  // job's remaining reads come back empty and it can end clean with events
  // left. Those are hidden, not deleted, and return on unban: never complete.
  // Nothing failed, though, so it reads neutral rather than as an error.
  if (clean && contentHidden) {
    return {
      clean: false,
      neutral: true,
      title: "Bulk delete finished, but the account is now hidden",
      description: `Deleted ${deleted}${ofTotal(expected, deleted)} ${kindName}events. ${HIDDEN_ACCOUNT}`,
    };
  }
  if (clean) {
    const title = "Bulk delete complete";
    if (expected?.complete && deleted < expected.count) {
      return {
        clean, title,
        description: `Deleted ${deleted} of ${expected.count} ${kindName}events. ${expected.count - deleted} were no longer listed: already deleted, or hidden because the account is now banned or suspended.`,
      };
    }
    // The count lists the newest version of each edited event; the delete also
    // removes the older versions behind it. Only replaceable and addressable
    // kinds have versions; for others the extra were posted after the count.
    if (expected?.complete && deleted > expected.count && kind !== undefined && isVersionedKind(kind)) {
      return { clean, title, description: `Deleted ${deleted} ${kindName}events, including older versions of edited events.` };
    }
    return { clean, title, description: `Deleted ${deleted} ${kindName}events` };
  }
  const head = `Deleted ${deleted}${ofTotal(expected, deleted)} ${kindName}events. ${contentHidden ? HIDDEN_ACCOUNT : RERUN_SAFE}`;
  const detail = job.failures.slice(0, 2).map(describeBulkFailure).join("; ");
  if (job.status === "failed") {
    // Why it stopped is its `job:` entry, which follows any per-event failures
    // (the last stored slot in a full list).
    const stop = job.failures.find((failure) => parseFailure(failure).type === "job");
    return { clean, title: "Bulk delete stopped early", description: `${head} Reason: ${stop ? describeBulkFailure(stop) : detail}` };
  }
  return {
    clean,
    title: "Bulk delete finished with issues",
    description: `${head} ${countIssues(job.failures)} failed or could not be listed: ${detail}`,
  };
}

export function BulkDeleteByKind({ pubkey, onComplete, reportId, getModeratorToken, isBanned, isSuspended, withheld = false, seriesAddress }: BulkDeleteByKindProps) {
  const api = useAdminApi();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const redirectIfGuarded = useAgeReviewGuardRedirect();

  const [selectedKind, setSelectedKind] = useState<string>("34235"); // Default to Addressable Video
  const [dialogOpen, setDialogOpen] = useState(false);
  if (withheld && dialogOpen) setDialogOpen(false);
  const [reason, setReason] = useState("");
  // True from the click until the enqueue settles, so a second click before
  // the enqueue shows as pending cannot start a second job.
  const [starting, setStarting] = useState(false);
  // What the moderator confirmed for the job the hook holds. It is set only
  // once that job's enqueue succeeds, so a later attempt that never became a
  // job leaves it alone, and an outcome never mixes one job with another
  // attempt's count.
  const [expected, setExpected] = useState<ExpectedCount>();
  // Funnelcake drops banned and suspended authors from every REQ, and the
  // worker lists anonymously, so for those accounts there is nothing to count or
  // delete here. Only a known-active account's zero is a real absence.
  const contentHidden = isBanned === true || isSuspended === true;
  const statusKnownActive = isBanned === false && isSuspended === false;

  // Per-kind counts from the worker's paged listing of the account; a lower
  // bound when `complete` is false.
  // No retry: each attempt is a full listing, and reopening the dialog retries.
  // No refetch on window focus: a recount shows "Counting events..." and turns
  // Delete off, and opening the dialog and finishing a job already recount.
  const countsQuery = useQuery({
    queryKey: ["bulk-kind-counts", pubkey],
    queryFn: () => api.getBulkKindCounts(pubkey),
    enabled: !!pubkey && dialogOpen && !contentHidden,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // The login, the list and the report each list job was started from, keyed by
  // job id: the job finishes later, and the pane may be on another report by
  // then, or a failed second enqueue must not overwrite an earlier job's context.
  const listByJobRef = useRef(new Map<string, { act: ModeratorApi; address: string; reportId?: string }>());
  // Per account, its latest finished list job and whether that job's address
  // write has settled. Delete stays off until the write settles and recounting
  // starts, mirroring UserActions' write-settlement hold.
  const [bulkWrites, setBulkWrites] = useState<BulkWrites>({});
  // The jobs started from a list item, by the id their enqueue returned.
  const listJobIds = useRef(new Set<string>());

  const finishJob = async (job: BulkJob) => {
    const outcome = describeOutcome(job, expected, contentHidden);
    const outcomeToast = outcome.clean || outcome.neutral
      ? { title: outcome.title, description: outcome.description }
      : { title: outcome.title, description: outcome.description, variant: "destructive" as const, className: WRAP_IDS };
    // Inside a list's report item, a job that got anywhere (bulkJobLanded) is
    // recorded on the list's address, awaited (it never rejects) so the queue is
    // refreshed only once it has landed. A job whose every write failed marks
    // nothing handled.
    // The outcome toast waits for that write, so the moderator hears about the
    // job no later than the write's own request timeout (API_TIMEOUT_MS in
    // adminApi), which bounds it.
    const list = listByJobRef.current.get(job.jobId);
    const needsListWrite = !!list && bulkJobLanded(job);
    if (needsListWrite) {
      setBulkWrites((w) => ({ ...w, [job.pubkey]: { jobId: job.jobId, settled: false } }));
    }
    try {
      let listNotMarked = false;
      if (needsListWrite) {
        await recordOnSeries(list.act, list.address, {
          action: "bulk_delete_kind",
          reason: `Bulk delete: kind ${job.kind ?? expected?.kind}, ${job.eventsProcessed} event(s)`,
          reportId: list.reportId,
        }, {
          onRecorded: () => {},
          onFailed: (e) => {
            console.warn("[BulkDeleteByKind] list audit log failed", e);
            listNotMarked = true;
          },
        });
      }
      toast(listNotMarked ? listNotMarkedToast(outcomeToast) : outcomeToast);
      queryClient.invalidateQueries({ queryKey: ["bulk-kind-counts", pubkey] });
      queryClient.invalidateQueries({ queryKey: ["user-stats"] });
      queryClient.invalidateQueries({ queryKey: ["relay-events"] });
      if (outcome.clean) {
        setReason("");
        setDialogOpen(false);
      }
      onComplete?.();
    } finally {
      listByJobRef.current.delete(job.jobId);
      if (needsListWrite) {
        setBulkWrites((w) => settleBulkWrites(w, job.pubkey, job.jobId));
      }
    }
  };

  const bulkJob = useBulkModerateJob({
    pubkey,
    // useBulkModerateJob calls this as (job) => void, so a rejection would go
    // unhandled; log it here instead.
    onComplete: (job) => {
      finishJob(job).catch((e) => console.error("[BulkDeleteByKind] completing the job failed", e));
    },
    onError: (error, target) => {
      // Like Delete All Content, the worker refuses a bulk job on an account
      // with an open age-review case; send the moderator to that account's case,
      // which may no longer be the account shown.
      if (redirectIfGuarded(error, target)) return;
      toast({ title: "Bulk delete failed", description: error.message, variant: "destructive" });
    },
    onTrackingLost: () => {
      toast({ title: LOST_TRACK_TITLE, description: LOST_TRACK_BODY });
    },
  });

  const counts = countsQuery.data;
  // A recount (after a job, or on a reopen) runs over the earlier, cached
  // count. Until it answers, that count is stale: show counting, as on the
  // first load, and keep Delete off.
  const recounting = countsQuery.isFetching;
  // Whether the cached counts are the ones the panel stands behind. While it
  // says counting, failed, or hidden, no earlier number shows anywhere.
  const countsCurrent = !!counts && !recounting && !countsQuery.isError && !contentHidden;
  const selectedCount = counts ? counts.counts[selectedKind] ?? 0 : undefined;
  const job = bulkJob.job;
  const heldWrites = bulkWrites[pubkey];
  const finishedListJob = !!job && listJobIds.current.has(job.jobId)
    && job.pubkey === pubkey && isTerminal(job.status) && bulkJobLanded(job) ? job : undefined;
  const bulkWritesPending = (!!heldWrites && !heldWrites.settled)
    || (!!finishedListJob && heldWrites?.jobId !== finishedListJob.jobId);
  const isRunning = bulkJob.isRunning || starting || bulkWritesPending;
  // Delete is on only while a current count is shown, so any state that hides
  // the numbers also turns it off. A cut-short listing may have missed events
  // of this kind, so it does not rule a delete out even at zero. A lost status
  // poll keeps Delete off: the job may still be running. A finished list job
  // whose address write is still settling keeps Delete off until recounting starts.
  const canDelete = countsCurrent && (selectedCount! > 0 || !counts.complete) && !isRunning && !bulkJob.trackingLost;
  const kindName = getKindName(parseInt(selectedKind) || 0);
  const outcome = job && isTerminal(job.status) && (job.kind !== undefined || expected?.kind !== undefined)
    ? describeOutcome(job, expected, contentHidden)
    : null;

  const handleDelete = async () => {
    if (!counts) return;
    const loginToken = getModeratorToken(); // take the login at the click
    const kind = Number(selectedKind);
    const list = seriesAddress ? { act: api.asModerator(loginToken), address: seriesAddress, reportId } : undefined;
    setStarting(true);
    try {
      const confirmed = { count: selectedCount ?? 0, complete: counts.complete, kind };
      try {
        const { jobId } = await bulkJob.startAsync("delete-kind", {
          kind,
          reason: reason.trim() || `Bulk delete: kind ${kind}`,
          reportId,
        }, loginToken);
        if (list) {
          listJobIds.current.add(jobId);
          listByJobRef.current.set(jobId, list);
        }
        setExpected(confirmed);
      } catch {
        // The hook's onError has reported it; the previous job's outcome stands.
      }
    } finally {
      setStarting(false);
    }
  };

  const processed = job && (!isTerminal(job.status) || bulkWritesPending) ? job.eventsProcessed : 0;
  const progressValue = expected && expected.count > 0 ? Math.min(100, (processed / expected.count) * 100) : 0;
  const deleteLabel = !countsCurrent
    ? "Delete events"
    : counts.complete
      ? `Delete ${selectedCount} ${kindName} events`
      : `Delete all ${kindName} events`;
  const countError = countsQuery.error instanceof ApiError && countsQuery.error.code === "timeout"
    ? "Counting this account's events took too long. Close and reopen this dialog to try again. Delete is unavailable until the count loads."
    : `Could not count this account's events${countsQuery.error instanceof Error ? `: ${countsQuery.error.message}` : ""}. Delete is unavailable until the count loads.`;

  if (withheld) return null;

  return (
    <AlertDialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm">
          {isRunning ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Trash2 className="h-4 w-4 mr-2" />}
          Bulk Delete by Kind
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Bulk Delete Events by Kind</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-4">
              <p>Deletes every event of the chosen kind from this user on the relay. This cannot be undone. Media files are retained on the media server.</p>

              <div>
                <Label htmlFor="kind-select-dialog" className="text-sm">Event Kind</Label>
                <Select value={selectedKind} onValueChange={setSelectedKind} disabled={isRunning}>
                  <SelectTrigger id="kind-select-dialog" className="mt-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <div className="px-2 py-1 text-xs font-medium text-muted-foreground">Video Events</div>
                    {VIDEO_KINDS.map(kind => (
                      <SelectItem key={kind.value} value={kind.value}>
                        {kind.label}
                      </SelectItem>
                    ))}
                    <div className="px-2 py-1 text-xs font-medium text-muted-foreground border-t mt-1 pt-1">Other</div>
                    {OTHER_KINDS.map(kind => (
                      <SelectItem key={kind.value} value={kind.value}>
                        {kind.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="p-3 bg-muted rounded-lg space-y-1">
                {contentHidden ? (
                  <p className="text-sm">{HIDDEN_ACCOUNT}</p>
                ) : countsQuery.isError ? (
                  <p className="text-sm text-destructive">{countError}</p>
                ) : !counts || recounting ? (
                  <div className="flex items-center gap-2 text-sm">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Counting events...
                  </div>
                ) : (
                  <>
                    {selectedCount === 0 && counts.complete ? (
                      <p className="text-sm">
                        No {kindName} events found.
                        {!statusKnownActive && " If this account is banned or suspended, its content isn't listed."}
                      </p>
                    ) : selectedCount === 0 ? (
                      <p className="text-sm">
                        None found in the part of this account that could be listed. The delete searches this kind directly and may find more.
                      </p>
                    ) : (
                      <p className="text-sm">
                        Found <strong>{counts.complete ? selectedCount : `at least ${selectedCount}`}</strong> {kindName} events to delete
                      </p>
                    )}
                    {!counts.complete && (
                      <p className="text-xs text-muted-foreground">
                        This account's events could not be listed in full, so these counts are a lower bound.
                      </p>
                    )}
                  </>
                )}
              </div>

              {/* Show kind breakdown */}
              {counts && Object.keys(counts.counts).length > 0 && (
                <div className="p-3 bg-blue-50 dark:bg-blue-950/30 rounded-lg border border-blue-200 dark:border-blue-800">
                  <p className="text-xs font-medium text-blue-800 dark:text-blue-200 mb-2">
                    This user has events of these kinds:
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {Object.entries(counts.counts)
                      .sort((a, b) => b[1] - a[1])
                      .map(([kind, count]) => (
                        <button
                          key={kind}
                          onClick={() => setSelectedKind(kind)}
                          disabled={isRunning}
                          aria-pressed={selectedKind === kind}
                          className={`text-xs px-2 py-1 rounded-full transition-colors ${
                            selectedKind === kind
                              ? 'bg-blue-600 text-white'
                              : 'bg-blue-100 dark:bg-blue-900 text-blue-800 dark:text-blue-200 hover:bg-blue-200 dark:hover:bg-blue-800'
                          }`}
                        >
                          {getKindName(Number(kind))}{countsCurrent && ` (${count}${counts.complete ? "" : "+"})`}
                        </button>
                      ))}
                  </div>
                </div>
              )}

              <div>
                <Label htmlFor="bulk-delete-reason" className="text-sm">Reason</Label>
                <Input
                  id="bulk-delete-reason"
                  placeholder="e.g. Spam content, policy violation..."
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  disabled={isRunning}
                  className="mt-1"
                />
              </div>

              {isRunning && (
                <div className="space-y-2">
                  <Progress value={progressValue} aria-label="Bulk delete progress" />
                  <p role="status" className="text-sm text-center text-muted-foreground">
                    {/* While a start is in flight, `expected` still belongs to the previous job. */}
                    Deleted {processed}{ofTotal(starting ? undefined : expected, processed)} events...
                  </p>
                  <p className="text-xs text-center text-muted-foreground">
                    The delete runs on the server; closing this dialog does not stop it.
                  </p>
                </div>
              )}

              {bulkJob.trackingLost && (
                <div className="p-3 rounded-lg border text-sm space-y-2">
                  <p className="font-medium">{LOST_TRACK_TITLE}</p>
                  <p className="text-muted-foreground">{LOST_TRACK_BODY}</p>
                  <Button variant="outline" size="sm" onClick={bulkJob.checkAgain}>Check again</Button>
                </div>
              )}

              {!isRunning && !bulkJob.trackingLost && outcome && !outcome.clean && (
                <div className={`p-3 rounded-lg border text-sm space-y-1 ${outcome.neutral ? "" : "border-destructive/50"}`}>
                  <p className={`font-medium ${outcome.neutral ? "" : "text-destructive"}`}>{outcome.title}</p>
                  <p className={`text-muted-foreground ${WRAP_IDS}`}>{outcome.description}</p>
                </div>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{isRunning ? "Close" : "Cancel"}</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
              // Keep the dialog open so it can show the job's progress.
              e.preventDefault();
              void handleDelete();
            }}
            disabled={!canDelete}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {isRunning ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                Deleting...
              </>
            ) : (
              deleteLabel
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
