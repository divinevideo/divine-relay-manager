import type { BulkNote } from './bulk-moderation';

export const AGE_BANDS = ['under_13', 'age_13_15', 'age_16_plus_claimed'] as const;
export type AgeBand = typeof AGE_BANDS[number];

// How a `cleared` case was resolved (#192). `cleared` alone is overloaded: a
// confirmed 13-15 minor and a dismissed report both end there, and only the
// former may confer durable protected-minor status.
export const CLEAR_RESOLUTIONS = ['approved_minor', 'not_minor'] as const;
export type ClearResolution = typeof CLEAR_RESOLUTIONS[number];
export function isClearResolution(value: unknown): value is ClearResolution {
  return typeof value === 'string' && (CLEAR_RESOLUTIONS as readonly string[]).includes(value);
}

// States match MinorReviewCaseState from divine-mobile PR #3531
export const AGE_REVIEW_STATES = [
  'open_reported',
  'under_moderator_review',
  'restricted_pending_user_response',
  'restricted_pending_parental_consent',
  'restricted_pending_support_email',
  'submitted_for_review',
  'needs_follow_up',
  'cleared',
  'denied_closed',
] as const;
export type AgeReviewState = typeof AGE_REVIEW_STATES[number];

export const TERMINAL_STATES: readonly AgeReviewState[] = ['cleared', 'denied_closed'];

export const ACCOUNT_RESTRICTED_AGE_REVIEW_STATES = [
  'restricted_pending_user_response',
  'restricted_pending_parental_consent',
  'restricted_pending_support_email',
] as const satisfies readonly AgeReviewState[];

export function isAccountRestrictedAgeReviewState(state: AgeReviewState): boolean {
  return ACCOUNT_RESTRICTED_AGE_REVIEW_STATES.includes(
    state as typeof ACCOUNT_RESTRICTED_AGE_REVIEW_STATES[number]
  );
}

// The moderator queue's top axis. Kept as three coarse views; the per-state
// chips below the tabs sub-divide within whichever one is active.
export type AgeReviewListView = 'active' | 'closed' | 'all';

// The non-terminal states, in canonical order — everything the Active view
// lists. Derived from AGE_REVIEW_STATES minus the terminal ones so a new state
// joins Active automatically unless it is added to TERMINAL_STATES.
export const ACTIVE_AGE_REVIEW_STATES: readonly AgeReviewState[] =
  AGE_REVIEW_STATES.filter((s) => !TERMINAL_STATES.includes(s));

/** The states a queue view drills into, for the per-state chip filter under the
 * tab strip: Active spans the non-terminal states, Closed the terminal ones,
 * All every state. One source for both the chip row and each view's total. */
export function statesForTab(view: AgeReviewListView): readonly AgeReviewState[] {
  if (view === 'closed') return TERMINAL_STATES;
  if (view === 'active') return ACTIVE_AGE_REVIEW_STATES;
  return AGE_REVIEW_STATES;
}

/** The `state` param for GET /api/age-review/cases given the active view and an
 * optional drill-down chip. A chip is an exact state that overrides the view.
 * 'active' and 'closed' are themselves accepted filters; 'all' means no filter. */
export function listStateParam(
  view: AgeReviewListView,
  chip: AgeReviewState | null,
): string | undefined {
  if (chip) return chip;
  return view === 'all' ? undefined : view;
}

/** Fold a `SELECT state, COUNT(*) AS n ... GROUP BY state` result into a
 * per-state count map. Drives the queue's drill-down chip counts, computed
 * server-side so they are exact regardless of the list query's LIMIT. */
export function foldByState(rows: Iterable<{ state: string; n: number }>): Record<string, number> {
  const by_state: Record<string, number> = {};
  for (const row of rows) by_state[row.state] = (by_state[row.state] ?? 0) + (Number(row.n) || 0);
  return by_state;
}

/** Response body for GET /api/age-review/counts. */
export interface AgeReviewCountsResponse {
  success: boolean;
  by_state: Record<string, number>;
}

/** POST /api/age-review/search: cases across every state and band, open first.
 *  `truncated` means more cases matched than the worker returns. `match` says
 *  how the query was read: an exact pubkey, or the names saved on each case. */
export interface AgeReviewSearchResponse {
  success: boolean;
  cases: AgeReviewCase[];
  truncated: boolean;
  match: 'pubkey' | 'name';
  /** A name query is also tried as a Divine username through NIP-05.
   *  'skipped': not a username-shaped query, a pubkey query, or no NIP05_DOMAIN.
   *  'unavailable': the lookup failed or timed out; results are saved names only. */
  username_lookup: 'found' | 'not_found' | 'unavailable' | 'skipped';
  /** The username and the account that holds it NOW, which need not be the
   *  account a case was opened about if the name changed hands. `exact` is
   *  false when the name server may have matched a different spelling (a
   *  dotted query, styled or fullwidth letters it folds to plain ones, or an
   *  invisible character it drops), so the client does not claim that
   *  username is held. */
  username: { name: string; pubkey: string; exact: boolean } | null;
}

export type ResponseClockState = 'running' | 'paused' | 'expired' | 'not_applicable' | 'unknown';

export interface MinorReviewResponseDeadline {
  clock: ResponseClockState;
  /** Server time captured for this response, for offsetting an inaccurate device clock. */
  serverNow: string | null;
  /** Present only while the clock is running or has expired. */
  deadlineAt: string | null;
  pausedAt: string | null;
  remainingDaysWhenPaused: number | null;
}

type MobileMinorReviewCase = {
  id: string;
  state: AgeReviewState;
  suspectedAgeBand: AgeBand;
  allowedResolution: ResolutionType;
  instructions: string | null;
  supportEmail: string;
  moderationConversationPubkey: string | null;
  moderationConversationId: string | null;
  responseDeadline: MinorReviewResponseDeadline;
};

export type ModerationStatusResponse =
  | { restriction: { status: 'active' }; minorReviewCase?: MobileMinorReviewCase }
  | { restriction: { status: 'restricted_minor_review' }; minorReviewCase: MobileMinorReviewCase };

/** Normalize stored ISO or SQLite datetime values to absolute UTC ISO-8601. */
export function toUtcIso(value: string | null): string | null {
  if (!value) return null;

  const sqliteMatch = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)$/.exec(value);
  const normalized = sqliteMatch ? `${sqliteMatch[1]}T${sqliteMatch[2]}Z` : value;
  const millis = Date.parse(normalized);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

export function deriveResponseClock(
  c: Pick<AgeReviewCase, 'state' | 'deadline_at' | 'clock_paused' | 'clock_paused_at' | 'remaining_days_when_paused'>,
  now: Date,
): MinorReviewResponseDeadline {
  const serverNow = Number.isFinite(now.getTime()) ? now.toISOString() : null;
  const empty = (clock: ResponseClockState): MinorReviewResponseDeadline => ({
    clock,
    serverNow,
    deadlineAt: null,
    pausedAt: null,
    remainingDaysWhenPaused: null,
  });

  if (!isAccountRestrictedAgeReviewState(c.state)) return empty('not_applicable');

  if (c.clock_paused !== 0 && c.clock_paused !== 1) return empty('unknown');

  const deadlineAt = toUtcIso(c.deadline_at);
  if (c.clock_paused === 1) {
    const pausedAt = toUtcIso(c.clock_paused_at);
    const remaining = c.remaining_days_when_paused;
    if (!deadlineAt || !pausedAt || remaining == null || !Number.isFinite(remaining) || remaining < 0) {
      return empty('unknown');
    }
    return {
      clock: 'paused',
      serverNow,
      deadlineAt: null,
      pausedAt,
      remainingDaysWhenPaused: remaining,
    };
  }

  if (
    !deadlineAt ||
    c.clock_paused_at !== null ||
    c.remaining_days_when_paused !== null ||
    !Number.isFinite(now.getTime())
  ) return empty('unknown');

  return {
    clock: Date.parse(deadlineAt) <= now.getTime() ? 'expired' : 'running',
    serverNow,
    deadlineAt,
    pausedAt: null,
    remainingDaysWhenPaused: null,
  };
}

export const VALID_TRANSITIONS: Record<AgeReviewState, readonly AgeReviewState[]> = {
  open_reported: ['under_moderator_review', 'restricted_pending_user_response', 'restricted_pending_support_email', 'cleared', 'denied_closed'],
  under_moderator_review: ['restricted_pending_user_response', 'restricted_pending_support_email', 'needs_follow_up', 'cleared', 'denied_closed'],
  restricted_pending_user_response: ['restricted_pending_parental_consent', 'restricted_pending_support_email', 'submitted_for_review', 'needs_follow_up', 'cleared', 'denied_closed'],
  restricted_pending_parental_consent: ['submitted_for_review', 'needs_follow_up', 'cleared', 'denied_closed'],
  restricted_pending_support_email: ['submitted_for_review', 'needs_follow_up', 'cleared', 'denied_closed'],
  submitted_for_review: ['under_moderator_review', 'needs_follow_up', 'cleared', 'denied_closed'],
  needs_follow_up: ['under_moderator_review', 'cleared', 'denied_closed'],
  cleared: [],
  denied_closed: [],
};

/** The restricted state a moderator's Restrict enters for a band: a 13-15 account is
 * asked to respond in the app; an under-13 or claimed 16+ account goes to support. */
export function restrictionStateForBand(
  band: AgeBand,
): 'restricted_pending_user_response' | 'restricted_pending_support_email' {
  switch (band) {
    case 'under_13':
    case 'age_16_plus_claimed':
      return 'restricted_pending_support_email';
    case 'age_13_15':
      return 'restricted_pending_user_response';
  }
}

/** The decision rows a moderator's restrict, clear and deny write on the account. The Reports
 * queue counts them as a person handling the account's under-16 reports. */
export const AGE_REVIEW_DECISION_ACTION = {
  restricted: 'age_review_restricted',
  cleared: 'age_review_cleared',
  denied: 'age_review_denied',
} as const;
export const AGE_REVIEW_DECISION_ACTIONS: readonly string[] = Object.values(AGE_REVIEW_DECISION_ACTION);

export const RESOLUTION_TYPES = [
  'support_email_only',
  'parent_video_or_email',
  'support_review_only',
] as const;
export type ResolutionType = typeof RESOLUTION_TYPES[number];

export const AGE_REVIEW_ACTION = {
  caseCreated: 'age_review_case_created',
  stateChanged: 'age_review_state_changed',
  clockPaused: 'age_review_clock_paused',
  clockResumed: 'age_review_clock_resumed',
  caseClosed: 'age_review_case_closed',
} as const;

export const DEADLINE_DAYS = 15;

/** Where a person under age review contacts Divine: the app's moderation status and the restriction message. */
export const AGE_REVIEW_SUPPORT_EMAIL = 'contact@divine.video';

export function defaultResolutionForBand(band: AgeBand): ResolutionType {
  switch (band) {
    case 'under_13': return 'support_email_only';
    case 'age_13_15': return 'parent_video_or_email';
    case 'age_16_plus_claimed': return 'support_review_only';
  }
}

export function getDaysRemaining(c: AgeReviewCase): number | null {
  if (c.clock_paused && c.remaining_days_when_paused != null) {
    return c.remaining_days_when_paused;
  }
  if (!c.deadline_at) return null;
  return (new Date(c.deadline_at).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
}

// An appeal pauses the person's response clock, never the moderator's.
export function moderatorDaysRemaining(c: AgeReviewCase, now = Date.now()): number | null {
  return c.appeal_deadline_at
    ? (Date.parse(c.appeal_deadline_at) - now) / 86400000
    : getDaysRemaining(c);
}

// An older Worker can take parent contact during rollback without knowing
// about appeals. Recognize that pause without a second write to its case.
export function appealOwnsPause(c: AgeReviewCase): boolean {
  return c.appeal_pause_from === c.state;
}

export function needsDeadlineNotice(c: AgeReviewCase): boolean {
  return !!c.pending_notice_deadline && c.pending_notice_deadline === c.deadline_at
    && !c.clock_paused && !c.appeal_deadline_at && isAccountRestrictedAgeReviewState(c.state);
}

// Undo can give a restricted person a new date to act by. A separate pause
// or an already exhausted window does not start a new response period.
export function undoRestartsResponse(c: AgeReviewCase): boolean {
  return appealOwnsPause(c) && isAccountRestrictedAgeReviewState(c.state)
    && (c.remaining_days_when_paused ?? 0) > 0;
}

export interface AgeReviewCase {
  age_check_status?: 'queued' | 'unknown' | 'sent' | 'not_sent' | 'manual' | null;
  age_check_at?: string | null;
  age_check_ticket_id?: number | null;
  age_check_followup?: number;
  id: string;
  pubkey: string;
  reporter_pubkey: string | null;
  report_id: string | null;
  suspected_age_band: AgeBand;
  state: AgeReviewState;
  allowed_resolution: ResolutionType;
  parent_contact_email: string | null;
  deadline_at: string | null;
  appeal_deadline_at?: string | null;
  appeal_pause_from?: AgeReviewState | null;
  pending_notice_deadline?: string | null;
  clock_paused: number;
  clock_paused_at: string | null;
  remaining_days_when_paused: number | null;
  moderator_pubkey: string | null;
  resolution_note: string | null;
  last_alerted_at: string | null;
  zendesk_ticket_id: number | null;
  created_via: string | null;
  greenlight_requested_at?: string | null;
  /** First moderator state transition; independent of optional attribution. */
  moderation_started_at?: string | null;
  claim_link_url: string | null;
  claim_link_expires_at: string | null;
  /** Added by the retention rollout; optional for older worker responses. */
  closed_at?: string | null;
  redacted_at?: string | null;
  /** Set when a case is cleared (#192). Null on cases cleared before it existed. */
  clear_resolution?: ClearResolution | null;
  /**
   * Human-readable identity for the reported account, captured when the case was
   * created. Enforcement hides a suspended account's content from relay queries,
   * so these cannot be resolved on read after the fact.
   *
   * identity_captured_at is stamped whenever the lookup reached a confirmed
   * answer, including a confirmed "this account has no profile". Null means no
   * confirmed answer -- the lookup never ran, or it ran and timed out, errored,
   * or found no relay configured. Either way the row is still worth re-querying,
   * which is what the backfill keys on; null never means "looked and found
   * nothing".
   */
  account_name: string | null;
  account_nip05: string | null;
  account_vine_username: string | null;
  identity_captured_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

// --- Case-update enforcement contract (shared by the worker API and the admin client) ---

/**
 * Per-leg enforcement outcome.
 *
 * `not_applicable` is a leg that had nothing to act on: the subject has no
 * Divine login, so there is no Keycast account to change. Distinct from `failed`
 * (something broke and enforcement is short) and from `not_attempted` (the
 * transition does not call for this leg at all). Additive member: payloads
 * from an older worker still type-check.
 */
export type EnforcementLegStatus = 'not_attempted' | 'ok' | 'failed' | 'not_applicable';

/**
 * What became of a case's message to the person (AgeReviewEnforcement.noticeOutcome):
 * - sent: moderation-service confirmed it was sent.
 * - unconfirmed: it was sent for, but not confirmed; it may have gone out.
 * - pending: still sending when the response went. Check account history for confirmation.
 * - skipped: nothing was sent, because it would not have been true (the account is not
 *   restored, or the deny made no new ban).
 * - unchecked: nothing was sent, because the relay could not be read to tell which.
 */
export type CaseNoticeOutcome = 'sent' | 'unconfirmed' | 'pending' | 'skipped' | 'unchecked';

// Per-leg outcome of the enforcement a case update triggers: relay suspend/ban,
// bulk media/content action, and Keycast account status.
export interface AgeReviewEnforcement {
  relay: EnforcementLegStatus;
  relayError?: string;
  bulk: EnforcementLegStatus;
  bulkError?: string;
  /** Files the bulk action left for a person (#299; see BulkNote): files a
   * clear left hidden, and other accounts' files. Not a failure of the leg.
   * Sent only when there are any, and only by a worker that has notes, so an
   * older client ignores it and an older worker's payload simply lacks it. */
  bulkNotes?: BulkNote[];
  /** Every failure line of a failed bulk leg (#299), for the case screen's
   * panel; bulkError carries only the first three. Sent only when there are any. */
  bulkFailures?: string[];
  keycast: EnforcementLegStatus;
  keycastError?: string;
  /** The message to the person about the case's outcome: restricted (and what to do), restored on a
   * clear, or banned on a deny. 'ok' only when moderation-service confirmed it was sent. Not an enforcement leg: it never makes
   * enforcementComplete false. Optional so payloads from an older worker still type-check. */
  notice?: EnforcementLegStatus;
  /** What became of that message, more precisely than `notice`, which a worker still sets for an
   * older client. Sent only when a message was considered (a restrict, clear or deny with a
   * sender), so an older worker's payload lacks it and the client falls back to `notice`. */
  noticeOutcome?: CaseNoticeOutcome;
  /** The moderator decision row on the account (AGE_REVIEW_DECISION_ACTION) that lets the Reports
   * queue count the account's under-16 reports as handled. Not an enforcement leg. Optional so
   * payloads from an older worker still type-check. */
  decision?: EnforcementLegStatus;
  /** Keycast verified_minor clear on revoke/deny (issue #147). Optional so
   * payloads from an older worker still type-check. */
  keycastMinorClear?: EnforcementLegStatus;
  keycastMinorClearError?: string;
  /** Durable protected-subject clear. It precedes the Keycast projection clear. */
  subjectClear?: EnforcementLegStatus;
  subjectClearError?: string;
  /** Protected-minor subject recorded with an approval; atomic with the case update and
   * observed from the batch: `failed` when the batch armed no projection job (#192). */
  subjectActivate?: EnforcementLegStatus;
  subjectActivateError?: string;
  /** Keycast verified_minor set on approval; retried by the projection cron (#192). */
  keycastMinorSet?: EnforcementLegStatus;
  keycastMinorSetError?: string;
  /** The set failed because keycast refuses to flag a row without login credentials
   * (409 account_unclaimed). The job is settled and retried hourly, so the flag
   * is set once the account is claimed (#304). */
  keycastMinorSetUnclaimed?: boolean;
}

// Response body for a case GET/PATCH. On a partial-enforcement PATCH the worker
// returns HTTP 207 with `enforcementComplete: false`. `enforcement` is optional
// so an older client still works against a worker that predates this contract.
export interface AgeReviewCaseResponse {
  success: boolean;
  case: AgeReviewCase;
  keycastUpdated?: boolean;
  bulkActionTriggered?: string;
  enforcementComplete?: boolean;
  enforcement?: AgeReviewEnforcement;
}

// Greenlight consent funnel: moderation (D1) outcome counts for one age band.
export interface FunnelModerationCounts {
  in_progress: number;
  approved: { total: number; restored: number; new_minor: number };
  denied_expired: number;
}

// Exact Zendesk Search queries behind each helpdesk funnel stage. Single source
// of truth: the worker counts with these, and the UI surfaces them verbatim in
// tooltips, so the displayed criteria can never drift from what is counted.
// Reports vs requests are a clean partition of all `age-review` tickets: a
// third-party in-app report carries `age-review` only, while a parent/teen who
// reaches the helpdesk also carries `age-review-response`. Not band-filtered
// (Zendesk does not tag age band), so these count all ages.
export const FUNNEL_ZENDESK_QUERIES = {
  reports_in: 'type:ticket tags:age-review -tags:age-review-response',
  requests_in: 'type:ticket tags:age-review-response',
  video_received: 'type:ticket tags:consent_video_received',
} as const;

// Full funnel payload returned by GET /api/age-review/funnel. Helpdesk counts
// are nullable: a Zendesk failure nulls that half while moderation still returns.
export interface AgeReviewFunnelResponse {
  success: boolean;
  age_band: AgeBand;
  helpdesk: {
    source: 'zendesk';
    band_scope: 'all_bands';
    reports_in: number | null;
    requests_in: number | null;
    video_received: number | null;
  };
  moderation: FunnelModerationCounts & { source: 'd1'; band_scope: AgeBand };
  generated_at: string;
}
