// ABOUTME: Aggregates all context needed for moderating a report
// ABOUTME: Combines thread, user stats, reporter info into single hook

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthor } from "@/hooks/useAuthor";
import { useBannedEvent } from "@/hooks/useBannedEvent";
import { useThread } from "@/hooks/useThread";
import { useUserStats } from "@/hooks/useUserStats";
import { useAppContext } from "@/hooks/useAppContext";
import type { NostrEvent } from "@nostrify/nostrify";
import { getReportTag, getReportTagId, getReportTarget } from "../../shared/report-target";
import { canonicalHex64 } from "../../shared/hex-id";
import { isRelayHint } from "../../shared/report-classification";
import { rememberPostAuthor, usePostAuthor } from "@/lib/postAuthors";

// How long the pane waits to learn who wrote the post before it says it
// couldn't. Some of the reads have no time limit of their own.
const AUTHOR_CHECK_LIMIT_MS = 15_000;

// Lowercased when it is a 64-character hex id (#316): cases and the
// active-case lookup hold pubkeys in lowercase, so the account actions and
// the Age Review hand-off must not carry the tag's own spelling. The p tag is
// chosen as the queue chooses one (#160).
function getReportedPubkey(event: NostrEvent): string | null | undefined {
  return getReportTagId(event, 'p');
}

function getRelayHint(event: NostrEvent): string | undefined {
  // From the tag the target came from, so the hint is for that post (#160).
  const eTag = getReportTag(event, 'e');
  // e-tag format: ["e", <event-id>, <relay-url>, <marker>, ...]
  // relay hint is at index 2 if it looks like a relay URL, read as the
  // report-tag card reads it, and trimmed for the fetch.
  const hint = eTag?.[2];
  return isRelayHint(hint) ? hint.trim() : undefined;
}

/**
 * Whether reportedUser.pubkey is known to be the account the report is about.
 * Until 'confirmed', it is only the account the reporter named.
 */
export type AccountCheck = 'confirmed' | 'checking' | 'unconfirmed';

export function useReportContext(report: NostrEvent | null, listOwner?: string) {
  const { config } = useAppContext();
  const apiUrl = config.apiUrl;

  const target = report ? getReportTarget(report) : null;
  const reportedEventId = target?.type === 'event' ? target.value : undefined;
  const taggedPubkey = report ? getReportedPubkey(report) : null;
  const reportedPubkey = listOwner ? canonicalHex64(taggedPubkey) ?? listOwner : taggedPubkey;
  const reporterPubkey = report?.pubkey;
  const relayHint = report ? getRelayHint(report) : undefined;

  // Get thread context if report is about an event
  const thread = useThread(reportedEventId, 3, apiUrl, relayHint);

  // The relay withholds a banned post from the thread read, but the admin read
  // still returns it, and with it the real author. Asked on the same terms as
  // ReportDetail's own read of it, so the two share one request.
  const { data: bannedPost, isLoading: bannedPostLoading } = useBannedEvent(
    reportedEventId,
    !thread.isLoading && !thread.data?.event && !!reportedEventId,
  );
  // Only if it is the post the report names.
  const authorOf = (post: NostrEvent | null | undefined) =>
    post && post.id?.toLowerCase() === reportedEventId ? post.pubkey : undefined;

  // Each post's author, from the last read of it that found it. A re-read can
  // come back with no post (the relay can still withhold it after an
  // Unsuspend, or an earlier ban may have purged it). Falling back to the p tag
  // would move the pane to whatever account the tag names, or to none. The
  // post's id fixes its author, so the one already read still holds. Kept per
  // post, past this pane (lib/postAuthors): a moderator who opens another
  // report and comes back must still find the author here.
  const queryClient = useQueryClient();
  const readAuthor = authorOf(thread.data?.event) || authorOf(bannedPost);
  if (readAuthor && reportedEventId) rememberPostAuthor(queryClient, reportedEventId, readAuthor);
  const knownAuthor = usePostAuthor(queryClient, reportedEventId);
  // Only an author read from the post itself. The p tag is the reporter's
  // claim and isn't verified.
  const postAuthor = readAuthor || knownAuthor;

  // Whether the pane's account is known to be the right one. Always, on a report
  // about an account; on a post, once its author has been read.
  const authorReadsOut = !!reportedEventId && !postAuthor && (thread.isLoading || bannedPostLoading);
  const reportId = report?.id;
  // Reports whose check has ended without an author. It doesn't start over: a
  // failed read tried again would take the warning, and the moderator's place
  // in it, off the screen. A late author still counts.
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const endCheck = (id: string) => setChecked(ids => new Set(ids).add(id));
  useEffect(() => {
    if (!authorReadsOut || !reportId) return;
    const timer = setTimeout(() => endCheck(reportId), AUTHOR_CHECK_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [authorReadsOut, reportId]);
  const accountCheck: AccountCheck = target?.type !== 'event' || postAuthor ? 'confirmed'
    : authorReadsOut && !(reportId && checked.has(reportId)) ? 'checking'
    : 'unconfirmed';
  if (accountCheck === 'unconfirmed' && reportId && !checked.has(reportId)) endCheck(reportId);

  // Get the pubkey of the reported user (from event author or direct p tag)
  const targetPubkey = postAuthor || reportedPubkey;

  // Get reported user's profile and stats
  const reportedUser = useAuthor(targetPubkey || undefined, apiUrl);
  const userStats = useUserStats(targetPubkey || undefined);

  // The reporter's profile isn't returned (ReporterCard looks the reporter up
  // itself), but the lookup still gates isLoading, so the pane waits for it as
  // it always has.
  const reporter = useAuthor(reporterPubkey);

  const isLoading = thread.isLoading || reportedUser.isLoading ||
                    userStats.isLoading || reporter.isLoading;

  const error = thread.error || reportedUser.error ||
                userStats.error || reporter.error;

  return {
    target,
    thread: thread.data,
    /** True only while the thread (event + ancestors) is loading */
    threadLoading: thread.isLoading,
    reportedUser: {
      profile: reportedUser.data?.metadata,
      pubkey: targetPubkey,
      /** Undefined until the profile lookup answers, so no badge claims either way. */
      isFunnelcakeUser: reportedUser.data?.isFunnelcakeUser,
    },
    userStats: userStats.data,
    isLoading,
    error,
    /** The reported post's author, read from the post; undefined until one is read. */
    postAuthor,
    accountCheck,
    /** Relay hint from the report's e-tag, if present */
    relayHint,
    /** The report event's tags, for fallback display when content is unavailable */
    reportTags: report?.tags,
  };
}
