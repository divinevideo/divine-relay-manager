import type { ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { getToasts, useToast } from '@/hooks/useToast';
import type { toast as showToast } from '@/hooks/useToast';
import { useAdminApi, type ModeratorApi } from '@/hooks/useAdminApi';
import { listNotMarkedAloneToast, recordOnSeries } from '@/lib/seriesDecision';
import { gapsAloneToast, withGaps } from '@/lib/auditGaps';
import { showLateResult } from '@/lib/lateResultToast';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import type { ExpectedMediaState, ModerationAction } from '@/lib/adminApi';
import { describeStateRefusal, expectedStateOf } from '@/lib/mediaState';
import { DeleteConfirmDialog } from './DeleteConfirmDialog';
import { invalidateResolutionState } from '@/lib/queueInvalidation';
import { queueEventAudit } from '@/lib/eventAuditQueue';
import { ApiError } from '@/lib/adminApi';
import { ShieldX, Undo2, Video, ShieldAlert, Unlock, Trash2 } from 'lucide-react';

export interface MediaHashStatus {
  hash: string;
  isBlocked: boolean;
  isRestricted: boolean;
  /** The stored action, such as DELETE or QUARANTINE, which some buttons must not act on. */
  action?: string | null;
  /** The status check did not answer for this file, so its state is unknown. */
  unreadable?: boolean;
}

const DELETED_REASON = 'This video was deleted from the media server. Blocking or age restricting it would restore it.';
// An unknown video may be hidden by age review, which a block would outlast, or
// deleted, which a block would bring back, or blocked, which Age Restrict would weaken.
const UNREADABLE_REASON = "The video's status could not be read, so it may be hidden, deleted or blocked. Reload to try again.";

// What a media action shows when it finishes.
interface DoneToast {
  title: string;
  description?: string;
  variant?: 'destructive';
  duration?: number;
}

// A red media warning is the only sign a file was left in a state the moderator
// didn't choose (a thumbnail left open, an action stopped partway), so it stays
// up longer than the default five seconds.
const WARNING_DURATION_MS = 10000;

// A media action's toast, and once shown, the handle that changes it in place.
// Filled in after the audit writes have started, so they can reach it. An audit
// failure that lands before the toast shows is kept here and shown on it.
interface ShownToast {
  toast?: DoneToast;
  handle?: ReturnType<typeof showToast>;
  auditFailed?: boolean;
  /** An earlier action's row on this post was not written (eventAuditQueue passes it on). */
  earlierFailed?: boolean;
  /**
   * The posts this action has queued a row for. Only its first row on a post
   * hears about earlier actions: its later rows queue behind its own, whose
   * failure it reports as its own.
   */
  queuedFor?: Set<string>;
  /** The list's report item was not marked handled (the address write failed). */
  listNotMarked?: boolean;
  /**
   * An audit failure before the toast shows gets a toast of its own, as it does
   * for an action with no holder, instead of going onto this one. Set by the
   * actions whose toast is shown by their own handler.
   */
  auditSeparate?: boolean;
  /**
   * Inside a list's report item, every audit write the action started. They
   * never reject. The toast waits for all of them, so it shows once and carries
   * whatever failed, and the action reports done only after it.
   */
  writes?: Promise<void>[];
}

interface EventActionsProps {
  eventId: string;
  pubkey: string;
  mediaHashes?: string[];
  /** The video's separately uploaded thumbnails. Acted on after mediaHashes. */
  thumbnailHashes?: string[];
  mediaHashStatuses?: MediaHashStatus[];
  /**
   * `null` means the post's ban status is not known yet: nothing that can say
   * has answered. Ban and the deletes stay available, because they are safe
   * whatever the post's state (banning a banned post is idempotent) and a
   * moderator must be able to take a post down during a relay hiccup. Restore
   * is shown only for a post confirmed banned. A note says the status is
   * unknown. Callers without any status omit it and get the `false` default.
   * `statusPending` says whether a `null` is still being checked or could not
   * be confirmed.
   */
  isEventBanned?: boolean | null;
  statusPending?: boolean;
  hasBlockedMedia?: boolean;
  hasRestrictedMedia?: boolean;
  /** The media status check has not answered yet, or is checking again. */
  mediaStatusLoading?: boolean;
  onActionComplete?: () => void;
  /** The post was restored (not any other action): the caller drops what it kept about it being banned. */
  onEventRestored?: (eventId: string) => void;
  /** The post was banned (Ban, Delete, or Delete & Media, even when its media then failed): the caller marks what it kept about it stale. */
  onEventBanned?: (eventId: string) => void;
  /**
   * The address of the list this post sits in, when the host pane is a list's
   * report item. Every audit write is then also recorded on the address, so the
   * item leaves the queue whatever was done inside it, except on a list version
   * (listVersion). Omitted everywhere else.
   */
  seriesAddress?: string;
  /**
   * The post is one version of the list in `seriesAddress` (the report pane's own
   * post actions in a list's item). Every action here then acts on that version
   * alone (ruling F21): the relay serves the previous version, so the list stays
   * up, and none of them records on the address, leaving the item open. That
   * covers Ban, Delete, Delete & Media, Restore (the undo of an exempt action)
   * and the media and thumbnail buttons. A note above the buttons says so,
   * naming the list a series when it is one and a list otherwise.
   */
  listVersion?: 'series' | 'list';
}

// Shown above a list version's Ban Event and Delete Event (see listVersion).
// The series wording is the one Matt approved; any other list says "list".
const LIST_VERSION_ONLY_NOTE: Record<NonNullable<EventActionsProps['listVersion']>, string> = {
  series: 'Acts on this version only. The relay will show the previous version, so the series stays up. The series item stays open until you dismiss it or act on the whole series or account.',
  list: 'Acts on this version only. The relay will show the previous version, so the list stays up. The list item stays open until you dismiss it or act on the whole list or account.',
};

export function EventActions({
  eventId,
  pubkey,
  mediaHashes = [],
  thumbnailHashes = [],
  mediaHashStatuses = [],
  isEventBanned = false,
  statusPending = false,
  hasBlockedMedia = false,
  hasRestrictedMedia = false,
  mediaStatusLoading = false,
  onActionComplete,
  onEventRestored,
  onEventBanned,
  seriesAddress,
  listVersion,
}: EventActionsProps) {
  const { toast } = useToast();
  const api = useAdminApi();
  const { getModeratorToken } = useCurrentUser();
  const queryClient = useQueryClient();
  const hasMedia = mediaHashes.length > 0;
  const thumbnails = thumbnailHashes.filter((hash) => !mediaHashes.includes(hash));
  const fileCount = mediaHashes.length + thumbnails.length;

  // Writes files one after another; the first that fails stops the run. Any
  // written before it did change, so the error then says how many: "1 of 2
  // blocked, then: <why>", with `written`, the count logPartial logs.
  const writeInTurn = async (hashes: string[], write: (hash: string) => Promise<unknown>, verb: string) => {
    let written = 0;
    try {
      for (const hash of hashes) {
        await write(hash);
        written++;
      }
    } catch (error) {
      if (written === 0) throw error;
      throw Object.assign(
        new Error(`${written} of ${hashes.length} ${verb}, then: ${error instanceof Error ? error.message : 'unknown error'}`),
        { written },
      );
    }
  };

  // Videos first: a failure there fails the action, as before. Thumbnails after,
  // and a thumbnail failure never fails the action, because #66 found that a
  // thumbnail the media server has no record of failed the whole button.
  //
  // "Blob not found" is the media server's own reply when it holds no such file
  // (divine-blossom handle_admin_moderate), passed through the moderation
  // service's 502 and the worker's error text. That stays a note. Any other
  // thumbnail failure leaves a file the media server does hold unchanged, so it
  // comes back as a warning.
  //
  // The video files are written in turn (writeInTurn), and the first that fails
  // stops the action, for the caller to log what went before it (logPartial).
  const actOnFiles = async (
    hashes: string[],
    apply: (hash: string) => Promise<unknown>,
    verb: string,
  ): Promise<{
    changed: number;
    thumbnailNote?: string;
    thumbnailToastNote?: string;
    thumbnailWarning?: string;
    thumbnailsLeftOpen?: number;
  }> => {
    const isThumbnail = (hash: string) => thumbnails.includes(hash);
    const videos = hashes.filter((h) => !isThumbnail(h));
    await writeInTurn(videos, apply, verb);
    let changed = videos.length;
    const errors: { message: string; notFound: boolean }[] = [];
    for (const hash of hashes.filter(isThumbnail)) {
      try {
        await apply(hash);
        changed++;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown error';
        // Not found on the media server: its own "Blob not found", or the
        // worker's media_record_missing, which refuses such a file before
        // writing anything. Either way nothing is left open.
        const notFound = message.includes('Blob not found')
          || (error instanceof ApiError && error.code === 'media_record_missing');
        errors.push({ message, notFound });
      }
    }
    if (errors.length === 0) return { changed };
    const what = errors.length === 1 ? 'thumbnail' : `${errors.length} thumbnails`;
    const errorText = [...new Set(errors.map((e) => e.message))].join('; ');
    const openCount = errors.filter((e) => !e.notFound).length;
    const leftOpen = openCount > 0;
    // The audit log keeps the full error text; the moderator gets it only when
    // something was left open.
    return {
      changed,
      thumbnailNote: `${what} not changed: ${errorText}`,
      ...(leftOpen
        ? { thumbnailWarning: errorText, thumbnailsLeftOpen: openCount }
        : { thumbnailToastNote: `${what} not changed: not found on the media server` }),
    };
  };
  const allFiles = [...mediaHashes, ...thumbnails];
  const statusOf = (hash: string) => mediaHashStatuses.find((s) => s.hash === hash);
  // Every media write but a delete names the state this screen showed for the
  // file (#336), so the worker refuses it if another moderator or the automated
  // checks changed the file since. A refusal fails a video's action and is a
  // warning for a thumbnail, as any failure is, in plain words. Other errors
  // keep the worker's words.
  //
  // A block whose record already shows a block has nothing to overwrite:
  // another moderator, or the automated checks, got there first. So it is sent
  // again from that state, as it went through before the check, and the action
  // completes and is logged instead of failing on a file that is already as the
  // moderator wants it. A lift (SAFE, AGE_RESTRICTED) is still refused. The
  // record is all the worker compares, and the media server can hide a file
  // whose record says otherwise (a status set in its own admin), so a lift sent
  // again could open a file a fresh screen would not offer to open.
  const writeMedia = async (
    hash: string,
    action: ModerationAction,
    write: (from: ExpectedMediaState | undefined) => Promise<unknown>,
  ) => {
    const resendable = action === 'PERMANENT_BAN';
    try {
      await write(expectedStateOf(statusOf(hash))).catch((error: unknown) => {
        if (resendable && error instanceof ApiError && error.code === 'state_mismatch' && error.currentState === action) {
          return write(action);
        }
        throw error;
      });
    } catch (error) {
      const refusal = describeStateRefusal(error);
      if (refusal === undefined) throw error;
      throw new Error(refusal);
    }
  };
  // Any failed write puts this screen's status in doubt, not only a refused
  // `from`: the worker's lift guard answers a SAFE or AGE_RESTRICTED first, so a
  // file age review hid since this screen loaded comes back as an open age
  // review, and a write that timed out may have landed. So the status is read
  // again once, when the action ends: an action that ends in showDone (a
  // thumbnail's failure, or a partial one) gets that from onActionComplete, and
  // one that fails outright reads it here.
  const recheckMedia = () => queryClient.invalidateQueries({ queryKey: ['media-status'] });
  const moderateFile = (act: ModeratorApi, hash: string, action: ModerationAction, reason: string) =>
    writeMedia(hash, action, (from) => act.moderateMedia(hash, action, reason, from));
  // A delete names no state. `from` is there so a write made on a stale screen
  // can't open a file or weaken its state, and a delete can do neither. Named,
  // any change to the record would refuse it, and in Delete Event & Media the
  // event is gone by then, so the video would stay up by its URL.
  const deleteFile = (act: ModeratorApi, hash: string) => act.deleteMedia(hash, 'Permanently deleted by moderator');
  // Any status but DELETE moves a deleted file out of Deleted on the media server
  // (divine-blossom handle_admin_moderate and handle_admin_moderate_action both),
  // so no status is ever sent to a deleted file: a deleted video gets no Block or
  // Age Restrict, and those skip a deleted thumbnail, and one whose status could
  // not be read and so might be deleted (or blocked, which Age Restrict would
  // weaken). When the video's own status could not be read, Block and Age
  // Restrict are both withheld (see UNREADABLE_REASON).
  const isDeleted = (hash: string) => statusOf(hash)?.action === 'DELETE';
  const videoDeleted = mediaHashes.some(isDeleted);
  // A hidden thumbnail is skipped too: it is already out of sight, and the hide
  // may be age review's, which the review lifts when the case clears and a ban
  // would outlive (the same reason Block again is never offered on a hidden video).
  const filesToBlock = allFiles.filter((hash) =>
    !(thumbnails.includes(hash)
      && (isDeleted(hash) || statusOf(hash)?.unreadable || statusOf(hash)?.action === 'QUARANTINE')));
  // Age Restrict also never touches a thumbnail that is blocked: that would weaken
  // it. (The buttons only offer Age Restrict when the video is not known to be
  // blocked.)
  const videoUnreadable = mediaHashes.some((hash) => statusOf(hash)?.unreadable);
  const filesToRestrict = filesToBlock.filter((hash) => !(thumbnails.includes(hash) && statusOf(hash)?.isBlocked));
  // Undo lifts the video files only. A thumbnail's stored action cannot say
  // whether it was gated with the video or on its own: Block overwrites an 18+
  // gate, and another moderator may have banned it for its own content. So a
  // thumbnail keeps its gate until a person lifts it with its own button, offered
  // only for the gates this screen sets, so a quarantine from the automated checks
  // is never lifted in one click. None is offered while a video file is hidden,
  // or its status could not be read and so it might be: age review hides the
  // video alone, and a thumbnail opened then would show a suspected minor's
  // image while the case is open.
  const gatedVideos = (gated: (status: MediaHashStatus) => boolean) =>
    mediaHashes.filter((hash) => { const status = statusOf(hash); return status ? gated(status) : false; });
  const gatedThumbnailCount = (gated: (status: MediaHashStatus) => boolean) =>
    thumbnails.filter((hash) => { const status = statusOf(hash); return status ? gated(status) : false; }).length;
  const videoHidden = mediaHashes.some((hash) => statusOf(hash)?.action === 'QUARANTINE');
  const liftableThumbnails = (action: string) =>
    (videoHidden || videoUnreadable ? [] : thumbnails.filter((hash) => statusOf(hash)?.action === action));
  const thumbnailsToUnblock = liftableThumbnails('PERMANENT_BAN');
  const thumbnailsToUnrestrict = liftableThumbnails('AGE_RESTRICTED');
  const joinNotes = (...notes: (string | undefined)[]) => notes.filter(Boolean).join('; ') || undefined;
  const withNote = (reason: string, ...notes: (string | undefined)[]) => joinNotes(reason, ...notes) ?? reason;
  const thumbnailWord = (count: number) => (count === 1 ? 'thumbnail' : `${count} thumbnails`);
  const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  const leftGatedNote = (count: number, state: string) =>
    (count === 0 ? undefined : `${thumbnailWord(count)} left ${state}`);
  // A thumbnail whose status could not be read is never blocked or age restricted
  // and gets no undo button of its own, and the moderator is told so rather than
  // left to assume it was changed.
  const unreadThumbnails = thumbnails.filter((hash) => statusOf(hash)?.unreadable).length;
  const unreadNote = unreadThumbnails === 0
    ? undefined
    : `${thumbnailWord(unreadThumbnails)} skipped: ${unreadThumbnails === 1 ? 'its' : 'their'} status could not be read`;
  // A thumbnail Block or Age Restrict skipped might be open, so it is a warning.
  const withUnreadSkipped = <T extends { thumbnailWarning?: string; thumbnailsLeftOpen?: number }>(acted: T): T =>
    (unreadNote
      ? {
          ...acted,
          thumbnailWarning: joinNotes(acted.thumbnailWarning, unreadNote),
          thumbnailsLeftOpen: (acted.thumbnailsLeftOpen ?? 0) + unreadThumbnails,
        }
      : acted);
  // Built before the audit write settles, so a failed write can reach a warning.
  const doneToast = (
    title: string,
    warningTitle: (what: string) => string,
    result?: { thumbnailToastNote?: string; thumbnailWarning?: string; thumbnailsLeftOpen?: number },
  ): DoneToast => {
    const note = result?.thumbnailToastNote;
    if (result?.thumbnailWarning) {
      return {
        title: warningTitle(thumbnailWord(result.thumbnailsLeftOpen ?? 1)),
        description: sentence(joinNotes(result.thumbnailWarning, note) ?? ''),
        variant: 'destructive',
        duration: WARNING_DURATION_MS,
      };
    }
    return note ? { title, description: sentence(note) } : { title };
  };
  // Videos restricted or blocked before thumbnails were included can have an open
  // thumbnail, and a failed thumbnail needs a retry. Once the video is gated only
  // the undo button shows, so these re-apply the action to the video and reach the
  // thumbnail, and show only when there is a thumbnail they may act on. (The status
  // check can say a thumbnail is gated when the media server never got the change,
  // so it cannot hide them.) Block again is never offered when a video file is an
  // age-review hide, which the review lifts when the case clears and a ban would
  // outlive, or is deleted or unreadable. A blocked video is never offered Age
  // Restrict again.
  const offerRestrictAgain = hasRestrictedMedia && !hasBlockedMedia && !videoUnreadable && !videoDeleted
    && filesToRestrict.some((hash) => thumbnails.includes(hash));
  const offerBlockAgain = hasBlockedMedia
    && !mediaHashes.some((hash) => {
      const status = statusOf(hash);
      return !status || status.unreadable || status.action === 'QUARANTINE' || status.action === 'DELETE';
    })
    && filesToBlock.some((hash) => thumbnails.includes(hash));

  // Audit logging is a non-critical side effect. It is awaited inside its own
  // caught chain, never inside the action, so a slow, hung, or failing
  // /api/decisions write can never make a relay/media action that already
  // SUCCEEDED report failure (or leave a confirm dialog stuck open). The
  // relay/media action is the source of truth. Once the writes have settled,
  // re-invalidate the decision log and the queue so the report converges without
  // a manual refresh; on failure, surface a non-blocking toast. Mirrors
  // UserActions.logAudit.
  // `act` is the api bound to the moderator's login when the action started, so
  // a logout or switch mid-request can't retarget it; the action passes the same
  // one to each of its writes. Never fails the action.
  // Inside a list's report item (`seriesAddress`), the same action is then
  // recorded on the list's address, after the event write settles whether or not
  // it succeeded: the address write is what moves the item out of the queue, so
  // a failed event audit must not skip it. It has a toast of its own for that
  // reason. The queue is refreshed only once it has landed, or the refresh would
  // read the item as still open.
  // One toast shows at a time and the write usually settles after the action's
  // own toast, so a failure toast of its own would replace a warning, the only
  // sign that a thumbnail was left open. While the warning is open, a failure is
  // added to it instead; once it is closed or replaced, the failure gets the
  // usual toast, and an out-of-date warning never comes back. A failure before
  // the action's toast shows goes on that toast. The toasts are read from the
  // store when the write settles, so this holds after the panel unmounts too.
  // The write waits for the post's earlier rows (eventAuditQueue), so another
  // screen's queued row cannot land after it. An earlier row's failure is
  // passed on to the post's next action, which reports it.
  // `recordOnList: false` leaves the address write to a later write of the same
  // click: Delete Event & Media logs the delete and then the whole action, and
  // the list's item is marked handled once, by the whole action. On a list
  // version there is no address write at all (listVersion).
  // Inside a list's report item (not on a list version), the writes go on the
  // holder (`writes`): the toast waits for them, so every failure lands on it
  // before it shows, and the action reports done only after that (each write is
  // bounded by the API timeout). An audit failure then joins the toast even for
  // the actions that otherwise give it a toast of its own (auditSeparate).
  const logAudit = (
    act: ModeratorApi,
    params: Parameters<ModeratorApi['logDecision']>[0],
    shown?: ShownToast,
    { recordOnList = true }: { recordOnList?: boolean } = {},
  ) => {
    const inList = !!seriesAddress && !listVersion;
    const listAddress = inList && recordOnList ? seriesAddress : undefined;
    let eventLogged = false;
    const firstOnPost = !shown?.queuedFor?.has(params.targetId);
    if (shown) (shown.queuedFor ??= new Set()).add(params.targetId);
    // Started from a resolved promise so that even a synchronous throw lands in
    // the handler below rather than failing the action.
    const writes = queueEventAudit(queryClient, api.apiUrl, params.targetId, (earlierRecorded) =>
      Promise.resolve().then(() => act.logDecision(params))
        .then(() => true, (e) => {
          console.warn('[EventActions] audit log failed', e);
          return false;
        })
        .then((logged) => {
          eventLogged = logged;
          reportAuditGaps(shown, inList, params.targetId, !logged, firstOnPost && !earlierRecorded);
          // Passed on even when said here: the next action repeats it rather
          // than risk this toast being replaced before it was seen.
          return earlierRecorded && logged;
        }))
      .then(async () => {
        let addressRecorded = false;
        // On a list version nothing here records on the address (listVersion).
        if (listAddress) {
          await recordOnSeries(
            act,
            listAddress,
            { action: params.action, reason: params.reason, reportId: params.reportId },
            {
              onRecorded: () => { addressRecorded = true; },
              onFailed: (e) => {
                console.warn('[EventActions] list audit log failed', e);
                reportListFailure(shown, !eventLogged);
              },
            },
          );
        }
        if (eventLogged || addressRecorded) {
          queryClient.invalidateQueries({ queryKey: ['decisions'] });
          invalidateResolutionState(queryClient);
        }
      })
      .catch((e) => console.warn('[EventActions] audit refresh failed', e));
    if (inList && shown) (shown.writes ??= []).push(writes);
  };

  // The action's own row, or an earlier action's on the post, was not written.
  // Said together, so one never replaces the other. Before the action's toast
  // shows they go on it, except the action's own failure on an action that
  // shows its toast itself, outside a list item (auditSeparate). While a red
  // warning is open they are added to it in place; otherwise they give way to
  // an open toast's Undo or show on their own (showLateResult).
  const reportAuditGaps = (
    shown: ShownToast | undefined,
    inList: boolean,
    eventId: string,
    auditFailed: boolean,
    earlierFailed: boolean,
  ) => {
    if (!auditFailed && !earlierFailed) return;
    if (earlierFailed && shown) shown.earlierFailed = true;
    if (shown && !shown.handle) {
      if (!auditFailed) return;
      if (!shown.auditSeparate || inList) {
        shown.auditFailed = true;
        return;
      }
    }
    const warning = shown?.toast?.variant === 'destructive' ? shown.toast : undefined;
    const handle = shown?.handle;
    if (warning && handle && getToasts().some((t) => t.id === handle.id && t.open)) {
      if (auditFailed) shown.auditFailed = true;
      handle.update({ ...doneWithNotes(warning, shown), id: handle.id });
    } else {
      showLateResult(toast, eventId, gapsAloneToast({
        auditFailed,
        // Already on the coming toast when it has not shown yet.
        earlierFailed: earlierFailed && !(shown && !shown.handle),
        listNotMarked: false,
      }), true);
    }
  };

  // The address write failed. The app shows one toast at a time, so this joins
  // what the action showed rather than replacing it: before the action's toast
  // shows it goes on that toast; while it is open the toast is changed in place;
  // otherwise it has a toast of its own. Where the audit write also failed, the
  // one toast says both.
  const reportListFailure = (shown: ShownToast | undefined, auditFailed: boolean) => {
    if (shown && !shown.handle) {
      shown.listNotMarked = true;
      return;
    }
    const handle = shown?.handle;
    if (shown?.toast && handle && getToasts().some((t) => t.id === handle.id && t.open)) {
      handle.update({ ...withGaps(shown.toast, { auditFailed, earlierFailed: !!shown.earlierFailed, listNotMarked: true }), id: handle.id });
    } else {
      toast(listNotMarkedAloneToast(auditFailed));
    }
  };

  // What an action's toast says, with whatever failed to be recorded before it
  // showed. A list item that was not marked handled leads, and carries the rest.
  const doneWithNotes = (done: DoneToast, shown: ShownToast): DoneToast => withGaps(done, {
    auditFailed: !!shown.auditFailed,
    earlierFailed: !!shown.earlierFailed,
    listNotMarked: !!shown.listNotMarked,
  });

  const showToastFor = (shown: ShownToast) => {
    if (shown.toast) {
      shown.handle = toast(doneWithNotes(shown.toast, shown));
    } else if (shown.listNotMarked || shown.auditFailed || shown.earlierFailed) {
      toast(gapsAloneToast({
        auditFailed: !!shown.auditFailed,
        earlierFailed: !!shown.earlierFailed,
        listNotMarked: !!shown.listNotMarked,
      }));
    }
  };

  // Inside a list item, the toast and done wait for the action's writes.
  const showDone = async (shown: ShownToast) => {
    if (shown.writes) await Promise.all(shown.writes);
    showToastFor(shown);
    onActionComplete?.();
  };

  // The three ways to ban a post carry its id in the mutation variables, as the
  // restore does: the panel stays mounted when the moderator opens another report.
  const banEventMutation = useMutation({
    mutationFn: async (bannedId: string) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const result = await act.hideEvent(bannedId, 'Banned by moderator');
      const shown: ShownToast = {
        auditSeparate: true,
        toast: result.recorded === true
          ? { title: 'Event banned from relay' }
          : { title: 'Event banned; review state not recorded', variant: 'destructive' },
      };
      logAudit(act, {
        targetType: 'event',
        targetId: bannedId,
        action: 'ban_event',
        reason: 'Banned by moderator',
      }, shown);
      return shown;
    },
    onSuccess: async (shown, bannedId) => {
      // Inside a list item the toast waits for the writes, and carries a failure.
      if (shown.writes) await Promise.all(shown.writes);
      showToastFor(shown);
      onEventBanned?.(bannedId);
      onActionComplete?.();
    },
    onError: (error: Error) => {
      toast({ title: 'Failed to ban event', description: error.message, variant: 'destructive' });
    },
  });

  // The post's id travels with the mutation: the panel stays mounted when the
  // moderator opens another report, and onSuccess runs the latest render's props.
  const restoreEventMutation = useMutation({
    mutationFn: async (restoredId: string) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const result = await act.restoreEvent(restoredId, 'Restored by moderator');
      const shown: ShownToast = {
        auditSeparate: true,
        toast: result.recorded === true && result.reconciled !== false
          ? { title: 'Event restored' }
          : {
              title: result.recorded === true
                ? 'Restore recorded; final relay state uncertain'
                : 'Restore applied but not recorded',
              variant: 'destructive',
            },
      };
      logAudit(act, {
        targetType: 'event',
        targetId: restoredId,
        action: 'restore_event',
        reason: 'Restored by moderator',
      }, shown);
      return shown;
    },
    onSuccess: async (shown, restoredId) => {
      if (shown.writes) await Promise.all(shown.writes);
      showToastFor(shown);
      onEventRestored?.(restoredId);
      onActionComplete?.();
    },
    onError: (error: Error) => {
      toast({ title: 'Failed to restore event', description: error.message, variant: 'destructive' });
    },
  });

  const deleteEventMutation = useMutation({
    mutationFn: async (bannedId: string) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      await act.deleteEvent(bannedId, 'Permanently deleted by moderator', pubkey);
      const shown: ShownToast = {
        auditSeparate: true,
        toast: { title: 'Event permanently deleted', description: 'Banned from relay' },
      };
      logAudit(act, {
        targetType: 'event',
        targetId: bannedId,
        action: 'delete_event_permanent',
        reason: 'Permanently deleted (banevent)',
      }, shown);
      return shown;
    },
    onSuccess: async (shown, bannedId) => {
      if (shown.writes) await Promise.all(shown.writes);
      showToastFor(shown);
      onEventBanned?.(bannedId);
      onActionComplete?.();
    },
    onError: (error: Error) => {
      toast({ title: 'Failed to delete event', description: error.message, variant: 'destructive' });
    },
  });

  // A run of writes that stopped after some went through (writeInTurn): the
  // audit log records those, and the error carries the toast holder, so the
  // failure toast can take a failed audit write the way a warning does. Any
  // other error passes through untouched.
  const logPartial = (
    act: ModeratorApi,
    audit: { action: string; reason: (count: number) => string },
  ) => (error: unknown): never => {
    const written = (error as { written?: number } | undefined)?.written ?? 0;
    if (!(error instanceof Error) || written === 0) throw error;
    const partial: ShownToast = {};
    logAudit(act, { targetType: 'event', targetId: eventId, action: audit.action, reason: `${audit.reason(written)}; ${error.message}` }, partial);
    throw Object.assign(error, { partial });
  };

  // Lifts files in turn; a failure after some were lifted is logged and
  // reported as a partial, as a forward action's is.
  const liftEach = (
    hashes: string[],
    apiReason: string,
    act: ModeratorApi,
    audit: { action: string; reason: (count: number) => string },
  ) => writeInTurn(hashes, (hash) => moderateFile(act, hash, 'SAFE', apiReason), 'lifted').catch(logPartial(act, audit));

  // A media action's failure. After a partial write something did change, so it
  // ends through showDone, as the combined delete does on a partial: a failed
  // audit write joins its warning, and onActionComplete reads the media status
  // again. With nothing written, the status is read again here (see recheckMedia).
  const actionFailed = (title: string) => async (error: Error & { partial?: ShownToast }) => {
    const failure: DoneToast = { title, description: error.message, variant: 'destructive' };
    if (error.partial) {
      error.partial.toast = { ...failure, duration: WARNING_DURATION_MS };
      await showDone(error.partial);
    } else {
      recheckMedia();
      toast(failure);
    }
  };

  const blockMediaMutation = useMutation({
    mutationFn: async () => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const result = withUnreadSkipped(await actOnFiles(filesToBlock, (hash) => moderateFile(act, hash, 'PERMANENT_BAN', 'Blocked by moderator'), 'blocked')
        .catch(logPartial(act, { action: 'block_media', reason: (count) => `Blocked ${count} media file(s)` })));
      const shown: ShownToast = { toast: doneToast(`Blocked ${result.changed} media file(s)`, (what) => `Video blocked; ${what} NOT blocked`, result) };
      logAudit(act, {
        targetType: 'event',
        targetId: eventId,
        action: 'block_media',
        reason: withNote(`Blocked ${result.changed} media file(s)`, result.thumbnailNote, unreadNote),
      }, shown);
      return shown;
    },
    onSuccess: showDone,
    onError: actionFailed('Failed to block media'),
  });

  const ageRestrictMutation = useMutation({
    mutationFn: async () => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const result = withUnreadSkipped(await actOnFiles(filesToRestrict, (hash) => moderateFile(act, hash, 'AGE_RESTRICTED', 'Age restricted by moderator'), 'age restricted')
        .catch(logPartial(act, { action: 'age_restrict_media', reason: (count) => `Age restricted ${count} media file(s)` })));
      const shown: ShownToast = { toast: doneToast(`Age restricted ${result.changed} media file(s)`, (what) => `Video age restricted; ${what} NOT age restricted`, result) };
      logAudit(act, {
        targetType: 'event',
        targetId: eventId,
        action: 'age_restrict_media',
        reason: withNote(`Age restricted ${result.changed} media file(s)`, result.thumbnailNote, unreadNote),
      }, shown);
      return shown;
    },
    onSuccess: showDone,
    onError: actionFailed('Failed to age restrict'),
  });

  // Undo of the video files. Thumbnails keep their gate (see gatedVideos), and the
  // toast says how many did.
  const undoVideos = async (
    gated: (status: MediaHashStatus) => boolean,
    state: string,
    title: string,
    apiReason: string,
    audit: { action: string; reason: (count: number) => string },
  ): Promise<ShownToast> => {
    const files = gatedVideos(gated);
    if (files.length === 0) return { toast: { title } };
    const act = api.asModerator(getModeratorToken()); // take the login at the click
    await liftEach(files, apiReason, act, audit);
    const left = leftGatedNote(gatedThumbnailCount(gated), state);
    const note = joinNotes(left, unreadNote);
    // The holder, as for the forward media actions: a failed audit or address
    // write joins this toast instead of replacing it.
    const shown: ShownToast = { toast: note ? { title, description: sentence(note) } : { title } };
    logAudit(act, {
      targetType: 'event',
      targetId: eventId,
      action: audit.action,
      reason: withNote(audit.reason(files.length), left, unreadNote),
    }, shown);
    return shown;
  };

  // A person lifting a thumbnail's own gate. The thumbnail is the whole action
  // here, so a failure fails it.
  const undoThumbnails = async (
    hashes: string[],
    apiReason: string,
    title: (what: string) => string,
    audit: { action: string; reason: (count: number) => string },
  ): Promise<ShownToast> => {
    const act = api.asModerator(getModeratorToken()); // take the login at the click
    await liftEach(hashes, apiReason, act, audit);
    const shown: ShownToast = { toast: { title: sentence(title(thumbnailWord(hashes.length))) } };
    logAudit(act, { targetType: 'event', targetId: eventId, action: audit.action, reason: audit.reason(hashes.length) }, shown);
    return shown;
  };

  const unblockMediaMutation = useMutation({
    mutationFn: () => undoVideos((s) => s.isBlocked, 'blocked', 'Media unblocked', 'Unblocked by moderator',
      { action: 'unblock_media', reason: (count) => `Unblocked ${count} media file(s)` }),
    onSuccess: showDone,
    onError: actionFailed('Failed to unblock media'),
  });

  const removeRestrictionMutation = useMutation({
    mutationFn: () => undoVideos((s) => s.isRestricted, 'restricted', 'Restriction removed', 'Restriction removed by moderator',
      { action: 'remove_restriction', reason: (count) => `Removed restriction from ${count} media file(s)` }),
    onSuccess: showDone,
    onError: actionFailed('Failed to remove restriction'),
  });

  const unblockThumbnailMutation = useMutation({
    mutationFn: () => undoThumbnails(thumbnailsToUnblock, 'Unblocked by moderator', (what) => `${what} unblocked`,
      { action: 'unblock_media', reason: (count) => `Unblocked ${count} thumbnail(s)` }),
    onSuccess: showDone,
    onError: actionFailed('Failed to unblock thumbnail'),
  });

  const unrestrictThumbnailMutation = useMutation({
    mutationFn: () => undoThumbnails(thumbnailsToUnrestrict, 'Restriction removed by moderator', (what) => `Restriction removed from ${what}`,
      { action: 'remove_restriction', reason: (count) => `Removed restriction from ${count} thumbnail(s)` }),
    onSuccess: showDone,
    onError: actionFailed('Failed to remove thumbnail restriction'),
  });

  const deleteMediaMutation = useMutation({
    mutationFn: async () => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const result = await actOnFiles(allFiles, (hash) => deleteFile(act, hash), 'deleted')
        .catch(logPartial(act, { action: 'delete_media', reason: (count) => `Deleted ${count} media file(s)` }));
      const shown: ShownToast = { toast: doneToast(`Deleted ${result.changed} media file(s)`, (what) => `Video deleted; ${what} NOT deleted`, result) };
      logAudit(act, {
        targetType: 'event',
        targetId: eventId,
        action: 'delete_media',
        reason: withNote(`Deleted ${result.changed} media file(s)`, result.thumbnailNote),
      }, shown);
      return shown;
    },
    onSuccess: showDone,
    onError: actionFailed('Failed to delete media'),
  });

  const deleteEventAndMediaMutation = useMutation({
    mutationFn: async (bannedId: string) => {
      const act = api.asModerator(getModeratorToken()); // take the login at the click
      const completed: string[] = [];
      // Shared by both audit writes: the first can settle after the toast too.
      const shown: ShownToast = {};
      try {
        await act.deleteEvent(bannedId, 'Permanently deleted by moderator', pubkey);
        completed.push('event_deleted');
        logAudit(act, { targetType: 'event', targetId: bannedId, action: 'delete_event', reason: 'Permanently deleted (combined)' }, shown, { recordOnList: false });

        const result = await actOnFiles(allFiles, async (hash) => {
          await deleteFile(act, hash);
          completed.push(`media_${hash}`);
        }, 'deleted');
        shown.toast = doneToast('Event and media permanently deleted', (what) => `Event and video deleted; ${what} NOT deleted`, result);
        logAudit(act, { targetType: 'event', targetId: bannedId, action: 'delete_event_and_media', reason: withNote(`Permanently deleted event + ${result.changed} media file(s)`, result.thumbnailNote) }, shown);
        return shown;
      } catch (error) {
        // Reached only when a real action (deleteEvent or a deleteMedia) failed —
        // not the audit log, which runs in its own caught chain. So "media
        // deletion failed" in onError is accurate.
        if (completed.length > 0) {
          logAudit(act, { targetType: 'event', targetId: bannedId, action: 'delete_event_and_media_partial', reason: `Partial delete (completed: ${completed.join(', ')}). Error: ${error instanceof Error ? error.message : 'unknown'}` }, shown);
        }
        throw Object.assign(error instanceof Error ? error : new Error('Unknown error'), { completed, partial: shown });
      }
    },
    onSuccess: async (shown, bannedId) => {
      onEventBanned?.(bannedId);
      await showDone(shown);
    },
    onError: async (error: Error & { completed?: string[]; partial?: ShownToast }, bannedId) => {
      const completed = error.completed ?? [];
      // The event is banned once deleteEvent went through, even if the media
      // deletion after it failed.
      if (completed.includes('event_deleted')) onEventBanned?.(bannedId);
      if (completed.length > 0) {
        // Through the shared holder, so an audit failure joins this warning.
        const shown = error.partial ?? {};
        shown.toast = {
          title: 'Partially completed',
          description: `Event was deleted but media deletion failed: ${error.message}`,
          variant: 'destructive',
          duration: WARNING_DURATION_MS,
        };
        await showDone(shown);
      } else {
        toast({ title: 'Failed to delete', description: error.message, variant: 'destructive' });
      }
    },
  });

  const anyPending = banEventMutation.isPending || restoreEventMutation.isPending ||
    deleteEventMutation.isPending || blockMediaMutation.isPending || ageRestrictMutation.isPending ||
    unblockMediaMutation.isPending || removeRestrictionMutation.isPending ||
    unblockThumbnailMutation.isPending || unrestrictThumbnailMutation.isPending ||
    deleteMediaMutation.isPending || deleteEventAndMediaMutation.isPending;
  // Until the status check answers, a blocked file reads as open, and Age
  // Restrict would weaken it. So the media buttons wait for it.
  const mediaBusy = anyPending || mediaStatusLoading;

  // A button the moderator can see but not use, with the reason on hover or focus.
  const withheld = (icon: ReactNode, className: string | undefined, label: string, reason: string) => (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A disabled button gets no pointer events, so the tooltip hangs on a wrapper. */}
        <span tabIndex={0} className="rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Button variant="outline" className={className} disabled>
            {icon}
            {label}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent><p>{reason}</p></TooltipContent>
    </Tooltip>
  );

  // A default-parameter value applies to `undefined`, not to `null`, so a caller
  // that passes an explicit null keeps it and lands here.
  const banStatusUnknown = isEventBanned === null;

  return (
    <div className="flex flex-wrap gap-2">
      {listVersion && (
        <p role="note" className="basis-full text-xs text-amber-700 dark:text-amber-400">
          {LIST_VERSION_ONLY_NOTE[listVersion]}
        </p>
      )}
      {banStatusUnknown && (
        <p role="status" className="basis-full text-xs text-muted-foreground">
          {statusPending ? 'Checking post status' : 'Post status could not be confirmed'}
        </p>
      )}
      {/* Ban / Restore Event (reversible) */}
      {isEventBanned ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="outline" onClick={() => restoreEventMutation.mutate(eventId)} disabled={anyPending}>
              <Undo2 className="h-4 w-4 mr-1" />
              {restoreEventMutation.isPending ? 'Restoring...' : 'Restore Event'}
            </Button>
          </TooltipTrigger>
          <TooltipContent><p>Restore this event to the relay. Reverses the ban.</p></TooltipContent>
        </Tooltip>
      ) : (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="outline" onClick={() => banEventMutation.mutate(eventId)} disabled={anyPending}>
              <ShieldX className="h-4 w-4 mr-1" />
              {banEventMutation.isPending ? 'Banning...' : 'Ban Event'}
            </Button>
          </TooltipTrigger>
          <TooltipContent><p>Ban this event from the relay. Can be reversed.</p></TooltipContent>
        </Tooltip>
      )}

      {/* Delete Event (irreversible) */}
      {!isEventBanned && (
        <DeleteConfirmDialog
          trigger={
            <Button variant="destructive" disabled={anyPending}>
              <Trash2 className="h-4 w-4 mr-1" />
              Delete Event
            </Button>
          }
          title="Delete Event"
          summary="This will permanently ban the event from the relay. This cannot be undone."
          onConfirm={async () => { await deleteEventMutation.mutateAsync(eventId); }}
          isPending={deleteEventMutation.isPending}
        />
      )}

      {/* Media actions - only when media present */}
      {hasMedia && (
        <>
          <span role="status" className={mediaStatusLoading ? 'self-center text-sm text-muted-foreground' : 'sr-only'}>
            {mediaStatusLoading ? 'Checking media status…' : ''}
          </span>

          {/* Reversible media actions */}
          {hasBlockedMedia && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" className="border-green-500 text-green-600 hover:bg-green-50"
                  onClick={() => unblockMediaMutation.mutate()} disabled={mediaBusy}>
                  <Unlock className="h-4 w-4 mr-1" />
                  {unblockMediaMutation.isPending ? 'Unblocking...' : 'Unblock Media'}
                </Button>
              </TooltipTrigger>
              <TooltipContent><p>Unblock media. Content will be served again.</p></TooltipContent>
            </Tooltip>
          )}

          {offerBlockAgain && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" onClick={() => blockMediaMutation.mutate()} disabled={mediaBusy}>
                  <Video className="h-4 w-4 mr-1" />
                  {blockMediaMutation.isPending ? 'Blocking...' : `Block again (${filesToBlock.length})`}
                </Button>
              </TooltipTrigger>
              <TooltipContent><p>Block the video and its thumbnail again. Use when the thumbnail was missed or failed.</p></TooltipContent>
            </Tooltip>
          )}

          {hasRestrictedMedia && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" className="border-green-500 text-green-600 hover:bg-green-50"
                  onClick={() => removeRestrictionMutation.mutate()} disabled={mediaBusy}>
                  <Unlock className="h-4 w-4 mr-1" />
                  {removeRestrictionMutation.isPending ? 'Removing...' : 'Remove Restriction'}
                </Button>
              </TooltipTrigger>
              <TooltipContent><p>Remove age restriction. Media will be publicly accessible.</p></TooltipContent>
            </Tooltip>
          )}

          {offerRestrictAgain && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" className="border-orange-500 text-orange-600 hover:bg-orange-50"
                  onClick={() => ageRestrictMutation.mutate()} disabled={mediaBusy}>
                  <ShieldAlert className="h-4 w-4 mr-1" />
                  {ageRestrictMutation.isPending ? 'Restricting...' : `Age Restrict again (${filesToRestrict.length})`}
                </Button>
              </TooltipTrigger>
              <TooltipContent><p>Age-restrict the video and its thumbnail again. Use when the thumbnail was missed or failed.</p></TooltipContent>
            </Tooltip>
          )}

          {thumbnailsToUnblock.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" className="border-green-500 text-green-600 hover:bg-green-50"
                  onClick={() => unblockThumbnailMutation.mutate()} disabled={mediaBusy}>
                  <Unlock className="h-4 w-4 mr-1" />
                  {unblockThumbnailMutation.isPending ? 'Unblocking...' : `Unblock thumbnail (${thumbnailsToUnblock.length})`}
                </Button>
              </TooltipTrigger>
              <TooltipContent><p>Unblock the thumbnail only, and serve it to everyone. First check it was not blocked for its own content.</p></TooltipContent>
            </Tooltip>
          )}

          {thumbnailsToUnrestrict.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" className="border-green-500 text-green-600 hover:bg-green-50"
                  onClick={() => unrestrictThumbnailMutation.mutate()} disabled={mediaBusy}>
                  <Unlock className="h-4 w-4 mr-1" />
                  {unrestrictThumbnailMutation.isPending ? 'Removing...' : `Remove thumbnail restriction (${thumbnailsToUnrestrict.length})`}
                </Button>
              </TooltipTrigger>
              <TooltipContent><p>Remove the thumbnail's age restriction only. First check it was not restricted for its own content.</p></TooltipContent>
            </Tooltip>
          )}

          {!hasBlockedMedia && !hasRestrictedMedia && (videoDeleted ? (
            <>
              {withheld(<Video className="h-4 w-4 mr-1" />, undefined, 'Block Media (deleted)', DELETED_REASON)}
              {withheld(<ShieldAlert className="h-4 w-4 mr-1" />, 'border-orange-500 text-orange-600', 'Age Restrict (deleted)', DELETED_REASON)}
            </>
          ) : videoUnreadable ? (
            <>
              {withheld(<Video className="h-4 w-4 mr-1" />, undefined, 'Block Media (status unknown)', UNREADABLE_REASON)}
              {withheld(<ShieldAlert className="h-4 w-4 mr-1" />, 'border-orange-500 text-orange-600', 'Age Restrict (status unknown)', UNREADABLE_REASON)}
            </>
          ) : (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="outline" onClick={() => blockMediaMutation.mutate()} disabled={mediaBusy}>
                    <Video className="h-4 w-4 mr-1" />
                    {blockMediaMutation.isPending ? 'Blocking...' : `Block Media (${filesToBlock.length})`}
                  </Button>
                </TooltipTrigger>
                <TooltipContent><p>Block media by hash. Can be reversed.</p></TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="outline" className="border-orange-500 text-orange-600 hover:bg-orange-50"
                    onClick={() => ageRestrictMutation.mutate()} disabled={mediaBusy}>
                    <ShieldAlert className="h-4 w-4 mr-1" />
                    {ageRestrictMutation.isPending ? 'Restricting...' : `Age Restrict (${filesToRestrict.length})`}
                  </Button>
                </TooltipTrigger>
                <TooltipContent><p>Age-restrict media. Owner can still view, gated for others. Can be reversed.</p></TooltipContent>
              </Tooltip>
            </>
          ))}

          {/* Delete Media (irreversible) */}
          <DeleteConfirmDialog
            trigger={
              <Button variant="destructive" disabled={mediaBusy}>
                <Trash2 className="h-4 w-4 mr-1" />
                {`Delete Media (${fileCount})`}
              </Button>
            }
            title="Delete Media"
            summary={`This will permanently delete ${fileCount} media file(s). This cannot be undone.`}
            onConfirm={async () => { await deleteMediaMutation.mutateAsync(); }}
            isPending={deleteMediaMutation.isPending}
          />

          {/* Delete Event & Media (irreversible, combined) */}
          {!isEventBanned && (
            <DeleteConfirmDialog
              trigger={
                <Button variant="destructive" disabled={mediaBusy}>
                  <Trash2 className="h-4 w-4 mr-1" />
                  Delete Event & Media
                </Button>
              }
              title="Delete Event & Media"
              summary={`This will permanently ban the event from the relay and delete ${fileCount} media file(s). This cannot be undone.`}
              onConfirm={async () => { await deleteEventAndMediaMutation.mutateAsync(eventId); }}
              isPending={deleteEventAndMediaMutation.isPending}
            />
          )}
        </>
      )}
    </div>
  );
}
