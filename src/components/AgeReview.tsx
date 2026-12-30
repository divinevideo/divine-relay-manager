import { Fragment, useState, useMemo, useEffect, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAdminApi, useApiUrl } from "@/hooks/useAdminApi";
import { ApiError } from "@/lib/adminApi";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Clock, RefreshCw, Filter, AlertTriangle, Search } from "lucide-react";
import { AgeReviewDetail } from "@/components/AgeReviewDetail";
import { ClaimedNip05 } from "@/components/ClaimedNip05";
import { AgeReviewFunnel } from "@/components/AgeReviewFunnel";
import { CreateMinorAccountDialog } from "@/components/CreateMinorAccountDialog";
import { UserIdentifier } from "@/components/UserIdentifier";
import { useIsMobile } from "@/hooks/useIsMobile";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import {
  AGE_BANDS,
  TERMINAL_STATES,
  moderatorDaysRemaining,
  needsDeadlineNotice,
  statesForTab,
  listStateParam,
  type AgeReviewState,
  type AgeBand,
  type AgeReviewCase,
} from "../../shared/age-review";
import { canonicalHex64 } from "../../shared/hex-id";
import { displaySafe } from "@/lib/bidi";

const BAND_LABELS: Record<AgeBand, string> = {
  under_13: "Under 13",
  age_13_15: "13–15",
  age_16_plus_claimed: "16+",
};

const CONTACT_LABELS = {
  queued: 'Age question queued',
  sent: 'Age question sent',
  not_sent: 'Age question not sent',
  unknown: 'Check age question delivery',
  manual: 'Manual age review',
} as const;

const STATE_SHORT: Record<AgeReviewState, string> = {
  open_reported: "Open",
  under_moderator_review: "In Review",
  restricted_pending_user_response: "Pending User",
  restricted_pending_parental_consent: "Pending Parent (retired)",
  restricted_pending_support_email: "Pending Email",
  submitted_for_review: "Submitted",
  needs_follow_up: "Follow-up",
  cleared: "Cleared",
  denied_closed: "Denied",
};

type FilterMode = 'active' | 'closed' | 'all';

// A search the worker read as a name although it looks like a pubkey: its
// bech32 prefix check (npub1 or nprofile1, optionally as a nostr: link) passed
// but decoding failed, or it is 40 or more hex digits but not exactly 64. No
// plausible saved name looks like either, so it was cut short or mistyped.
const PUBKEY_SHAPED = /^(?:nostr:)?(?:npub|nprofile)1|^[0-9a-f]{40,}$/i;

// Search asks the worker, so it waits for typing to pause. The worker refuses a
// one-character name search, which would match nearly every case.
const SEARCH_DEBOUNCE_MS = 250;
const SEARCH_MIN_CHARS = 2;

// How a resolved username relates to its account. The name server answers with
// the CURRENT holder, who need not be the account a case opened about if the
// name changed hands. "Currently belongs to" is claimed only for an exact
// username match; otherwise the worker could not tell which name matched, so
// the wording says only that the query resolves to the account.
function usernameHolder(username: { name: string; exact: boolean }): string {
  return username.exact ? `Username ${username.name} currently belongs to` : `${username.name} resolves to`;
}

// Saved names are account-authored and stored verbatim up to 512 characters;
// each render path cleans and caps its own (worker/src/report-note.ts). React
// escapes markup, so this only drops control characters and bounds the length.
const IDENTITY_MAX_LEN = 80;
function cleanIdentity(value: string | null): string | null {
  if (!value) return null;
  const cleaned = Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  // Counted in code points, so the cut never leaves half of a surrogate pair.
  // An emoji built from several code points (a flag, a family) can still be
  // cut between them, which leaves well-formed text.
  const chars = Array.from(cleaned);
  return chars.length > IDENTITY_MAX_LEN ? `${chars.slice(0, IDENTITY_MAX_LEN).join('')}…` : cleaned;
}

// The identity stored on the case when it opened, every field search matches,
// so the reason a result matched is on screen. Enforcement hides a banned
// account's profile from the relay, so this can be the only name left to
// recognise it by. A `_@` NIP-05 is the domain's root identifier, which
// clients show as the bare domain. Each field is shown in its own isolate
// (StoredIdentity below). The NIP-05 is normally the account's own kind-0
// claim, which nothing here has checked, so it is `claimed`: shown marked
// unverified, as the account surfaces show one through ClaimedNip05. A value
// two fields share shows once, and stays marked if either was the NIP-05.
type StoredField = { text: string; claimed: boolean };
function storedIdentity(c: AgeReviewCase): StoredField[] {
  const nip05 = c.account_nip05?.startsWith('_@') ? c.account_nip05.slice(2) : c.account_nip05;
  const shown: StoredField[] = [];
  for (const [value, claimed] of [[c.account_name, false], [nip05, true], [c.account_vine_username, false]] as const) {
    const text = cleanIdentity(value);
    if (!text) continue;
    const same = shown.find(f => f.text === text);
    if (same) same.claimed ||= claimed;
    else shown.push({ text, claimed });
  }
  return shown;
}

// The fields are account-written and may carry direction controls, so each
// gets its own <bdi>, as ClaimedNip05 does: one field cannot reorder the
// others, including the one the search matched. The line wraps rather than
// truncating, so a long name cannot push the others out of sight.
function StoredIdentity({ fields }: { fields: StoredField[] }) {
  return (
    <div className="text-[11px] text-muted-foreground break-words mb-0.5">
      {fields.map((field, i) => (
        <Fragment key={field.text}>
          {i > 0 && ' · '}
          {field.claimed
            // inline-flex keeps it in the line. One longer than the line ends in
            // an ellipsis before its mark; the hover note holds the saved
            // value, capped at 80 characters like every field.
            ? <ClaimedNip05 nip05={field.text} className="inline-flex max-w-full" />
            : <bdi>{displaySafe(field.text)}</bdi>}
        </Fragment>
      ))}
    </div>
  );
}

export function AgeReview() {
  const api = useAdminApi();
  const apiUrl = useApiUrl();
  const isMobile = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const selectedCaseId = searchParams.get('case');
  // Lowercased when it is a 64-character hex id: cases are stored that way, and
  // the active-case lookup accepts only lowercase hex and matches exactly (#316, #313).
  const rawPubkeyParam = searchParams.get('pubkey');
  const pubkeyParam = rawPubkeyParam === null ? null : canonicalHex64(rawPubkeyParam) ?? rawPubkeyParam;

  // Case selection lives in the URL (?case=<id>) so a report hand-off can
  // deep-link straight to a case; ?pubkey=<hex> is resolved to its active case.
  const setSelectedCaseId = useCallback((id: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (id) next.set('case', id); else next.delete('case');
    next.delete('pubkey');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  const [filterMode, setFilterMode] = useState<FilterMode>('active');
  // Drill-down chip under the tab strip: an exact state within the active view,
  // or null for the whole view. Cleared on tab change (below) because a state
  // from the old view may not belong to the new one.
  const [stateFilter, setStateFilter] = useState<AgeReviewState | null>(null);
  const [bandFilter, setBandFilter] = useState<string>('all');

  // Switching tabs resets the chip: a Closed state left selected while moving to
  // Active would query an empty intersection and read as a bug.
  const selectTab = useCallback((mode: FilterMode) => {
    setFilterMode(mode);
    setStateFilter(null);
  }, []);

  const serverParams = useMemo(() => {
    const params: { state?: string; age_band?: string } = {};
    const state = listStateParam(filterMode, stateFilter);
    if (state) params.state = state;
    if (bandFilter !== 'all') params.age_band = bandFilter;
    return params;
  }, [filterMode, stateFilter, bandFilter]);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['age-review-cases', serverParams],
    queryFn: () => api.getAgeReviewCases(serverParams),
    staleTime: 30_000,
    refetchInterval: 30_000,
  });

  // Search (#446) runs on the worker: the list above is capped at 500 rows
  // (#254), so filtering it here would miss cases. It spans every state and
  // band, so the tab, band and chip filters step aside while it is in use.
  const [searchText, setSearchText] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  // An environment switch clears the cache but does not remount this screen,
  // so a term typed against one API would be searched again on the next. It is
  // cleared during render, before any query runs against the new API.
  const [searchApiUrl, setSearchApiUrl] = useState(apiUrl);
  if (searchApiUrl !== apiUrl) {
    setSearchApiUrl(apiUrl);
    setSearchText('');
    setAppliedSearch('');
  }
  const searchTerm = searchText.trim();
  const searching = searchTerm.length >= SEARCH_MIN_CHARS;
  const waitingForSearch = searching && searchTerm !== appliedSearch;
  useEffect(() => {
    if (!searching) {
      setAppliedSearch('');
      return;
    }
    const timer = setTimeout(() => setAppliedSearch(searchTerm), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searching, searchTerm]);
  const tooShort = searchTerm !== '' && !searching;
  // Keyed under 'age-review-cases' so a case action reconciles its row into the
  // results and refetches them, as it does every list (AgeReviewDetail).
  // Polls like the list: a case opened from the results renders their row.
  const search = useQuery({
    queryKey: ['age-review-cases', { q: appliedSearch }],
    queryFn: () => api.searchAgeReviewCases(appliedSearch),
    enabled: searching && !waitingForSearch,
    staleTime: 30_000,
    refetchInterval: 30_000,
    // Each term is its own entry; drop them once unused instead of keeping
    // every past search's rows for the session (the app default is Infinity).
    gcTime: 5 * 60_000,
  });

  // Keep results hidden while the input and the debounced query differ.
  const searchData = waitingForSearch ? undefined : search.data;
  const searchLoading = waitingForSearch || search.isLoading;
  const searchFailed = !waitingForSearch && search.isError;
  const filteredCases = (searching ? searchData?.cases : data?.cases) ?? [];
  const matched = searchData?.cases.length ?? 0;
  const searchStatus = searchFailed
    ? 'Search failed. Try again.'
    : searchLoading || !searchData
      ? 'Searching every status and age'
      : matched === 0
        // An exact pubkey miss is definitive. A saved-name search sees names saved
        // when each case opened: a failed profile lookup, a later rename or a
        // username that was never in the NIP-05 all leave a case unfindable by
        // name, so an empty result must not read as "no history".
        ? searchData.match === 'pubkey'
          ? 'No age-review case for this account'
          // The name server resolved the username, so the account is known and
          // has no case: say that, not that the name went unmatched. That is
          // today's holder: an earlier one's case can be unfindable by name,
          // since saved names are cleared 30 days after a case closes.
          : searchData.username
            ? `${usernameHolder(searchData.username)} an account with no age-review case, and no case has that name saved. If the username changed hands, search by the earlier account's npub to be sure.`
            // Shaped like a pubkey but not one the worker could read, so it
            // was searched as text: advising "search by npub" would send the
            // moderator back to what they just did.
            : PUBKEY_SHAPED.test(appliedSearch)
              ? "That isn't a valid npub or hex pubkey, so it was searched as a name, and no case has that name saved. Check it was copied in full."
              : 'No case has that name saved. Names are the ones recorded when each case opened, so search by npub or hex pubkey to be sure.'
        : searchData.truncated
          ? searchData.match === 'pubkey'
            ? `Showing the first ${matched} cases for this account.`
            : `Showing the first ${matched} matches. Add more of the name or paste the npub to narrow it.`
          : `${matched} ${matched === 1 ? 'case matches' : 'cases match'}, across every status and age`;
  // The username resolved but no match is its holder's. The worker puts the
  // holder's cases under the cap first, so the holder has none: say so, or a
  // match on another saved name could pass for the username's account. (With
  // no matches at all, the status above already says it.) Like that status, it
  // points to an earlier holder, whose case can be unfindable by name.
  const holderWithoutCase = !searchFailed && matched > 0 && searchData?.username
    && !searchData.cases.some(c => c.pubkey === searchData.username?.pubkey)
    ? searchData.username : null;

  const inFilteredList = filteredCases.find(c => c.id === selectedCaseId) ?? null;
  // Keep the per-case entry the pane falls back to (below) in step with the
  // row it shows. Typing a search hides the list until its results come back,
  // and clearing one returns to a tab that may not hold the case; with that
  // entry empty the pane showed "Select a case" until a read answered, so the
  // detail unmounted, dropping an unsaved resolution note, and the mobile
  // sheet closed. The entry is read again while it stands in (see the
  // fallback read below, and Refresh). Marked stale (updatedAt 0) so that read
  // starts at once: a poll drops the row when another moderator closes the
  // case, and a copy that counted as fresh showed it open for up to 30s more.
  useEffect(() => {
    if (!inFilteredList) return;
    queryClient.setQueryData(['age-review-case', inFilteredList.id], { success: true, case: inFilteredList }, { updatedAt: 0 });
  }, [inFilteredList, queryClient]);

  const { data: activeData, dataUpdatedAt: refreshedAt } = useQuery({
    queryKey: ['age-review-cases', { state: 'active' }],
    queryFn: () => api.getAgeReviewCases({ state: 'active' }),
    staleTime: 30_000,
    refetchInterval: 30_000,
  });

  // Per-state counts for the drill-down chips: one GROUP BY over the whole table
  // (band-scoped to match the list), so counts are exact regardless of the list
  // query's LIMIT. A state with no rows is absent here, hence rendered as 0.
  const { data: countsData, refetch: refetchCounts } = useQuery({
    queryKey: ['age-review-counts', bandFilter],
    queryFn: () => api.getAgeReviewCaseCounts(bandFilter === 'all' ? undefined : { age_band: bandFilter }),
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const stateCounts = countsData?.by_state;
  const chipStates = statesForTab(filterMode);

  // Fallback fetch so a deep-linked case outside the current filter still opens.
  // It polls like the lists while it stands in for them, so a case another
  // moderator or the cron closed does not stay open here with live actions.
  const { data: fetchedCaseData } = useQuery({
    queryKey: ['age-review-case', selectedCaseId],
    // A 404 is definitive (retention deleted the case), so it becomes the data
    // rather than an error: a failed read keeps the row seeded above as its
    // data, and the pane went on showing a deleted case. As data it also stays
    // put through a later failed read.
    queryFn: () => api.getAgeReviewCase(selectedCaseId!).catch((err: unknown) => {
      if (err instanceof ApiError && err.statusCode === 404) return { success: true, case: null };
      throw err;
    }),
    enabled: !!selectedCaseId && !inFilteredList,
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const selectedCase = inFilteredList ?? fetchedCaseData?.case ?? null;

  // Resolve a ?pubkey= hand-off to that pubkey's active case, then normalize the
  // URL to ?case=. Prefer the already-loaded active list; fall back to a direct
  // lookup for a case created just before the 30s-cached list refetches.
  const pubkeyMatch = pubkeyParam
    ? activeData?.cases?.find(c => c.pubkey === pubkeyParam) ?? null
    : null;
  const { data: pubkeyLookup, isFetching: pubkeyFetching, isError: pubkeyLookupFailed } = useQuery({
    queryKey: ['age-review-active-case', pubkeyParam],
    queryFn: () => api.getActiveAgeReviewCase(pubkeyParam!),
    enabled: !!pubkeyParam && !pubkeyMatch,
    staleTime: 30_000,
  });
  const pubkeyResolvedId = pubkeyMatch?.id ?? pubkeyLookup?.case?.id ?? null;
  useEffect(() => {
    if (!pubkeyParam || !pubkeyResolvedId) return;
    // The lookup already returned the full case: seed the per-case cache so
    // the ?case= normalization renders immediately instead of paying a second
    // round-trip (during which the pane regressed to the generic prompt and
    // the mobile sheet bounced closed) — the hand-off's second half.
    const resolvedCase = pubkeyMatch ?? pubkeyLookup?.case;
    if (resolvedCase) {
      // Stamp the seed with the SOURCE's timestamp, not "now": a cron or
      // another moderator can close the case while our lookup entry ages,
      // and a now-stamped seed would re-mark that stale row fresh and block
      // the corrective refetch. Source-stamped, a stale seed still renders
      // instantly and self-corrects in one round-trip (review).
      const sourceUpdatedAt = pubkeyMatch
        ? queryClient.getQueryState(['age-review-cases', { state: 'active' }])?.dataUpdatedAt
        : queryClient.getQueryState(['age-review-active-case', pubkeyParam])?.dataUpdatedAt;
      queryClient.setQueryData(
        ['age-review-case', pubkeyResolvedId],
        { success: true, case: resolvedCase },
        sourceUpdatedAt ? { updatedAt: sourceUpdatedAt } : undefined,
      );
    }
    setSelectedCaseId(pubkeyResolvedId);
  }, [pubkeyParam, pubkeyResolvedId, pubkeyMatch, pubkeyLookup, queryClient, setSelectedCaseId]);

  // A ?pubkey= that resolves to no active case (already cleared/verified, or
  // still being created) gets an explicit empty state, not a blank panel — but
  // only once the active list has loaded and the fallback lookup has settled
  // WITHOUT error (a failed lookup gets its own honest message below).
  const pubkeyUnresolved = !!pubkeyParam && !pubkeyResolvedId
    && activeData !== undefined && !pubkeyFetching && !pubkeyLookupFailed;
  // While the hand-off is still becoming renderable, say so — the generic
  // "Select a case" prompt here read as "nothing happened" to moderators.
  // Keyed on render-readiness (!selectedCase), not just lookup settlement,
  // so the frame between resolution and the ?case= URL rewrite stays covered.
  const pubkeyResolving = !!pubkeyParam && !pubkeyUnresolved && !pubkeyLookupFailed && !selectedCase;

  // The appeal can become urgent between polls even if every row is unchanged.
  const activeCounts = useMemo(() => {
    if (!activeData?.cases) return { total: 0, urgent: 0 };
    if (activeData.total != null && activeData.urgent != null) {
      return { total: activeData.total, urgent: activeData.urgent };
    }
    const urgent = activeData.cases.filter(c => {
      const days = moderatorDaysRemaining(c, refreshedAt);
      return days != null && days <= 2 && (!c.clock_paused || !!c.appeal_deadline_at);
    });
    return { total: activeData.cases.length, urgent: urgent.length };
  }, [activeData, refreshedAt]);

  const listContent = (
    <div className="flex flex-col h-full">
      {/* Filter bar */}
      <div className="shrink-0 p-3 space-y-2 border-b">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4" />
            <span className="font-medium text-sm">
              Age Review
              {activeCounts.total > 0 && (
                <Badge variant="secondary" className="ml-1.5 text-xs">{activeCounts.total}</Badge>
              )}
              {activeCounts.urgent > 0 && (
                <Badge aria-label="Urgent cases" variant="destructive" className="ml-1 text-xs gap-0.5">
                  <AlertTriangle className="h-2.5 w-2.5" />
                  {activeCounts.urgent}
                </Badge>
              )}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <CreateMinorAccountDialog />
            <Button
              variant="ghost"
              size="sm"
              // Refresh both, or the chip counts keep their old numbers beside a
              // freshly refetched list until the 30s interval catches up. While
              // searching, the results are what is on screen, so reload them too.
              // The open case's entry is marked stale as well: if the reload
              // drops the case from the list, it is read again at once.
              onClick={() => {
                refetch();
                refetchCounts();
                if (searching && !waitingForSearch) search.refetch();
                if (selectedCaseId) queryClient.invalidateQueries({ queryKey: ['age-review-case', selectedCaseId] });
              }}
              aria-label="Refresh cases"
              className="h-7"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <div className="relative">
          <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            type="search"
            role="searchbox"
            aria-label="Search age-review cases"
            placeholder="Name, username, npub or hex pubkey"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            className="h-7 pl-7 text-xs"
          />
        </div>

        {tooShort && (
          <p role="status" className="text-xs text-muted-foreground">
            Type at least 2 characters, or paste an npub or hex pubkey
          </p>
        )}
        {searching ? (
          <div role="status" className={`text-xs space-y-1 ${searchFailed ? 'text-red-600' : 'text-muted-foreground'}`}>
            <p>{searchStatus}</p>
            {holderWithoutCase && (
              <p>
                {usernameHolder(holderWithoutCase)} an account with no age-review case. If the username changed hands, search by the earlier account&apos;s npub to be sure.
              </p>
            )}
            {!searchFailed && searchData?.username_lookup === 'unavailable' && (
              // The name server did not answer, so cases findable only through
              // the username are missing; say so rather than imply completeness.
              // With no matches, the status above already says what to try next.
              <p className="text-amber-700 dark:text-amber-400">
                {matched > 0
                  ? 'The username check could not run, so these are matches on saved names only. Search by npub to be sure.'
                  : 'The username check could not run, so only saved names were searched.'}
              </p>
            )}
          </div>
        ) : (
          <>
            <div className="flex gap-2">
              <Tabs value={filterMode} onValueChange={(v) => selectTab(v as FilterMode)} className="flex-1">
                <TabsList className="h-7 w-full">
                  <TabsTrigger value="active" className="text-xs h-6 flex-1">Active</TabsTrigger>
                  <TabsTrigger value="closed" className="text-xs h-6 flex-1">Closed</TabsTrigger>
                  <TabsTrigger value="all" className="text-xs h-6 flex-1">All</TabsTrigger>
                </TabsList>
              </Tabs>

              <Select value={bandFilter} onValueChange={setBandFilter}>
                {/* w-auto (not a fixed w-24) so "All ages" shows in full instead of
                    clipping to "All…". */}
                <SelectTrigger className="h-7 w-auto text-xs gap-1">
                  <Filter className="h-3 w-3" />
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all" className="text-xs">All ages</SelectItem>
                  {AGE_BANDS.map((band) => (
                    <SelectItem key={band} value={band} className="text-xs">
                      {BAND_LABELS[band]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Drill-down chips: narrow the active view to one state. "All" clears
                the drill-down; clicking the active chip again toggles it off. Every
                view spans at least two states (Active 7, Closed 2, All 9), so the
                row is unconditional. */}
            <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by case status">
              <button
                type="button"
                onClick={() => setStateFilter(null)}
                aria-pressed={stateFilter === null}
                className={`text-[10px] h-5 px-1.5 rounded-full border transition-colors ${
                  stateFilter === null
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'border-input text-muted-foreground hover:bg-muted'
                }`}
              >
                All
              </button>
              {chipStates.map((s) => {
                const selected = stateFilter === s;
                return (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setStateFilter(selected ? null : s)}
                    aria-pressed={selected}
                    className={`inline-flex items-center gap-1 text-[10px] h-5 px-1.5 rounded-full border transition-colors ${
                      selected
                        ? 'bg-primary text-primary-foreground border-primary'
                        : 'border-input text-muted-foreground hover:bg-muted'
                    }`}
                  >
                    <span>{STATE_SHORT[s]}</span>
                    {stateCounts && (
                      <span className="tabular-nums opacity-70">{stateCounts[s] ?? 0}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* Case list. Radix wraps the viewport's content in a display:table div,
          which is never narrower than its widest row, so one wide row (a long
          saved name on a search result, or a full npub) pushed every row's
          dates off the card. Block it, as Reports does. */}
      <ScrollArea className="flex-1 [&>[data-radix-scroll-area-viewport]>div]:!block">
        {(searching ? searchLoading : isLoading) ? (
          <div className="p-3 space-y-2">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-16 w-full" />
            ))}
          </div>
        ) : searching && filteredCases.length === 0 ? (
          // The status line above says why: no match, or the search failed.
          null
        ) : !searching && isError ? (
          <div className="p-3 text-sm text-red-600">Failed to load cases</div>
        ) : filteredCases.length === 0 ? (
          <div className="p-6 text-center text-sm text-muted-foreground">
            {stateFilter
              ? `No “${STATE_SHORT[stateFilter]}” cases`
              : `No ${filterMode === 'all' ? '' : filterMode} cases`}
          </div>
        ) : (
          <div className="divide-y">
            {filteredCases.map((c) => {
              const days = moderatorDaysRemaining(c);
              const isUrgent = days != null && days <= 2 && (!c.clock_paused || !!c.appeal_deadline_at) && !TERMINAL_STATES.includes(c.state);
              const isSelected = selectedCaseId === c.id;

              return (
                <button
                  key={c.id}
                  className={`w-full text-left px-3 py-2.5 hover:bg-muted/50 transition-colors ${
                    isSelected ? 'bg-muted' : ''
                  } ${isUrgent ? 'border-l-2 border-l-red-500' : ''}`}
                  onClick={() => setSelectedCaseId(c.id)}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 mb-0.5">
                        {/* min-w-0, so a full npub (no profile, or one hidden by
                            enforcement) truncates instead of running over the dates. */}
                        <UserIdentifier pubkey={c.pubkey} variant="compact" showAvatar={false} linkToProfile={false} className="text-xs min-w-0" />
                      </div>
                      {searching && storedIdentity(c).length > 0 && <StoredIdentity fields={storedIdentity(c)} />}
                      {searching && searchData?.username && c.pubkey === searchData.username.pubkey && (
                        // The current holder, who need not be the account the case
                        // opened about if the username has changed hands. It wraps
                        // like the line above, so the qualifier is never cut off.
                        <div className="text-[11px] text-muted-foreground break-words mb-0.5">
                          {usernameHolder(searchData.username)} this account{searchData.username.exact ? '' : ' on the name server'}
                        </div>
                      )}
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Badge variant="outline" className="text-[10px] h-4 px-1">
                          {STATE_SHORT[c.state]}
                        </Badge>
                        <Badge variant="outline" className="text-[10px] h-4 px-1">
                          {BAND_LABELS[c.suspected_age_band]}
                        </Badge>
                        {c.age_check_status && (
                          <Badge variant={c.age_check_status === 'unknown' || c.age_check_status === 'not_sent' ? 'destructive' : 'outline'}>
                            {CONTACT_LABELS[c.age_check_status]}
                          </Badge>
                        )}
                        {c.state === 'open_reported' && c.age_check_status === 'sent' && (
                          c.age_check_ticket_id
                            ? <Badge>Check Support #{c.age_check_ticket_id}</Badge>
                            : c.age_check_followup === 1 && <Badge>Check Support · 48h without a match</Badge>
                        )}
                        {needsDeadlineNotice(c) && <Badge variant="destructive">Check notice</Badge>}
                        {c.appeal_deadline_at ? (
                          <Badge className="text-[10px] h-4 px-1">Appealed</Badge>
                        ) : c.clock_paused ? (
                          <Badge variant="outline" className="text-[10px] h-4 px-1 gap-0.5">
                            ⏸ Paused
                          </Badge>
                        ) : null}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      {days != null && !TERMINAL_STATES.includes(c.state) && (
                        <div className={`text-[10px] ${isUrgent ? 'text-red-600 font-medium' : 'text-muted-foreground'}`}>
                          {days <= 0 ? (c.appeal_deadline_at ? 'Appeal overdue' : 'Expired') : `${Math.ceil(days)}d`}
                        </div>
                      )}
                      <div className="text-[10px] text-muted-foreground">
                        {new Date(c.created_at).toLocaleDateString()}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </ScrollArea>
    </div>
  );

  const detailContent = selectedCase ? (
    <AgeReviewDetail caseData={selectedCase} />
  ) : pubkeyResolving ? (
    <div className="flex items-center justify-center h-full gap-2 text-sm text-muted-foreground">
      <RefreshCw className="h-4 w-4 animate-spin" />
      Opening this account&apos;s age-review case…
    </div>
  ) : pubkeyParam && pubkeyLookupFailed ? (
    <div className="flex items-center justify-center h-full p-6 text-center text-sm text-muted-foreground">
      Couldn&apos;t look up this account&apos;s case — the lookup failed. Retry from the report, or check the case list.
    </div>
  ) : pubkeyUnresolved ? (
    <div className="flex items-center justify-center h-full p-6 text-center text-sm text-muted-foreground">
      No active age-review case for this account. It may already be resolved (for example a verified minor), or the case is still being created — refresh in a moment.
    </div>
  ) : (
    <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
      Select a case to view details
    </div>
  );

  if (isMobile) {
    return (
      <Card className="h-full flex flex-col overflow-hidden">
        {listContent}
        <Sheet open={!!selectedCase || pubkeyUnresolved || pubkeyResolving || (!!pubkeyParam && pubkeyLookupFailed)} onOpenChange={() => setSelectedCaseId(null)}>
          <SheetContent side="bottom" className="h-[80vh] p-0">
            {detailContent}
          </SheetContent>
        </Sheet>
      </Card>
    );
  }

  return (
    <div className="h-full flex flex-col gap-4">
      {/* Funnel is desktop-only in v1; the mobile branch above is unchanged. */}
      <AgeReviewFunnel />
      <div className="flex-1 min-h-0 flex gap-4">
        <Card className="w-[360px] shrink-0 flex flex-col overflow-hidden">
          {listContent}
        </Card>
        <Card className="flex-1 overflow-hidden">
          {detailContent}
        </Card>
      </div>
    </div>
  );
}
