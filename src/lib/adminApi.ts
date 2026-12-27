// ABOUTME: API client for the Divine Relay Admin Worker
// ABOUTME: Handles signing, publishing events, and NIP-86 relay management via the server-side Worker
// ABOUTME: All functions accept apiUrl as first parameter to support environment switching

import type { NostrEvent } from "@nostrify/nostrify";
import {
  VALID_BULK_ACTIONS,
  type BulkAction,
  type BulkModerateResult,
  type BulkJob,
  type BulkJobStatus,
  type BulkEnqueueResponse,
  type BulkKindCounts,
  type BulkNote,
  type BulkNotesPage,
  KIND_COUNTS_REQUEST_TIMEOUT_MS,
} from "../../shared/bulk-moderation";
import {
  extractMediaFiles as extractSharedMediaFiles,
  extractMediaHashes as extractSharedMediaHashes,
  type MediaFiles,
} from "../../shared/media-hashes";
import type { AgeReviewCaseResponse, AgeReviewSearchResponse } from "../../shared/age-review";
import { REOPENED_ACTION, type HandlingRow } from "../../shared/handling";
import type { SexualCase } from "../../shared/sexual-quarantine";
import { isStringTag } from "../../shared/report-target";
import type {
  SuspensionDuration, TimedSuspensionList, TimedSuspensionView, UnbanSuspensionChoice, UnbanSuspensionState,
} from "../../shared/suspension";
import type { SuspensionMessage } from "../../shared/suspension-message";
import { readPreviewFailure, type PreviewFailure, type SuspensionPreviewAnswer } from '../../shared/suspension-preview';
import { handleLoginRefusal, isModeratorLoginRequired } from "./moderatorLoginRequired";
import { isSameOriginApi } from "./sameOriginApi";
import type {
  SuspendedAccountRequest,
  SuspendedAccountResponse,
  SuspendedEventRequest,
  SuspendedEventResponse,
} from "../../shared/suspended-content";

// The moderator's Divine login token, sent on every write. The worker verifies it
// and records that moderator (it never reads one from a body), and refuses a
// write without it once REQUIRE_MODERATOR_LOGIN is on.
export interface LoginOpts {
  loginToken?: string;
}

const MODERATOR_LOGIN_HEADER = 'X-Divine-Login-Token';

// Exported for the few components that send a write with fetch directly
// rather than through useAdminApi's asModerator.
export function loginHeader(loginToken: string | undefined): Record<string, string> {
  return loginToken ? { [MODERATOR_LOGIN_HEADER]: loginToken } : {};
}

// A moderator named in a body is ignored by the worker. Dropped here as well, so
// a caller that still passes one (an untyped call, a stale object) sends none.
function withoutModerator<T extends object>(body: T): T {
  const { moderatorPubkey: _m, moderator_pubkey: _mp, actor: _a, ...rest } = body as Record<string, unknown>;
  return rest as T;
}

export interface SexualQuarantineAudit { at: number; action: string; revision?: number; actor?: string; reason?: string; id?: string; pubkey?: string }
const SEXUAL_QUARANTINE = '/api/report-watcher/sexual-quarantine';
export const getSexualQuarantineCases = (apiUrl: string, cursor?: string) =>
  apiRequest<{ cases: SexualCase[]; nextCursor?: string }>(apiUrl, SEXUAL_QUARANTINE + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''), 'GET');
// `snapshot: true` asks for a suspended author's snapshot, which the worker
// serves only to a verified login and records as a view; pass the login with it.
export const getSexualQuarantineCase = (apiUrl: string, eventId: string, opts?: { snapshot?: boolean } & LoginOpts) =>
  apiRequest<SexualCase>(apiUrl, `${SEXUAL_QUARANTINE}/${encodeURIComponent(eventId)}${opts?.snapshot ? '?snapshot=1' : ''}`, 'GET',
    undefined, { loginToken: opts?.loginToken });
export const getSexualQuarantineHistory = (apiUrl: string, eventId: string) =>
  apiRequest<SexualQuarantineAudit[]>(apiUrl, `${SEXUAL_QUARANTINE}/${encodeURIComponent(eventId)}/history`, 'GET');
export const decideSexualQuarantine = (apiUrl: string, eventId: string, body: { revision: number; decision: 'restore' | 'remove'; reason: string }, opts?: LoginOpts) =>
  apiRequest<SexualCase>(apiUrl, `${SEXUAL_QUARANTINE}/${encodeURIComponent(eventId)}`, 'POST', withoutModerator(body), opts);

// The audited suspended-content viewer. The worker answers only to a verified
// login and writes one audit row per call, so these are called on a moderator's
// click and never retried on their own.
// They are POSTs but reads: a refused login raises no app-wide sign-in prompt,
// because the viewer's panel shows its own sign-in state.
export const viewSuspendedPost = (apiUrl: string, body: SuspendedEventRequest, opts?: LoginOpts) =>
  apiRequest<SuspendedEventResponse>(apiUrl, '/api/suspended-content/event', 'POST', body, { ...opts, prompt: false });
export const viewSuspendedAccount = (apiUrl: string, body: SuspendedAccountRequest, opts?: LoginOpts) =>
  apiRequest<SuspendedAccountResponse>(apiUrl, '/api/suspended-content/account', 'POST', body, { ...opts, prompt: false });

// Headers for an admin API request to `apiUrl`. A cross-origin call carries the
// CF Access service token, which authenticates the frontend to the Access
// policies on the api-relay-* hostnames. A same-origin call, on the admin UI's
// own hostname, is authenticated by the moderator's own Access session, so it
// carries no shared credential at all.
export function getApiHeaders(apiUrl: string, contentType = 'application/json'): Record<string, string> {
  const headers: Record<string, string> = {};
  if (contentType) {
    headers['Content-Type'] = contentType;
  }
  if (isSameOriginApi(apiUrl)) return headers;
  if (import.meta.env.VITE_CF_ACCESS_CLIENT_ID) {
    headers['CF-Access-Client-Id'] = import.meta.env.VITE_CF_ACCESS_CLIENT_ID;
  }
  if (import.meta.env.VITE_CF_ACCESS_CLIENT_SECRET) {
    headers['CF-Access-Client-Secret'] = import.meta.env.VITE_CF_ACCESS_CLIENT_SECRET;
  }
  if (import.meta.env.VITE_ADMIN_API_KEY) {
    headers['X-Admin-Key'] = import.meta.env.VITE_ADMIN_API_KEY;
  }
  return headers;
}

// What POST /api/publish accepts. The worker signs only kind 1985 labels and
// refuses any other kind with a 400.
export interface UnsignedEvent {
  kind: 1985;
  content: string;
  tags?: string[][];
  created_at?: number;
  moderationReason?: string;
}

interface ModerateParams {
  action: 'delete_event' | 'hide_event' | 'allow_event' | 'ban_pubkey' | 'allow_pubkey';
  eventId?: string;
  pubkey?: string;
  reason?: string;
}

export interface ApiResponse<T = unknown> {
  success: boolean;
  event?: T;
  result?: T;
  error?: string;
  recorded?: boolean;
  reconciled?: boolean;
  reconciliationError?: string;
  /** ban_pubkey: the ban is in effect but the relay did not confirm content removal. */
  contentRemovalUnconfirmed?: boolean;
  /** ban_pubkey, with contentRemovalUnconfirmed: the relay had not answered when the worker stopped waiting. */
  relayTimedOut?: boolean;
  /** suspendpubkey / unbanpubkey over /api/relay-rpc: what became of a timed suspension. Absent from a worker that predates them. */
  suspension?: unknown;
  /** unbanpubkey: the suspension choice was not applied because the pubkey is not in canonical form. */
  suspensionChoiceSkipped?: string;
}

interface InfoResponse {
  success: boolean;
  pubkey?: string;
  npub?: string;
  relay?: string;
  error?: string;
}

export interface LabelParams {
  targetType: 'event' | 'pubkey';
  targetValue: string;
  namespace: string;
  labels: string[];
  comment?: string;
  moderationReason?: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public statusCode?: number,
    public statusText?: string,
    // Structured fields parsed from a JSON error body, when present. `code`
    // lets callers branch on a machine-readable reason (e.g. 'version_conflict')
    // rather than the message string; `currentVersion` is the server's current
    // version returned alongside a 409 conflict.
    public code?: string,
    public currentVersion?: number,
    // The state the server found, when it refused a change made from another
    // (/api/moderate-media's `from` check: `current` on a 409).
    public currentState?: string,
    // What the media server shows for the file, when /api/moderate-media found
    // a public (SAFE) record over a file the media server still does not serve,
    // or refused a Restore because the media server blocks, deletes or
    // 18+-gates the file (`mediaServer` on either 409, the media server's own
    // status name).
    public mediaServerState?: string,
    // The open age-review case an `age_review_active` refusal names.
    public caseId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// Bound every relay-bound HTTP call so a slow or hung relay can't leave the UI
// spinning forever (the "Banning…" / "Deleting…" confirm modals). Generous
// because some actions purge across 16+ tables; if legitimate operations exceed
// this, fix the relay-side latency rather than raise the bound. Every relay-bound
// fetch routes through fetchWithTimeout (bounds the connection). apiRequest and
// callRelayRpc additionally map a stalled body read to the friendly copy via
// readJsonBounded (they surface the message to a moderator); the standalone
// check-result / check-classifier / realness fetches rely on the same AbortSignal
// aborting the body and degrade to null, so they need no copy mapping.
export const API_TIMEOUT_MS = 30_000;

// NIP-86 read methods are a closed, known set, so derive read-vs-write from
// membership rather than a name prefix: `getbannedevent` and `supportedmethods`
// are reads that do NOT start with `list`, and inferring from the prefix would
// label them as writes (wrongly telling a moderator a read "may have applied").
const READ_RPC_METHODS = new Set<string>([
  'listbannedpubkeys',
  'listallowedpubkeys',
  'listsuspendedpubkeys',
  'listbannedevents',
  'listbannedtags',
  'listblockedips',
  'listallowedkinds',
  'listeventsneedingmoderation',
  'getbannedevent',
  'supportedmethods',
]);

// fetch wrapper that aborts after the chosen bound. The timeout message depends
// on whether the call mutates relay state: a timed-out write may have landed
// even though we stopped waiting (re-check before retrying), but a timed-out
// read applied nothing (just retry). Emitting "may have applied" on a read would
// mislead the moderator.
// Map an AbortSignal.timeout abort to the friendly ApiError copy. Shared by
// fetchWithTimeout (bounds the connection) and readJsonBounded (the body read): a
// relay that sends headers then stalls the body aborts during response.json(),
// AFTER fetch() resolves, so the same mapping has to wrap the read too — otherwise
// a body stall surfaces as a raw TimeoutError and skips the "may have applied" copy.
function asTimeoutApiError(err: unknown, label: string, mutates: boolean, timeoutMs: number): unknown {
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    const tail = mutates
      ? 'The action may still have applied. Re-check before retrying.'
      : 'Could not reach the relay. Try again.';
    // code 'timeout' lets a caller word a slow read itself: a read that ran
    // long may have reached the relay fine, so "could not reach" isn't always so.
    return new ApiError(`${label} timed out after ${timeoutMs / 1000}s. ${tail}`, undefined, undefined, 'timeout');
  }
  return err;
}

async function readJsonBounded<T>(response: Response, label: string, mutates: boolean, timeoutMs: number): Promise<T> {
  try {
    return await response.json() as T;
  } catch (err) {
    throw asTimeoutApiError(err, label, mutates, timeoutMs);
  }
}

/** ApiError code for a same-origin request whose Access session has expired. */
export const SESSION_EXPIRED_CODE = 'access_session_expired';
const SESSION_EXPIRED_MESSAGE = 'Your sign-in has expired. Reload the page to sign in again.';

// On the UI's own origin, an expired Access session answers with a redirect to
// the Access login, which fetch cannot follow cross-origin. Admin API requests
// there stop at the redirect, and sameOriginSessionCheck says what happened.
// Access refused the request before the Worker saw it, so nothing it asked
// for was applied.
function withSameOriginRedirect(url: string, init: RequestInit): RequestInit {
  return isSameOriginApi(url) ? { ...init, redirect: 'manual' } : init;
}

function sameOriginSessionCheck(url: string, response: Response): Response {
  if (isSameOriginApi(url) && response.type === 'opaqueredirect') {
    throw new ApiError(SESSION_EXPIRED_MESSAGE, 401, response.statusText, SESSION_EXPIRED_CODE);
  }
  return response;
}

/**
 * fetch for an admin API request made outside apiRequest. On the admin UI's
 * own origin it does not follow redirects, and throws an ApiError with
 * SESSION_EXPIRED_CODE when Access redirects the request to sign in.
 */
export async function fetchAdminApi(url: string, init: RequestInit = {}): Promise<Response> {
  return sameOriginSessionCheck(url, await fetch(url, withSameOriginRedirect(url, init)));
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  label: string,
  opts: { mutates: boolean; timeoutMs?: number },
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? API_TIMEOUT_MS;
  let response: Response;
  try {
    response = await fetch(url, withSameOriginRedirect(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }));
  } catch (err) {
    throw asTimeoutApiError(err, label, opts.mutates, timeoutMs);
  }
  return sameOriginSessionCheck(url, response);
}

async function apiRequest<T>(
  apiUrl: string,
  endpoint: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body?: object,
  // `prompt`: whether a refused login raises the app's sign-in prompt. Defaults
  // to `mutates`, so writes do and reads do not. A POST that is a read (the
  // suspended-content viewer) passes false.
  opts?: { timeoutMs?: number; prompt?: boolean; readOnly?: boolean } & LoginOpts
): Promise<T> {
  if (!apiUrl) {
    throw new ApiError('No relay selected. Go to Settings to choose an environment.');
  }
  const label = `Request to ${endpoint}`;
  const mutates = method !== 'GET' && !opts?.readOnly;
  const prompt = opts?.prompt ?? mutates;
  const timeoutMs = opts?.timeoutMs ?? API_TIMEOUT_MS;
  const response = await fetchWithTimeout(`${apiUrl}${endpoint}`, {
    method,
    headers: { ...getApiHeaders(apiUrl), ...loginHeader(opts?.loginToken) },
    body: body ? JSON.stringify(body) : undefined,
  }, label, { mutates, timeoutMs });

  if (!response.ok) {
    // Read the JSON error body if there is one so callers can act on structured
    // fields (a 409 version_conflict carries `code` + `current_version`) instead
    // of an opaque "HTTP 409:" message. Non-JSON bodies fall back to status text.
    let parsed: { error?: string; code?: string; current_version?: number; current?: unknown; mediaServer?: unknown; caseId?: unknown } | undefined;
    try {
      parsed = await response.json() as typeof parsed;
    } catch {
      // body was empty or not JSON; keep the status-line fallback
    }
    throw new ApiError(
      handleLoginRefusal(parsed?.code, { prompt }) ?? (parsed?.error || `HTTP ${response.status}: ${response.statusText}`),
      response.status,
      response.statusText,
      parsed?.code,
      parsed?.current_version,
      typeof parsed?.current === 'string' ? parsed.current : undefined,
      typeof parsed?.mediaServer === 'string' ? parsed.mediaServer : undefined,
      typeof parsed?.caseId === 'string' ? parsed.caseId : undefined,
    );
  }

  const data = await readJsonBounded<T>(response, label, mutates, timeoutMs);
  return data;
}

async function _apiRequestWithValidation<T>(
  apiUrl: string,
  endpoint: string,
  method: 'GET' | 'POST',
  body?: object
): Promise<T> {
  const data = await apiRequest<ApiResponse<T>>(apiUrl, endpoint, method, body);

  if (!data.success) {
    throw new ApiError(data.error || 'Unknown error');
  }

  return (data.result ?? data.event ?? data) as T;
}

export function getToday(apiUrl: string) {
  return apiRequest<import('../../shared/today').Today>(apiUrl, '/api/today', 'GET');
}

export function getTodayFollowUps(apiUrl: string, lane: import('../../shared/today').FollowUpLane, offset: number, opts: LoginOpts) {
  return apiRequest<import('../../shared/today').FollowUpPage>(apiUrl, `/api/today/follow-ups?lane=${lane}&offset=${offset}`, 'GET', undefined, opts);
}

export function acknowledgeToday(apiUrl: string, id: string, opts: LoginOpts) {
  return apiRequest<{ success: true }>(apiUrl, '/api/today/ack?id=' + encodeURIComponent(id), 'POST', undefined, opts);
}

// Info endpoint
export async function getWorkerInfo(apiUrl: string): Promise<InfoResponse> {
  return apiRequest<InfoResponse>(apiUrl, '/api/info', 'GET');
}

// Publish endpoint: the worker signs a kind 1985 label with its own key and
// refuses any other kind. Labels go through publishLabel below.
export async function publishEvent(apiUrl: string, event: UnsignedEvent, opts?: LoginOpts): Promise<ApiResponse> {
  const data = await apiRequest<ApiResponse>(apiUrl, '/api/publish', 'POST', withoutModerator(event), opts);
  if (!data.success) {
    throw new ApiError(data.error || 'Failed to publish event');
  }
  return data;
}

// Moderate endpoint - for moderation actions
export async function moderateAction(apiUrl: string, params: ModerateParams, opts?: LoginOpts): Promise<ApiResponse> {
  const data = await apiRequest<ApiResponse>(apiUrl, '/api/moderate', 'POST', withoutModerator(params), opts);
  if (!data.success) {
    throw new ApiError(data.error || 'Moderation action failed');
  }
  return data;
}

export async function deleteEvent(apiUrl: string, eventId: string, reason?: string, pubkey?: string, opts?: LoginOpts): Promise<ApiResponse> {
  return moderateAction(apiUrl, { action: 'delete_event', eventId, reason, pubkey }, opts);
}

export async function hideEvent(apiUrl: string, eventId: string, reason?: string, opts?: LoginOpts): Promise<ApiResponse> {
  return moderateAction(apiUrl, { action: 'hide_event', eventId, reason }, opts);
}

export async function restoreEvent(
  apiUrl: string,
  eventId: string,
  reason?: string,
  opts?: LoginOpts,
): Promise<ApiResponse> {
  return moderateAction(apiUrl, { action: 'allow_event', eventId, reason }, opts);
}

export async function allowPubkey(apiUrl: string, pubkey: string, opts?: LoginOpts): Promise<ApiResponse> {
  return moderateAction(apiUrl, { action: 'allow_pubkey', pubkey }, opts);
}

// The fetch-and-parse half of the relay RPC call. Returns the whole response so a
// caller can read fields beside `result` (the suspension outcome); callRelayRpc
// returns just `.result`. A refusal keeps its structured `ApiError` with `code`.
// `body` is serialized as given, so a caller controls key order and adds no key it
// has no value for.
async function postRelayRpc<T = unknown>(
  apiUrl: string,
  body: { method: string } & Record<string, unknown>,
  opts?: { timeoutMs?: number } & LoginOpts
): Promise<ApiResponse<T>> {
  if (!apiUrl) {
    throw new ApiError('No relay selected. Go to Settings to choose an environment.');
  }
  const method = body.method;
  const label = `Relay RPC '${method}'`;
  const mutates = !READ_RPC_METHODS.has(method);
  const timeoutMs = opts?.timeoutMs ?? API_TIMEOUT_MS;
  const response = await fetchWithTimeout(`${apiUrl}/api/relay-rpc`, {
    method: 'POST',
    headers: { ...getApiHeaders(apiUrl), ...loginHeader(opts?.loginToken) },
    body: JSON.stringify(body),
  }, label, { mutates, timeoutMs });

  if (!response.ok) {
    // Parse a structured error body so callers can branch on `code`
    // (e.g. the age-review guard's 'age_review_active') instead of an opaque
    // "HTTP 409:" message. Non-JSON bodies fall back to the status line.
    let parsed: { error?: string; code?: string } | undefined;
    try {
      parsed = await response.json() as typeof parsed;
    } catch {
      // empty or non-JSON body; keep the status-line fallback
    }
    throw new ApiError(
      handleLoginRefusal(parsed?.code, { prompt: mutates }) ?? (parsed?.error || `HTTP ${response.status}: ${response.statusText}`),
      response.status,
      response.statusText,
      parsed?.code,
    );
  }

  const data = await readJsonBounded<ApiResponse<T>>(response, label, mutates, timeoutMs);

  if (!data.success) {
    throw new ApiError(data.error || 'RPC call failed');
  }

  return data;
}

// NIP-86 Relay RPC endpoint - for direct relay management
export async function callRelayRpc<T = unknown>(
  apiUrl: string,
  method: string,
  params: (string | number | undefined)[] = [],
  opts?: { timeoutMs?: number } & LoginOpts
): Promise<T> {
  const data = await postRelayRpc<T>(apiUrl, { method, params }, opts);
  return data.result as T;
}

/**
 * A ban that is in effect. `unconfirmed` names the part that was not confirmed:
 * - removal_error: the relay call failed without timing out (a purge, gateway or
 *   network error, or an unreadable response); content removal is unconfirmed
 * - removal_running: the relay had not answered when the worker stopped waiting;
 *   content removal may be unfinished
 * - follow_ups_unknown: only our own re-check found the ban after our request timed out,
 *   dropped, or failed without the worker's ban_unconfirmed code (e.g. an
 *   uncaught 5xx), so the worker never reported its follow-ups (Keycast account
 *   ban, user notice, ticket closure) as done; they may or may not have run
 * - follow_ups_not_run: the worker answered ban_unconfirmed, which it does
 *   before any follow-up, and our re-check then found the ban: they did not run
 */
export interface BanOutcome {
  unconfirmed: 'removal_error' | 'removal_running' | 'follow_ups_unknown' | 'follow_ups_not_run' | null;
}

// Our own ban-list re-check runs after a request that may have used its full
// 30s, so it gets a tighter bound than a normal call.
const BAN_RECHECK_TIMEOUT_MS = 10_000;

/**
 * A ban that may or may not have applied: the request failed in a way that
 * does not rule it out, and the relay's ban list did not show it either.
 * Distinct from a failure so the UI never tells a moderator a ban that may
 * have landed "failed" and invites a retry.
 */
export class BanNotConfirmedError extends ApiError {
  constructor(detail: string) {
    super(`Re-check the account before retrying. (${detail})`);
    this.name = 'BanNotConfirmedError';
  }
}

// Route account bans through the moderation endpoint so worker-side follow-up
// (human-review state and linked Zendesk ticket closure) runs after the relay RPC.
//
// The relay applies a ban before its slow content purge, so a timeout or 5xx
// can hide a ban that landed, and a retry is a second enforcement rather than
// a no-op. Anything but a 4xx refusal is checked against the ban list before
// it is reported. The worker already did this once; checking again here also
// covers our own 30s timeout and a dropped connection.
export async function banPubkey(apiUrl: string, pubkey: string, reason?: string, opts?: LoginOpts): Promise<BanOutcome> {
  // Checked here rather than left to apiRequest: with nothing sent, nothing can
  // have applied, so this must stay a plain failure and not reach the re-check.
  if (!apiUrl) {
    throw new ApiError('No relay selected. Go to Settings to choose an environment.');
  }
  try {
    const data = await moderateAction(apiUrl, { action: 'ban_pubkey', pubkey, reason: reason || 'Banned via admin' }, opts);
    if (data.contentRemovalUnconfirmed !== true) return { unconfirmed: null };
    return { unconfirmed: data.relayTimedOut === true ? 'removal_running' : 'removal_error' };
  } catch (error) {
    // access_unavailable is the worker's gate failing to check the login (a 503),
    // so the request never reached the ban either.
    const refused = error instanceof ApiError
      && ((error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500)
        || error.code === 'access_unavailable');
    if (refused) throw error;
    if (await isPubkeyOnBanList(apiUrl, pubkey)) {
      const workerSkippedFollowUps = error instanceof ApiError && error.code === 'ban_unconfirmed';
      return { unconfirmed: workerSkippedFollowUps ? 'follow_ups_not_run' : 'follow_ups_unknown' };
    }
    throw new BanNotConfirmedError(banFailureReason(error));
  }
}

// The worker's ban_unconfirmed message and our own timeout copy already say
// "not confirmed" / "re-check", which the toast also says. Keep only the
// underlying reason. If either copy changes, this stops trimming, harmlessly.
function banFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/^Ban not confirmed: /, '')
    .replace(/ The action may still have applied\. Re-check before retrying\.$/, '');
}

// No settle delay, unlike verifyPubkeyBanned: the ban request already ran for
// as long as it did. An unreadable list answers false, leaving the failure.
async function isPubkeyOnBanList(apiUrl: string, pubkey: string): Promise<boolean> {
  try {
    const list = await listBannedPubkeys(apiUrl, { timeoutMs: BAN_RECHECK_TIMEOUT_MS });
    // Case-insensitive, as verifyPubkeyBanned: a report's p tag is not
    // normalized, and funnelcake reads back whatever case banpubkey was handed.
    return list.some(entry => isListedPubkey(entry.pubkey, pubkey));
  } catch {
    return false;
  }
}

export async function banEvent(apiUrl: string, eventId: string, reason?: string, opts?: LoginOpts): Promise<void> {
  await callRelayRpc(apiUrl, 'banevent', [eventId, reason], opts);
}

// Funnelcake's event unban method is intentionally named allowevent, not unbanevent.
export async function allowEvent(apiUrl: string, eventId: string, opts?: LoginOpts): Promise<void> {
  await callRelayRpc(apiUrl, 'allowevent', [eventId], opts);
}

// Convenience function for unbanning pubkey
// Note: 'unbanpubkey' is not in NIP-86 spec but is a necessary extension
// This will fail on relays that don't support it until they add the method
//
// `suspensionChoice` says what happens to a running timed suspension. With none,
// the body carries no such key (an old worker and a no-choice caller look alike).
// `suspensionVersion` is the timer version the unban dialog showed (null: it showed
// no timer). The worker refuses the unban with 409 `suspension_changed` when the
// timer has moved since, so the moderator decides again; undefined sends no key.
// The outcome is `{ state: 'none' }` when the worker reports no suspension, as an
// old worker does, or when it skipped the choice for a non-canonical pubkey.
// Otherwise `state` is the worker's, including 'unknown' and 'end_failed'.
export type UnbanOutcomeState = UnbanSuspensionState | 'none';

export interface UnbanOutcome {
  suspension: { state: UnbanOutcomeState; endsAt?: string | null; decisionRecorded?: boolean };
  /** Set when the choice was not applied because the pubkey is not canonical lowercase hex. */
  choiceSkipped?: 'non_canonical_pubkey';
}

const UNBAN_STATES: readonly string[] = ['not_suspended', 'unknown', 'resumed', 'open_ended', 'ended', 'end_failed', 'changed'];

/** The worker refused an unban because the timer changed after the dialog read it. */
export function isSuspensionChanged(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'suspension_changed';
}

// Stands in for an end the worker sent but that is not a string. Deliberately not a
// date: every reader treats an end it cannot parse as unknown ("End date unavailable"),
// where null would read as "no end date" and tell the moderator it is open-ended.
const UNREADABLE_END = 'unreadable';

export async function unbanPubkey(
  apiUrl: string,
  pubkey: string,
  opts?: LoginOpts & { suspensionChoice?: UnbanSuspensionChoice; suspensionVersion?: number | null },
): Promise<UnbanOutcome> {
  const { suspensionChoice, suspensionVersion, ...login } = opts ?? {};
  const data = await postRelayRpc(apiUrl, {
    method: 'unbanpubkey',
    params: [pubkey],
    ...(suspensionChoice !== undefined && { suspensionChoice }),
    ...(suspensionVersion !== undefined && { suspensionVersion }),
  }, login);
  const raw = data.suspension as { state?: unknown; endsAt?: unknown; decisionRecorded?: unknown } | undefined;
  const skipped = data.suspensionChoiceSkipped === 'non_canonical_pubkey'
    ? { choiceSkipped: 'non_canonical_pubkey' as const } : {};
  // No suspension key: an old worker, or a skipped choice. Present but unreadable or
  // unrecognised: fail toward 'unknown', as the rest of the feature does.
  if (raw === undefined || raw === null) return { suspension: { state: 'none' }, ...skipped };
  if (typeof raw !== 'object' || typeof raw.state !== 'string' || !UNBAN_STATES.includes(raw.state)) {
    return { suspension: { state: 'unknown' }, ...skipped };
  }
  return {
    suspension: {
      state: raw.state as UnbanSuspensionState,
      endsAt: typeof raw.endsAt === 'string' ? raw.endsAt : raw.endsAt == null ? null : UNREADABLE_END,
      ...(typeof raw.decisionRecorded === 'boolean' && { decisionRecorded: raw.decisionRecorded }),
    },
    ...skipped,
  };
}

// Banned pubkey can be a string or an object with pubkey and reason
export interface BannedPubkeyEntry {
  pubkey: string;
  reason?: string;
}

// List banned pubkeys - normalizes response to always be BannedPubkeyEntry[]
export async function listBannedPubkeys(
  apiUrl: string,
  opts?: { timeoutMs?: number }
): Promise<BannedPubkeyEntry[]> {
  const result = await callRelayRpc<string[] | BannedPubkeyEntry[]>(apiUrl, 'listbannedpubkeys', [], opts);

  // Normalize: if it's an array of strings, convert to objects
  return result.map(item => {
    if (typeof item === 'string') {
      return { pubkey: item };
    }
    return item as BannedPubkeyEntry;
  });
}

// List banned events
export async function listBannedEvents(
  apiUrl: string,
  opts?: { timeoutMs?: number }
): Promise<Array<{ id: string; reason?: string }>> {
  return callRelayRpc<Array<{ id: string; reason?: string }>>(apiUrl, 'listbannedevents', [], opts);
}

export interface SuspendOutcome {
  endsAt: string | null;
  /** The suspension record was written, including when the suspension has no end date. */
  recorded: boolean;
  decisionRecorded: boolean;
  /**
   * Whether the worker confirmed saving the message in the account's history.
   * Independent of delivery. Absent when the request has no message or the worker predates this field.
   */
  messageRecorded?: boolean;
}

// `message` is what the person is told, and is sent only beside a duration. Its note goes
// nowhere but suspension.message: the relay stores `params`.
// `duration` undefined sends no `suspension` field (today's suspend); null sends
// `{ duration: null }`, an explicit open end; a duration sets a timed suspension.
// A response without `suspension` (a worker that predates timed suspensions)
// maps to an open-ended, unrecorded outcome.
export async function suspendPubkey(
  apiUrl: string,
  pubkey: string,
  reason?: string,
  opts?: LoginOpts & { duration?: SuspensionDuration | null; message?: SuspensionMessage },
): Promise<SuspendOutcome> {
  const { duration, message, ...login } = opts ?? {};
  const data = await postRelayRpc(apiUrl, {
    method: 'suspendpubkey',
    params: [pubkey, reason || 'Suspended via admin'],
    ...(duration !== undefined && { suspension: { duration, ...(message && { message }) } }),
  }, login);
  const raw = data.suspension as { endsAt?: unknown; recorded?: unknown; decisionRecorded?: unknown; messageRecorded?: unknown } | undefined;
  if (!raw || typeof raw !== 'object') return { endsAt: null, recorded: false, decisionRecorded: false };
  return {
    endsAt: typeof raw.endsAt === 'string' ? raw.endsAt : null,
    recorded: raw.recorded === true,
    decisionRecorded: raw.decisionRecorded === true,
    ...(typeof raw.messageRecorded === 'boolean' && { messageRecorded: raw.messageRecorded }),
  };
}

// Change (or add) the end date of a suspended account. A refusal rejects with an
// ApiError carrying the body's `code` (account_banned, not_suspended,
// suspension_ending, status_unavailable, age_review_active, ...), which
// useAgeReviewGuardRedirect and the screens read.
export async function changeSuspensionEnd(
  apiUrl: string,
  pubkey: string,
  duration: SuspensionDuration,
  opts?: LoginOpts,
): Promise<{ endsAt: string; decisionRecorded: boolean }> {
  const data = await apiRequest<{ success: boolean; endsAt?: string; decisionRecorded?: boolean; error?: string }>(
    apiUrl, '/api/suspensions/end', 'POST', { pubkey, duration }, opts);
  if (!data.success || typeof data.endsAt !== 'string') {
    throw new ApiError(data.error || 'Could not change the suspension end');
  }
  return { endsAt: data.endsAt, decisionRecorded: data.decisionRecorded === true };
}

/**
 * Asks the worker for the message a suspend with these choices would send. A read, so a login
 * refusal raises no sign-in prompt. An answer that can't be read is a relay-manager error.
 * A rejection is for previewFailureFrom to name.
 */
export async function previewSuspensionMessage(
  apiUrl: string,
  pubkey: string,
  suspension: { duration: SuspensionDuration | null; message: SuspensionMessage },
): Promise<SuspensionPreviewAnswer> {
  const data = await apiRequest<unknown>(
    apiUrl, '/api/suspensions/message-preview', 'POST', { pubkey, suspension }, { readOnly: true });
  const { text, unavailable } = (typeof data === 'object' && data !== null ? data : {}) as { text?: unknown; unavailable?: unknown };
  return typeof text === 'string' ? { text } : { unavailable: readPreviewFailure(unavailable) };
}

/**
 * Names what went wrong when previewSuspensionMessage rejects. Takes only the status from the
 * error, never its text: the moderator sends the result on.
 */
export function previewFailureFrom(error: unknown): PreviewFailure {
  if (error instanceof ApiError && error.statusCode !== undefined) return { cause: 'worker_status', status: error.statusCode };
  // An answer came, but it was not JSON, e.g. a sign-in page.
  if (error instanceof SyntaxError) return { cause: 'internal' };
  return { cause: 'worker_no_answer' };
}

export async function listTimedSuspensions(apiUrl: string): Promise<TimedSuspensionList> {
  const data = await apiRequest<{
    success: boolean; suspensions?: TimedSuspensionView[]; autoLift?: unknown; error?: string;
  }>(apiUrl, '/api/suspensions', 'GET');
  if (!data.success || !Array.isArray(data.suspensions)) {
    throw new ApiError(data.error || 'Could not read timed suspensions');
  }
  // Fail closed: anything but an explicit true (an older worker sends none) reads as off.
  return { suspensions: data.suspensions, autoLift: data.autoLift === true };
}

export async function unsuspendPubkey(apiUrl: string, pubkey: string, opts?: LoginOpts): Promise<void> {
  await callRelayRpc(apiUrl, 'unsuspendpubkey', [pubkey], opts);
}

export async function listSuspendedPubkeys(
  apiUrl: string,
  opts?: { timeoutMs?: number }
): Promise<BannedPubkeyEntry[]> {
  const result = await callRelayRpc<string[] | BannedPubkeyEntry[]>(apiUrl, 'listsuspendedpubkeys', [], opts);
  return result.map(item => {
    if (typeof item === 'string') {
      return { pubkey: item };
    }
    return item as BannedPubkeyEntry;
  });
}

// Shape guard at the ingestion boundary: the worker's JSON is cast, not
// validated, and everything downstream (report consolidation, category
// parsing, the crash fallback) assumes `tags` is string[][]. Without this,
// one malformed or hostile report crashes the whole reports list — a single
// bad event hiding the entire moderation queue (#161 review). Same
// element-level validation as parseRepostedEvent in lib/nip18. The predicate
// is shared with the worker's report reader, so both skip the same tags.
function sanitizeRelayEvents(events: unknown): NostrEvent[] {
  if (!Array.isArray(events)) return [];
  return events
    .filter((e): e is NostrEvent => !!e && typeof e === 'object')
    .map(e => ({
      ...e,
      tags: Array.isArray(e.tags)
        ? e.tags.filter(isStringTag)
        : [],
    }));
}

// Fetch every report scoped to a single target (reported event id or pubkey)
// via the worker's /api/reports filter, resolved or not, paged to the end or to
// the worker's page bound (`truncated`).
// Two callers: the queue's deep link, when its target isn't in the
// needs-attention feed (a resolved report, or one that is gone), so the screen
// can tell those apart from "still loading"; and the report pane's Related
// Reports card, which counts the reported account's reports by pubkey.
//
// `reportArrivals` (#324) is shaped and parsed as the feed's, so the queue
// dates a deep-linked report as it dates the feed's. Empty from a worker that
// predates it, or one with no database: those reports compare by created_at.
export async function fetchReportsByTarget(
  apiUrl: string,
  target: { event: string } | { pubkey: string }
): Promise<{ events: NostrEvent[]; truncated: boolean; reportArrivals: Readonly<Record<string, number>> }> {
  const qs = 'event' in target
    ? `?event=${encodeURIComponent(target.event)}`
    : `?pubkey=${encodeURIComponent(target.pubkey)}`;
  const data = await apiRequest<{ success: boolean; events: NostrEvent[]; truncated?: boolean; report_arrivals?: unknown }>(
    apiUrl,
    `/api/reports${qs}`,
    'GET'
  );
  return {
    events: sanitizeRelayEvents(data.events),
    truncated: data.truncated === true,
    reportArrivals: parseReportArrivals(data.report_arrivals),
  };
}

// The queue's read: every report whose target still needs a moderator, at any
// age, from GET /api/reports?needs_attention=1. The worker has already removed
// targets resolved by a person's decision or a resolution label. Targets
// resolved by a relay ban are still here, and the queue filters those itself so
// each ban list keeps its own failure handling (#221). So are targets only the
// worker's own decisions touched: no person has handled them (#332), so the
// sensitive switch must be able to take them, and Hide resolved does not
// count them.
//
// `reportArrivals` (#324) is when the worker first saw each returned report,
// the time the handled-before rule compares; a report without one compares by
// its created_at. Read but not `handled_before`: the queue dates every target
// itself, by the same rule, so a resolved-history page, which carries its own
// arrivals, is dated as the worker dated it. A report a deep link's targeted
// lookup adds from outside the feed has no arrival here; the lookup carries
// its own (fetchReportsByTarget), and the queue dates it by those.
//
// `truncated` is about reports: the worker's walk over the relay's reports
// stopped at its page bound, so older reports may be missing. Reports always
// come from the relay, so the label source does not change it. The response's
// `counts` are deliberately not read: every number the queue shows is counted
// from the rows it renders. Nor is `resolution_truncated`, which is about
// labels: the queue takes its label coverage from its own label poll
// (/api/resolution-label-targets) and that poll's `truncated`. The feed and the
// poll pick their label sources separately, per request, so around a source
// change (a switch-on, a decertify, a recertify) they can differ for one cycle:
// the feed built from Relay Manager's copy (never truncated) while the poll
// walked a truncated relay, or the reverse. The reports flag is not affected.
//
// A label source that cannot be read answers 502. With nothing loaded yet the
// queue shows its blocking error; on a later poll it keeps its last good data
// and marks the source stale.
//
// Each request picks its label source on its own, so the queue and history can
// differ whenever the source changes (a switch-on, a decertify, a recertify).
// That is accepted, but not fail-safe: a label held only in the copy (the relay
// no longer serves it) keeps its report out of the queue while the queue reads
// the copy, and out of resolved history while history reads the relay. The
// queue re-reads on its next poll, but loaded history pages are not re-read, so
// such a report stays out of history until history is reloaded.
export interface ReportsNeedingAttention {
  events: NostrEvent[];
  truncated: boolean;
  // Epoch milliseconds, via parseOldestCovered.
  oldestCovered: number | null;
  // Unix seconds by report id, from `report_arrivals`. A plain object, not a
  // Map: TanStack Query keeps the previous data only for plain values, so a Map
  // here rebuilt the whole queue on every unchanged poll.
  reportArrivals: Readonly<Record<string, number>>;
  // Target keys from `handled_before` (#324): returned targets a person handled
  // before some of their reports arrived. The feed sends only those later
  // reports, so these targets may not be read in full. A plain array for the
  // same reason as reportArrivals.
  handledBeforeTargets: readonly string[];
}

// Only finite numbers: anything else is no arrival, and the report compares
// by its created_at.
function parseReportArrivals(value: unknown): Record<string, number> {
  const arrivals: Record<string, number> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return arrivals;
  for (const [id, seenAt] of Object.entries(value)) {
    if (typeof seenAt === 'number' && Number.isFinite(seenAt)) arrivals[id] = seenAt;
  }
  return arrivals;
}

export async function fetchReportsNeedingAttention(apiUrl: string): Promise<ReportsNeedingAttention> {
  const data = await apiRequest<{
    success: boolean;
    events?: unknown;
    truncated?: boolean;
    oldest_covered?: number | null;
    report_arrivals?: unknown;
    handled_before?: unknown;
    error?: string;
  }>(apiUrl, '/api/reports?needs_attention=1', 'GET');

  if (!data.success) {
    throw new ApiError(data.error || 'Failed to load reports');
  }

  return {
    events: sanitizeRelayEvents(data.events).sort((a, b) => b.created_at - a.created_at),
    truncated: data.truncated === true,
    oldestCovered: parseOldestCovered(data.oldest_covered),
    reportArrivals: parseReportArrivals(data.report_arrivals),
    handledBeforeTargets: Array.isArray(data.handled_before)
      ? data.handled_before.filter((key): key is string => typeof key === 'string')
      : [],
  };
}

// One page of resolved report history, from GET /api/reports/resolved. Pages
// walk back in time from `cursor`, the previous page's next_cursor.
//
// `done` is the only statement that history has ended. A page with no events
// is not the end -- the relay page it was read from may have held no resolved
// reports -- and a page with no next cursor is not the end unless `done` says
// so: the worker found no point to continue from. A response without a boolean
// `done` is refused rather than read as the end.
export interface ResolvedReportsPage {
  events: NostrEvent[];
  nextCursor: number | null;
  done: boolean;
  // The page filled within one second, so the walk stepped past the rest of it.
  skippedWithinSecond: boolean;
  // The worker's walk over resolution labels stopped early, so some
  // label-resolved reports may be missing from this page.
  resolutionTruncated: boolean;
  // First-seen unix seconds by report id for this page's events, shaped as the
  // feed's reportArrivals (#324): the worker put these rows in history by
  // their arrival, and the queue dates them the same way. Empty from a worker
  // that predates it.
  reportArrivals: Readonly<Record<string, number>>;
}

export async function fetchResolvedReportsPage(
  apiUrl: string,
  params: { cursor?: number; limit?: number },
): Promise<ResolvedReportsPage> {
  const qs = new URLSearchParams();
  if (params.cursor !== undefined) qs.set('cursor', String(params.cursor));
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  const query = qs.toString();
  const data = await apiRequest<{
    success: boolean;
    events?: unknown;
    next_cursor?: unknown;
    done?: unknown;
    skipped_within_second?: unknown;
    resolution_truncated?: unknown;
    report_arrivals?: unknown;
    error?: string;
  }>(apiUrl, `/api/reports/resolved${query ? `?${query}` : ''}`, 'GET');

  if (!data.success) {
    throw new ApiError(data.error || 'Failed to load resolved reports');
  }
  if (typeof data.done !== 'boolean') {
    throw new ApiError('Resolved history response did not say whether it had ended');
  }

  const cursor = data.next_cursor;
  return {
    events: sanitizeRelayEvents(data.events).sort((a, b) => b.created_at - a.created_at),
    // The worker sends only whole, non-negative seconds. Anything else could
    // not be sent back as a cursor, so it ends paging instead of failing it.
    nextCursor: typeof cursor === 'number' && Number.isInteger(cursor) && cursor >= 0 ? cursor : null,
    done: data.done,
    skippedWithinSecond: data.skipped_within_second === true,
    resolutionTruncated: data.resolution_truncated === true,
    reportArrivals: parseReportArrivals(data.report_arrivals),
  };
}

// A capped resolution read that does not say it was capped un-hides handled
// work with nothing explaining why (#221). oldestCovered is normalized to
// epoch milliseconds here so callers never juggle SQLite TEXT against Nostr
// unix seconds.
export interface TruncatableResult<T> {
  items: T[];
  truncated: boolean;
  oldestCovered: number | null;
}

// SQLite CURRENT_TIMESTAMP has no zone suffix but IS UTC; Nostr created_at is
// unix seconds. Anything else is reported as unknown rather than NaN.
//
// The zone-suffix check is `endsWith('Z')`, not `includes('T')`: an
// ISO-shaped-but-zone-less string ('2026-06-14T00:30:00') already has a 'T'
// and would otherwise be passed to Date.parse as-is, which parses it as
// LOCAL time -- reintroducing the exact UTC bug this function exists to
// prevent. Neither current caller emits that shape (SQLite emits a space,
// Nostr emits a number), but the fallback should append 'Z' for any
// zone-less string, not only the space-separated one it happens to see today.
export function parseOldestCovered(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value * 1000 : null;
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = Date.parse(value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed) ? null : parsed;
}

// Fetch resolution labels via server-side relay query (replaces browser WebSocket)
export async function fetchResolutionLabels(
  apiUrl: string,
  opts?: { timeoutMs?: number }
): Promise<TruncatableResult<NostrEvent>> {
  const data = await apiRequest<{
    success: boolean;
    events: NostrEvent[];
    truncated?: boolean;
    oldest_covered?: number | null;
  }>(apiUrl, '/api/resolution-labels', 'GET', undefined, opts);
  return {
    items: sanitizeRelayEvents(data.events),
    truncated: data.truncated === true,
    oldestCovered: parseOldestCovered(data.oldest_covered),
  };
}

// The uncapped resolution sources. Both replace a capped read whose bound
// surfaced in the UI as a date ("resolution history only reaches back to...")
// that a moderator could do nothing about. Both THROW on a reported failure
// rather than returning an empty set: the resolution is subtractive, so a
// quiet empty is indistinguishable from "nothing is resolved" and un-hides
// every handled report (#221).

export interface ResolutionStateResult {
  // `at`: unix seconds, null for an undated row (#324).
  states: Array<{ target_type: string; target_id: string; action: string; at: number | null }>;
  // Every event and pubkey decision row, auto-hide actions left out, each
  // dated in unix seconds (null for a row written before decisions were
  // dated): the handled-before rule's input (#324), which the queue reduces
  // with the worker's own handlingByTarget.
  handlingRows: HandlingRow[];
}

// A row that does not name its target and action is dropped. So is a
// handling row with a malformed date or author: dropping handling shows more
// reports, never fewer. A reopen row is the exception, because a reopen
// un-handles: dropping one would hide reports it brought back. A reopen with a
// malformed date is kept, read as undated (it still supersedes undated rows,
// and marks its target's relay ban as dated; see datedHandling).
//
// A response with no list at all is an error, not an empty log: the queue
// would otherwise treat every target as unhandled.
function parseHandlingRows(value: unknown): HandlingRow[] {
  if (!Array.isArray(value)) throw new ApiError('Resolution state has no handling_rows');
  const rows: HandlingRow[] = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    if (typeof row.target_type !== 'string' || typeof row.target_id !== 'string' || typeof row.action !== 'string') continue;
    const datedOk = row.at === null || (typeof row.at === 'number' && Number.isFinite(row.at));
    const authorOk = row.moderator_pubkey === undefined || row.moderator_pubkey === null
      || typeof row.moderator_pubkey === 'string';
    if (row.action === REOPENED_ACTION) {
      rows.push({
        target_type: row.target_type,
        target_id: row.target_id,
        action: row.action,
        moderator_pubkey: authorOk ? row.moderator_pubkey : null,
        at: datedOk ? row.at : null,
      });
    } else if (datedOk && authorOk) {
      rows.push(row as HandlingRow);
    }
  }
  return rows;
}

export async function fetchResolutionState(
  apiUrl: string,
  opts?: { timeoutMs?: number }
): Promise<ResolutionStateResult> {
  const data = await apiRequest<{
    success: boolean;
    states?: ResolutionStateResult['states'];
    handling_rows?: unknown;
    error?: string;
  }>(apiUrl, '/api/resolution-state', 'GET', undefined, opts);

  if (!data.success) {
    console.error('[adminApi] fetchResolutionState failed:', data.error);
    throw new ApiError(data.error || 'Failed to get resolution state');
  }

  // A missing list is an error, not an empty one (#221).
  if (!Array.isArray(data.states)) throw new ApiError('Resolution state has no states');

  return {
    states: data.states,
    handlingRows: parseHandlingRows(data.handling_rows),
  };
}

export interface ResolutionLabelTargetsResult {
  // `at` (#324): unix seconds of the newest label on the target.
  // listAt: see HandlingLabel (shared/handling.ts).
  targets: Array<{ type: 'event' | 'pubkey'; value: string; at: number; listAt?: number }>;
  truncated: boolean;
  oldestCovered: number | null;
}

export async function fetchResolutionLabelTargets(
  apiUrl: string,
  opts?: { timeoutMs?: number }
): Promise<ResolutionLabelTargetsResult> {
  const data = await apiRequest<{
    success: boolean;
    targets?: ResolutionLabelTargetsResult['targets'];
    truncated?: boolean;
    oldest_covered?: number | null;
    error?: string;
  }>(apiUrl, '/api/resolution-label-targets', 'GET', undefined, opts);

  if (!data.success) {
    console.error('[adminApi] fetchResolutionLabelTargets failed:', data.error);
    throw new ApiError(data.error || 'Failed to get resolution label targets');
  }

  // A target with no date is an error, not a skipped row: the queue compares
  // every target's handling date with its reports', and dropping one would
  // un-hide handled work (#221).
  const targets = data.targets;
  if (!Array.isArray(targets)) throw new ApiError('Resolution label targets response has no targets');
  const isDate = (at: unknown) => typeof at === 'number' && Number.isFinite(at);
  if (targets.some(t => !isDate(t.at) || (t.listAt !== undefined && !isDate(t.listAt)))) {
    throw new ApiError('Resolution label targets include one with no date');
  }

  return {
    targets,
    truncated: data.truncated === true,
    // Unix seconds on the wire (it comes from a Nostr created_at), normalized
    // here so callers never juggle units. The page bound is the only thing that
    // can still set it, and today nothing does.
    oldestCovered: parseOldestCovered(data.oldest_covered),
  };
}

// Publish a NIP-32 label (kind 1985)
export async function publishLabel(apiUrl: string, params: LabelParams, opts?: LoginOpts): Promise<ApiResponse> {
  const tags: string[][] = [
    ['L', params.namespace],
    ...params.labels.map(l => ['l', l, params.namespace]),
    [params.targetType === 'event' ? 'e' : 'p', params.targetValue],
  ];

  return publishEvent(apiUrl, {
    kind: 1985,
    content: params.comment || '',
    tags,
    moderationReason: params.moderationReason,
  }, opts);
}

export interface LabelAndBanResult {
  labelPublished: boolean;
  banned: boolean;
  banOutcome?: BanOutcome;
  /** Set when the label published but the ban then failed or was not confirmed. */
  banError?: Error;
}

// Combined action: publish label and optionally ban
export async function publishLabelAndBan(
  apiUrl: string,
  params: LabelParams & { shouldBan?: boolean },
  opts?: LoginOpts,
): Promise<LabelAndBanResult> {
  const result: LabelAndBanResult = { labelPublished: false, banned: false };

  // Publish the label first
  await publishLabel(apiUrl, params, opts);
  result.labelPublished = true;

  // Optionally ban the pubkey. A ban failure is returned, not thrown: the label
  // is already out, so reporting the whole call as failed would invite a retry
  // that publishes it twice.
  if (params.shouldBan && params.targetType === 'pubkey') {
    try {
      result.banOutcome = await banPubkey(apiUrl, params.targetValue, `Labeled: ${params.labels.join(', ')}`, opts);
      result.banned = true;
    } catch (error) {
      result.banError = error instanceof Error ? error : new Error(String(error));
    }
  }

  return result;
}

// Moderation resolution statuses
export type ResolutionStatus = 'reviewed' | 'dismissed' | 'no-action' | 'false-positive';

// Mark a report target as reviewed/resolved (creates a 1985 label)
export async function markAsReviewed(
  apiUrl: string,
  targetType: 'event' | 'pubkey',
  targetValue: string,
  status: ResolutionStatus = 'reviewed',
  comment?: string,
  opts?: LoginOpts,
): Promise<ApiResponse> {
  const moderationReason = comment || `Marked as ${status} by moderator`;
  return publishLabel(apiUrl, {
    targetType,
    targetValue,
    namespace: 'moderation/resolution',
    labels: [status],
    comment: moderationReason,
    moderationReason,
  }, opts);
}

// Media moderation request actions
export type ModerationAction = 'SAFE' | 'REVIEW' | 'QUARANTINE' | 'AGE_RESTRICTED' | 'PERMANENT_BAN' | 'DELETE';
// Media moderation status values returned by /api/check-result/:sha256
export type MediaStatusAction = ModerationAction;

export interface MediaStatus {
  sha256: string;
  /** Absent when there is no decision (moderation-service's status 'unknown'). */
  action?: MediaStatusAction;
  reason?: string;
  created_at?: string;
  source?: string;
}

export function isBlockedMediaAction(action: MediaStatusAction | null | undefined): boolean {
  return action === 'PERMANENT_BAN' || action === 'QUARANTINE';
}

// The state a media write can expect: a stored action, or UNKNOWN for a file
// with no moderation record (check-result's status 'unknown').
export type ExpectedMediaState = ModerationAction | 'UNKNOWN';

// `from`, when given, is the state the caller expects the file to be in. The
// worker then writes only if the moderation record still shows it, and
// refuses otherwise (409 state_mismatch, or 503 state_unreadable).
// `pubkey`, when given, is the account the file belongs to. The worker then
// also refuses while that account has an open age review, or unless the media
// server records it as the file's owner (409 age_review_active or
// owner_mismatch; 503 when either cannot be checked).
// Without `pubkey`, while the file's owner (as the media server records it)
// has an open age review, a SAFE is refused, and so is an AGE_RESTRICTED over a
// hidden, blocked or deleted file, or any AGE_RESTRICTED once the case has
// restricted the account (409 age_review_active). Either is refused
// when the owner cannot be checked (409 media_record_missing when the media
// server has no record of the file; 503 otherwise), and an AGE_RESTRICTED when
// the moderation record it then needs cannot be read (503 state_unreadable).
export async function moderateMedia(
  apiUrl: string,
  sha256: string,
  action: ModerationAction,
  reason?: string,
  from?: ExpectedMediaState,
  pubkey?: string,
  opts?: LoginOpts,
): Promise<ApiResponse> {
  const data = await apiRequest<ApiResponse>(apiUrl, '/api/moderate-media', 'POST', {
    sha256,
    action,
    reason,
    ...(from === undefined ? {} : { from }),
    ...(pubkey === undefined ? {} : { pubkey }),
  }, opts);
  if (!data.success) {
    throw new ApiError(data.error || 'Failed to moderate media');
  }
  return data;
}

// Read media moderation status. A status that could not be read throws, so a
// caller can tell "unknown" from "no decision". No decision comes back as a
// record with no action (moderation-service's status 'unknown'), or as null from
// a worker deployed before its check-result proxy stopped turning an upstream
// 404 into null. Any failed response, a 404 included, is unread.
export async function readMediaStatus(apiUrl: string, sha256: string): Promise<MediaStatus | null> {
  const response = await fetchWithTimeout(`${apiUrl}/api/check-result/${sha256}`, {
    method: 'GET',
    headers: getApiHeaders(apiUrl),
  }, 'Media status check', { mutates: false });

  if (!response.ok) {
    throw new ApiError(`HTTP ${response.status}: ${response.statusText}`);
  }

  const data = await response.json();
  if (data === null) return null;
  return data as MediaStatus;
}

// Check media moderation status, reading a status that could not be read as null.
// Kept for the verify helpers, which only ask whether an action landed.
export async function checkMediaStatus(apiUrl: string, sha256: string): Promise<MediaStatus | null> {
  try {
    return await readMediaStatus(apiUrl, sha256);
  } catch (error) {
    console.error('Failed to check media status:', error);
    return null;
  }
}

// Unblock media (set back to SAFE)
export async function unblockMedia(apiUrl: string, sha256: string, reason?: string, opts?: LoginOpts): Promise<ApiResponse> {
  return moderateMedia(apiUrl, sha256, 'SAFE', reason || 'Unblocked by moderator', undefined, undefined, opts);
}

// Decision log types
export interface ModerationDecision {
  id: number;
  target_type: 'event' | 'pubkey' | 'media' | 'address';
  target_id: string;
  action: string;
  reason?: string;
  moderator_pubkey?: string;
  report_id?: string;
  created_at: string;
  /** What the moderator chose to tell the person, on a suspend that came with a message. Only getDecisions returns it. */
  suspension_message?: SuspensionMessage;
}

// Log a moderation decision
export async function logDecision(apiUrl: string, params: {
  targetType: 'event' | 'pubkey' | 'media' | 'address';
  targetId: string;
  action: string;
  reason?: string;
  reportId?: string;
}, opts?: LoginOpts): Promise<void> {
  await apiRequest<ApiResponse>(apiUrl, '/api/decisions', 'POST', withoutModerator(params), opts);
}

// Zendesk ticket linkage
export interface LinkedTicket {
  ticket_id: number;
  status: string;
  url: string;
}

// List the Zendesk tickets linked to a report target (event and/or pubkey).
export async function getLinkedTickets(
  apiUrl: string,
  target: { eventId?: string; pubkey?: string },
): Promise<LinkedTicket[]> {
  const qs = new URLSearchParams();
  if (target.eventId) qs.set('event', target.eventId);
  if (target.pubkey) qs.set('pubkey', target.pubkey);
  const res = await apiRequest<{ tickets?: LinkedTicket[] }>(apiUrl, `/api/tickets?${qs.toString()}`, 'GET');
  return res.tickets ?? [];
}

// Manually close a single linked Zendesk ticket (Zendesk-only; no content decision).
// The route reads no body.
export async function closeTicket(apiUrl: string, ticketId: number, opts?: LoginOpts): Promise<void> {
  await apiRequest<ApiResponse>(apiUrl, `/api/tickets/${ticketId}/close`, 'POST', undefined, opts);
}

export async function confirmAutoHide(apiUrl: string, params: {
  eventId: string;
  reason?: string;
  reportId?: string;
  reporterPubkey?: string;
}, opts?: LoginOpts): Promise<ApiResponse> {
  return apiRequest<ApiResponse>(apiUrl, '/api/confirm-auto-hide', 'POST', withoutModerator(params), opts);
}

// Get decisions for a target
// Pass targetType 'address' to canonicalize the list coordinate and scope
// the history to address decisions.
export async function getDecisions(
  apiUrl: string,
  targetId: string,
  targetType?: 'event' | 'pubkey' | 'address',
): Promise<ModerationDecision[]> {
  const qs = targetType ? `?targetType=${targetType}` : '';
  const data = await apiRequest<{ success: boolean; decisions: ModerationDecision[] }>(
    apiUrl,
    `/api/decisions/${encodeURIComponent(targetId)}${qs}`,
    'GET'
  );
  return data.decisions || [];
}

// A message sent to an account, as the worker's account-notices route returns it.
// Redeclared here: the frontend does not import worker code. `state` may gain values
// the UI has not seen, so the list renders an unknown one raw.
export type AccountNotice = {
  id: number;
  kind: 'ACCOUNT_SUSPENDED' | 'ACCOUNT_SUSPENSION_CHANGED' | 'ACCOUNT_RESTORED' | 'ACCOUNT_BANNED';
  source: 'moderator' | 'timer';
  state: 'sent' | 'failed' | 'unconfirmed';
  createdAt: string;
  stateAt: string;
};

// Get the messages sent to an account, newest first
export async function getAccountNotices(apiUrl: string, pubkey: string): Promise<AccountNotice[]> {
  const data = await apiRequest<{ success: boolean; notices: AccountNotice[] }>(
    apiUrl,
    `/api/account-notices/${pubkey}`,
    'GET'
  );
  return data.notices || [];
}

// Get all decisions (for building resolved targets list)
export async function getAllDecisions(
  apiUrl: string,
  opts?: { timeoutMs?: number }
): Promise<TruncatableResult<ModerationDecision>> {
  const data = await apiRequest<{
    success: boolean;
    decisions: ModerationDecision[];
    truncated?: boolean;
    oldest_covered?: string | null;
    error?: string;
  }>(apiUrl, '/api/decisions', 'GET', undefined, opts);

  if (!data.success) {
    console.error('[adminApi] getAllDecisions failed:', data.error);
    throw new ApiError(data.error || 'Failed to get decisions');
  }

  return {
    items: data.decisions || [],
    truncated: data.truncated === true,
    oldestCovered: parseOldestCovered(data.oldest_covered),
  };
}

// Reopen a target (#324). The name and DELETE route predate the change. The
// worker writes one dated `reopened` decision row per call and removes
// nothing: the target's decisions and resolution labels stay as history, and
// only handling recorded after the newest reopen counts. `deleted` is the
// number of rows written (1, or 2 when no targetType is sent, since the worker
// then reopens the id as both an event and a pubkey).
// targetType names the row's target type. Always send it: omitting it reopens
// both types.
export async function deleteDecisions(
  apiUrl: string,
  targetId: string,
  targetType?: 'event' | 'pubkey' | 'address',
  opts?: LoginOpts,
): Promise<{ deleted: number }> {
  const qs = targetType ? `?targetType=${targetType}` : '';
  const data = await apiRequest<{ success: boolean; deleted: number }>(
    apiUrl,
    `/api/decisions/${encodeURIComponent(targetId)}${qs}`,
    'DELETE',
    undefined,
    opts,
  );
  return { deleted: data.deleted || 0 };
}

/**
 * Result of checking whether a moderation action actually landed.
 *
 * `null` means the check could not be completed. It is deliberately distinct
 * from `false`: an unreachable relay tells us nothing, and must never be
 * presented to a moderator as a completed ban or deletion.
 */
export type VerificationOutcome = boolean | null;

// Verify that a pubkey was actually banned on the relay
export async function verifyPubkeyBanned(
  apiUrl: string,
  pubkey: string
): Promise<VerificationOutcome> {
  try {
    // Give the relay a moment to process
    await new Promise(resolve => setTimeout(resolve, 500));

    const bannedList = await listBannedPubkeys(apiUrl);
    return bannedList.some(entry => isListedPubkey(entry.pubkey, pubkey));
  } catch {
    return null;
  }
}

// useModerationStatus matches the ban list case-insensitively and lets this
// check's answer outrank it, so the two must agree: a report's p tag is not
// normalized, and older entries in funnelcake's list can be uppercase.
function isListedPubkey(entryPubkey: unknown, pubkey: string): boolean {
  return typeof entryPubkey === 'string' && entryPubkey.toLowerCase() === pubkey.toLowerCase();
}

// Verify that a pubkey was actually unbanned on the relay
export async function verifyPubkeyUnbanned(
  apiUrl: string,
  pubkey: string
): Promise<VerificationOutcome> {
  try {
    await new Promise(resolve => setTimeout(resolve, 500));

    const bannedList = await listBannedPubkeys(apiUrl);
    return !bannedList.some(entry => isListedPubkey(entry.pubkey, pubkey));
  } catch {
    return null;
  }
}

// Verify that an event was actually deleted from the relay
export async function verifyEventDeleted(
  eventId: string,
  relayUrl: string
): Promise<VerificationOutcome> {
  try {
    // Give the relay a moment to process
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Try to fetch the event from the relay
    const ws = new WebSocket(relayUrl);

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        ws.close();
        resolve(null); // Never answered — unknown, not deleted
      }, 5000);

      ws.onopen = () => {
        // Send a REQ for this specific event
        const subId = `verify-${Date.now()}`;
        ws.send(JSON.stringify(['REQ', subId, { ids: [eventId] }]));
      };

      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (msg[0] === 'EVENT' && msg[2]?.id === eventId) {
            // Event still exists!
            clearTimeout(timeout);
            ws.close();
            resolve(false);
          } else if (msg[0] === 'EOSE') {
            // End of stored events - event not found = deleted
            clearTimeout(timeout);
            ws.close();
            resolve(true);
          }
        } catch {
          // Ignore parse errors
        }
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        ws.close();
        resolve(null); // Could not reach the relay — unknown, not deleted
      };
    });
  } catch {
    return null; // Could not reach the relay — unknown, not deleted
  }
}

// Verify that media was actually blocked
export async function verifyMediaBlocked(apiUrl: string, sha256: string): Promise<boolean> {
  try {
    // Give the moderation service a moment to process
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Check the moderation status
    const status = await checkMediaStatus(apiUrl, sha256);
    return status?.action === 'PERMANENT_BAN';
  } catch {
    return false;
  }
}

// Verify that media was actually age-restricted
export async function verifyAgeRestricted(apiUrl: string, sha256: string): Promise<boolean> {
  try {
    // Give the moderation service a moment to process
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Check the moderation status
    const status = await checkMediaStatus(apiUrl, sha256);
    return status?.action === 'AGE_RESTRICTED';
  } catch {
    return false;
  }
}

// Combined verification for block & delete action
export interface VerificationResult {
  /** true = confirmed gone, false = still present, null = could not confirm */
  eventDeleted: VerificationOutcome;
  mediaBlocked: { hash: string; blocked: boolean }[];
  allSuccessful: boolean;
}

export async function verifyModerationAction(
  apiUrl: string,
  eventId: string,
  mediaHashes: string[],
  relayUrl: string
): Promise<VerificationResult> {
  // Run verifications in parallel
  const [eventDeleted, ...mediaResults] = await Promise.all([
    verifyEventDeleted(eventId, relayUrl),
    ...mediaHashes.map(async hash => ({
      hash,
      blocked: await verifyMediaBlocked(apiUrl, hash),
    })),
  ]);

  const mediaBlocked = mediaResults as { hash: string; blocked: boolean }[];
  const allMediaBlocked = mediaBlocked.every(m => m.blocked);

  return {
    eventDeleted,
    mediaBlocked,
    // An unconfirmed deletion is not a successful one.
    allSuccessful: eventDeleted === true && allMediaBlocked,
  };
}

// Extract sha256 hashes from media URLs in content or tags
export function extractMediaHashes(content: string, tags: string[][]): string[] {
  return extractSharedMediaHashes(content, tags);
}

// The same files, with a video's separately uploaded thumbnails kept apart
export function extractMediaFiles(content: string, tags: string[][]): MediaFiles {
  return extractSharedMediaFiles(content, tags);
}

// Scene classification from VLM
export interface SceneClassificationData {
  topics?: string[];
  setting?: string;
  objects?: string[];
  activities?: string[];
  mood?: string;
  description?: string;
  labels?: string[];
}

// Topic profile from VTT transcript
export interface TopicProfileData {
  topics?: Array<{ category: string; confidence: number; keywords_matched?: string[] }>;
  primary_topic?: string;
  has_speech?: boolean;
  language_hint?: string;
}

// Full classifier data from moderation service
export interface ClassifierData {
  rawClassifierData?: Record<string, unknown>;
  sceneClassification?: SceneClassificationData;
  topicProfile?: TopicProfileData;
}

// Fetch classifier data (scene classification + topic profile)
export async function getClassifierData(apiUrl: string, sha256: string): Promise<ClassifierData | null> {
  try {
    const response = await fetchWithTimeout(`${apiUrl}/api/check-classifier/${sha256}`, {
      method: 'GET',
      headers: getApiHeaders(apiUrl),
    }, 'Classifier data', { mutates: false });

    if (!response.ok) {
      if (response.status === 404) return null;
      throw new ApiError(`HTTP ${response.status}: ${response.statusText}`);
    }

    return await response.json() as ClassifierData;
  } catch (error) {
    console.error('Failed to fetch classifier data:', error);
    return null;
  }
}

// AI Detection types (Reality Defender multi-provider aggregation)
export type AIVerdict = 'AUTHENTIC' | 'UNCERTAIN' | 'LIKELY_AI';
export type AIProviderStatus = 'pending' | 'processing' | 'complete' | 'error';

export interface AIProviderBreakdown {
  face_swap?: number | null;
  lip_sync?: number | null;
  voice_clone?: number | null;
  full_synthetic?: number | null;
  confidence?: number | null;
  deepfake_score?: number | null;
  ai_generated_score?: number | null;
  synthetic_score?: number | null;
  deepfake_probability?: number | null;
  detection_score?: number | null;
  techniques_detected?: string[];
}

export interface AIProviderResult {
  status: AIProviderStatus;
  score: number | null;
  verdict: AIVerdict | null;
  error: string | null;
  breakdown?: AIProviderBreakdown | null;
}

export interface AIConsensus {
  verdict: AIVerdict;
  confidence: 'high' | 'medium' | 'low';
  agreement: 'unanimous' | 'majority' | 'split';
}

export interface AIDetectionDetails {
  consensus: AIConsensus | null;
  providers: {
    reality_defender?: AIProviderResult;
    hive?: AIProviderResult;
    sensity?: AIProviderResult;
  };
  aggregation_method: string;
  average_score?: number;
  max_score?: number;
  provider_count?: number;
  skipped?: boolean;
  reason?: string;
  message?: string;
}

export interface AIDetectionResult {
  status: 'pending' | 'processing' | 'complete' | 'error';
  scores: {
    ai_generated: number;
    deepfake: number;
  };
  details: {
    ai_detection: AIDetectionDetails;
  };
  metadata: {
    job_status: string;
    job_id: string | null;
    media_hash?: string;
    submitted?: string;
    completed?: string;
    error?: string;
  };
}

// Fetch AI detection results by event ID (via worker proxy)
export async function getAIDetectionResult(apiUrl: string, eventId: string): Promise<AIDetectionResult | null> {
  try {
    const response = await fetchWithTimeout(`${apiUrl}/api/realness/jobs/${eventId}`, {
      method: 'GET',
      headers: { ...getApiHeaders(apiUrl, ''), 'Accept': 'application/json' },
    }, 'AI detection result', { mutates: false });

    if (!response.ok) {
      if (response.status === 404) return null;
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const job = await response.json();

    // Normalize the response to our standard format
    return normalizeAIDetectionResponse(job);
  } catch (error) {
    console.error('Failed to fetch AI detection result:', error);
    return null;
  }
}

// Submit video for AI detection analysis (via worker proxy)
export async function submitAIDetection(
  apiUrl: string,
  videoUrl: string,
  sha256: string,
  eventId?: string,
  opts?: LoginOpts,
): Promise<{ jobId: string; status: string } | null> {
  try {
    const response = await fetchWithTimeout(`${apiUrl}/api/realness/analyze`, {
      method: 'POST',
      headers: { ...getApiHeaders(apiUrl), ...loginHeader(opts?.loginToken) },
      body: JSON.stringify({
        videoUrl,
        mediaHash: sha256,
        ...(eventId && { eventId }),
      }),
    }, 'AI detection submit', { mutates: true });

    if (!response.ok) {
      let code: string | undefined;
      try {
        const parsed = (await response.json()) as { code?: unknown } | null;
        if (typeof parsed?.code === 'string') code = parsed.code;
      } catch {
        // empty or non-JSON body
      }
      const loginRefused = handleLoginRefusal(code, { prompt: true });
      if (loginRefused) throw new ApiError(loginRefused, response.status, response.statusText, code);
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const result = await response.json();
    return {
      jobId: result.jobId || result.event_id || sha256,
      status: result.status || 'pending',
    };
  } catch (error) {
    // Other failures come back as null, which the screen words generically. A
    // missing login is thrown on, so the screen's catch shows the plain
    // message beside the sign-in prompt.
    if (error instanceof ApiError && isModeratorLoginRequired(error.code)) throw error;
    console.error('Failed to submit AI detection:', error);
    return null;
  }
}

// Normalize raw job response to AIDetectionResult format
function normalizeAIDetectionResponse(job: Record<string, unknown>): AIDetectionResult {
  const results = (job.results || {}) as Record<string, Record<string, unknown>>;
  const scores = { ai_generated: 0, deepfake: 0 };
  const providers: AIDetectionDetails['providers'] = {};
  const providerScores: Array<{ provider: string; score: number }> = [];

  // Process each provider
  for (const [name, result] of Object.entries(results)) {
    const score = typeof result.score === 'number' ? result.score : null;
    // Normalize verdict to uppercase (realness returns lowercase)
    const rawVerdict = result.verdict as string | undefined;
    const normalizedVerdict = rawVerdict ? rawVerdict.toUpperCase() as AIVerdict : null;
    const providerResult: AIProviderResult = {
      status: (result.status as AIProviderStatus) || 'pending',
      score,
      verdict: normalizedVerdict || getVerdictFromScore(score),
      error: (result.error as string) || null,
      breakdown: extractBreakdown(name, result.raw as Record<string, unknown>),
    };

    if (name === 'reality_defender') {
      providers.reality_defender = providerResult;
    } else if (name === 'hive') {
      providers.hive = providerResult;
    } else if (name === 'sensity') {
      providers.sensity = providerResult;
    }

    if (result.status === 'complete' && score !== null) {
      providerScores.push({ provider: name, score });
    }
  }

  // Aggregate scores
  if (providerScores.length > 0) {
    const maxScore = Math.max(...providerScores.map(p => p.score));
    scores.ai_generated = maxScore;

    // Deepfake uses Reality Defender and Sensity only
    const deepfakeProviders = providerScores.filter(
      p => p.provider === 'reality_defender' || p.provider === 'sensity'
    );
    scores.deepfake = deepfakeProviders.length > 0
      ? Math.max(...deepfakeProviders.map(p => p.score))
      : maxScore;
  }

  // Determine consensus
  const verdicts = providerScores.map(p => getVerdictFromScore(p.score));
  const consensus = determineConsensus(verdicts);

  return {
    status: (job.status as 'pending' | 'processing' | 'complete' | 'error') || 'pending',
    scores,
    details: {
      ai_detection: {
        consensus,
        providers,
        aggregation_method: 'max_score',
        average_score: providerScores.length > 0
          ? providerScores.reduce((sum, p) => sum + p.score, 0) / providerScores.length
          : undefined,
        max_score: providerScores.length > 0
          ? Math.max(...providerScores.map(p => p.score))
          : undefined,
        provider_count: providerScores.length,
      },
    },
    metadata: {
      job_status: (job.status as string) || 'unknown',
      job_id: (job.event_id as string) || (job.job_id as string) || null,
      media_hash: job.media_hash as string | undefined,
      // Map realness field names (submitted_at/completed_at) to our format
      submitted: (job.submitted_at as string) || (job.submitted as string) || undefined,
      completed: (job.completed_at as string) || (job.completed as string) || undefined,
    },
  };
}

function getVerdictFromScore(score: number | null): AIVerdict | null {
  if (score === null) return null;
  if (score < 0.3) return 'AUTHENTIC';
  if (score < 0.7) return 'UNCERTAIN';
  return 'LIKELY_AI';
}

function determineConsensus(verdicts: (AIVerdict | null)[]): AIConsensus | null {
  const valid = verdicts.filter((v): v is AIVerdict => v !== null);
  if (valid.length === 0) return null;

  const counts = { AUTHENTIC: 0, UNCERTAIN: 0, LIKELY_AI: 0 };
  valid.forEach(v => counts[v]++);

  if (counts.AUTHENTIC === valid.length) {
    return { verdict: 'AUTHENTIC', confidence: 'high', agreement: 'unanimous' };
  }
  if (counts.LIKELY_AI === valid.length) {
    return { verdict: 'LIKELY_AI', confidence: 'high', agreement: 'unanimous' };
  }
  if (valid.length >= 2) {
    if (counts.AUTHENTIC >= 2) {
      return { verdict: 'AUTHENTIC', confidence: 'medium', agreement: 'majority' };
    }
    if (counts.LIKELY_AI >= 2) {
      return { verdict: 'LIKELY_AI', confidence: 'medium', agreement: 'majority' };
    }
  }

  return { verdict: 'UNCERTAIN', confidence: 'low', agreement: 'split' };
}

function extractBreakdown(
  provider: string,
  raw: Record<string, unknown> | undefined
): AIProviderBreakdown | null {
  if (!raw) return null;

  if (provider === 'reality_defender') {
    const result = raw.result as Record<string, unknown> | undefined;
    const details = result?.details as Record<string, unknown> | undefined;
    return {
      face_swap: details?.face_swap as number | null,
      lip_sync: details?.lip_sync as number | null,
      voice_clone: details?.voice_clone as number | null,
      full_synthetic: details?.full_synthetic as number | null,
      confidence: (result?.confidence as number) || null,
    };
  }

  if (provider === 'hive') {
    const result = (raw.result || raw) as Record<string, unknown>;
    return {
      deepfake_score: result.deepfake_score as number | null,
      ai_generated_score: result.ai_generated_score as number | null,
      synthetic_score: result.synthetic_score as number | null,
    };
  }

  if (provider === 'sensity') {
    const analysis = raw.analysis as Record<string, unknown> | undefined;
    return {
      deepfake_probability: analysis?.deepfake_probability as number | null,
      detection_score: analysis?.detection_score as number | null,
      confidence: analysis?.confidence as number | null,
      techniques_detected: (analysis?.techniques_detected as string[]) || [],
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Age Review
// ---------------------------------------------------------------------------

// Enforcement/response contract types live in shared/age-review.ts so the
// worker API and this client use one definition instead of duplicating it.
export type {
  AgeReviewCase,
  AgeReviewState,
  AgeBand,
  EnforcementLegStatus,
  AgeReviewEnforcement,
  AgeReviewCaseResponse,
} from '../../shared/age-review';

interface AgeReviewCasesResponse {
  total?: number;
  urgent?: number;
  success: boolean;
  cases: import('../../shared/age-review').AgeReviewCase[];
}

export async function getAgeReviewCases(
  apiUrl: string,
  params?: { state?: string; age_band?: string },
): Promise<AgeReviewCasesResponse> {
  const query = new URLSearchParams();
  if (params?.state) query.set('state', params.state);
  if (params?.age_band) query.set('age_band', params.age_band);
  const qs = query.toString();
  return apiRequest<AgeReviewCasesResponse>(apiUrl, `/api/age-review/cases${qs ? `?${qs}` : ''}`, 'GET');
}

/** Server-side search over every age-review case by pubkey, npub or stored
 * name (#446). Server-side because the case list is capped (#254). */
export async function searchAgeReviewCases(
  apiUrl: string,
  query: string,
): Promise<AgeReviewSearchResponse> {
  // Put the search term in the body so request URLs do not contain case names or pubkeys.
  return apiRequest<AgeReviewSearchResponse>(apiUrl, '/api/age-review/search', 'POST', { q: query }, { readOnly: true });
}

/** Per-state case counts for the age-review queue, server-computed over the
 * whole table so the drill-down chip counts survive the list query's LIMIT.
 * Band-scoped to match the list. */
export async function getAgeReviewCaseCounts(
  apiUrl: string,
  params?: { age_band?: string },
): Promise<import('../../shared/age-review').AgeReviewCountsResponse> {
  const query = new URLSearchParams();
  if (params?.age_band) query.set('age_band', params.age_band);
  const qs = query.toString();
  return apiRequest<import('../../shared/age-review').AgeReviewCountsResponse>(
    apiUrl, `/api/age-review/counts${qs ? `?${qs}` : ''}`, 'GET');
}

interface AgeReviewActivity {
  id: number;
  kind: 'appealed' | 'note' | 'undo';
  actor: string;
  content: string | null;
  created_at: string;
}

export function getAgeReviewActivity(apiUrl: string, caseId: string) {
  return apiRequest<{ activity: AgeReviewActivity[] }>(apiUrl, `/api/age-review/activity/${encodeURIComponent(caseId)}`, 'GET');
}

export function removeAgeReviewNote(apiUrl: string, caseId: string, id: number, opts: LoginOpts) {
  return apiRequest<{ success: boolean }>(apiUrl, `/api/age-review/activity/${encodeURIComponent(caseId)}/${id}`, 'DELETE', undefined, opts);
}

export async function getAgeReviewCase(
  apiUrl: string,
  caseId: string,
): Promise<AgeReviewCaseResponse> {
  return apiRequest<AgeReviewCaseResponse>(apiUrl, `/api/age-review/cases/${caseId}`, 'GET');
}

export interface ActiveAgeReviewCaseResponse {
  success: boolean;
  case: import('../../shared/age-review').AgeReviewCase | null;
}

/** Active (non-terminal) age-review case for a pubkey, or null. Read-only. */
export async function getActiveAgeReviewCase(
  apiUrl: string,
  pubkey: string,
): Promise<ActiveAgeReviewCaseResponse> {
  return apiRequest<ActiveAgeReviewCaseResponse>(apiUrl, `/api/age-review/active-case?pubkey=${encodeURIComponent(pubkey)}`, 'GET');
}

/** Account status for moderators: keycast's durable `verified_minor` flag and the
 * D1 registry's `protected_minor` (approved protected minor 13-15). A keycast blip
 * returns `{ success: false }` (HTTP 200) with the registry answer still set. */
export interface AccountStatusResponse {
  success: boolean;
  pubkey?: string;
  status?: string;
  suspended_reason?: string;
  suspended_at?: string;
  verified_minor?: boolean;
  verified_minor_at?: string;
  /** Keycast's email_unconfirmed. Only an explicit `true` means unconfirmed; absent means unknown. */
  email_unconfirmed?: boolean;
  /** D1 protected-minor registry (#192): true for an active subject; null when unknown. */
  protected_minor?: boolean | null;
  not_found?: boolean;
  error?: string;
}

export async function getAccountStatus(
  apiUrl: string,
  pubkey: string,
): Promise<AccountStatusResponse> {
  return apiRequest<AccountStatusResponse>(
    apiUrl,
    // Encoded so a report's attacker-authored p tag can't add path segments. This
    // doesn't stop a bare '..'; the report view only passes 64-hex pubkeys.
    `/api/account-status/${encodeURIComponent(pubkey)}`,
    'GET',
  );
}

export async function getAgeReviewFunnel(
  apiUrl: string,
  ageBand: string = 'age_13_15',
): Promise<import('../../shared/age-review').AgeReviewFunnelResponse> {
  return apiRequest<import('../../shared/age-review').AgeReviewFunnelResponse>(
    apiUrl,
    `/api/age-review/funnel?age_band=${encodeURIComponent(ageBand)}`,
    'GET',
  );
}

export async function updateAgeReviewCase(
  apiUrl: string,
  caseId: string,
  updates: Record<string, unknown>,
  opts?: LoginOpts,
): Promise<AgeReviewCaseResponse> {
  return apiRequest<AgeReviewCaseResponse>(apiUrl, `/api/age-review/cases/${caseId}`, 'PATCH', withoutModerator(updates), opts);
}

// Minor onboarding
export interface CreateMinorAccountResponse {
  success: boolean;
  pubkey?: string;
  claim_url?: string | null;
  expires_at?: string;
  account_state?: 'unclaimed' | 'claimed';
  case_id?: string;
  provisioning_operation_id?: string;
  replayed?: boolean;
  error?: string;
}

export async function createMinorAccount(
  apiUrl: string,
  username: string,
  displayName?: string,
  zendeskTicketId?: number,
  provisioningOperationId?: string,
  opts?: LoginOpts,
): Promise<CreateMinorAccountResponse> {
  const body: Record<string, unknown> = { username };
  if (displayName != null) body.display_name = displayName;
  if (zendeskTicketId != null) body.zendesk_ticket_id = zendeskTicketId;
  if (provisioningOperationId != null) body.provisioning_operation_id = provisioningOperationId;
  return apiRequest<CreateMinorAccountResponse>(apiUrl, '/api/age-review/create-minor-account', 'POST', body, opts);
}

// Bulk moderation
export { VALID_BULK_ACTIONS, type BulkAction, type BulkModerateResult, type BulkJob, type BulkJobStatus, type BulkKindCounts, type BulkNote, type BulkNotesPage };

// Optional job scope: `kind` is required for delete-kind (the one event kind it
// deletes) and rejected for every other action. The report attributes the job's
// per-event decision rows; the moderator comes from the login token.
export interface BulkModerateOptions {
  kind?: number;
  reportId?: string;
}

// Enqueue a bulk moderation job. Returns immediately with a jobId; the work runs
// in a queue consumer. Poll getBulkJobStatus until the job is terminal.
export async function bulkModerate(
  apiUrl: string,
  pubkey: string,
  action: BulkAction,
  reason?: string,
  options: BulkModerateOptions = {},
  opts?: LoginOpts,
): Promise<BulkEnqueueResponse> {
  const result = await apiRequest<BulkEnqueueResponse>(apiUrl, '/api/bulk-moderate', 'POST', withoutModerator({ pubkey, action, reason, ...options }), opts);
  if (!result.success || !result.jobId) {
    throw new ApiError('Failed to start bulk moderation');
  }
  return result;
}

// Fetch a bulk job's current state. `status` is terminal at 'done' | 'failed'.
export async function getBulkJobStatus(apiUrl: string, jobId: string): Promise<BulkJob> {
  return apiRequest<BulkJob>(apiUrl, `/api/bulk-moderate/status/${encodeURIComponent(jobId)}`, 'GET');
}

// The notes key of an age-review case's latest transition that kept bulk
// results (#299), with its step (`state`) and when it was kept, or a null key.
// Its notes are then read with getBulkJobNotes. A worker that predates kept
// notes answers 404.
export async function getAgeReviewBulkNotesJob(apiUrl: string, caseId: string): Promise<{ jobId: string | null; state?: string; keptAt?: string }> {
  return apiRequest<{ jobId: string | null; state?: string; keptAt?: string }>(apiUrl, `/api/bulk-moderate/case-notes/${encodeURIComponent(caseId)}`, 'GET');
}

// One page of a finished job's notes for a person, or of an age-review
// transition's notes and failure lines (#299), from `after` (a previous page's
// `next`), or the first page. A worker that predates notes has
// no such route and answers 404.
export async function getBulkJobNotes(apiUrl: string, jobId: string, after?: string): Promise<BulkNotesPage> {
  const query = after === undefined ? '' : `?after=${encodeURIComponent(after)}`;
  return apiRequest<BulkNotesPage>(apiUrl, `/api/bulk-moderate/notes/${encodeURIComponent(jobId)}${query}`, 'GET');
}

// Per-kind event counts for an account, from a full relay listing. When
// `complete` is false the counts are a lower bound.
export async function getBulkKindCounts(apiUrl: string, pubkey: string): Promise<BulkKindCounts> {
  return apiRequest<BulkKindCounts>(
    apiUrl, `/api/bulk-moderate/kind-counts?pubkey=${encodeURIComponent(pubkey)}`, 'GET', undefined,
    { timeoutMs: KIND_COUNTS_REQUEST_TIMEOUT_MS },
  );
}

// Delete media (convenience wrapper)
export async function deleteMedia(apiUrl: string, sha256: string, reason?: string, opts?: LoginOpts): Promise<ApiResponse> {
  return moderateMedia(apiUrl, sha256, 'DELETE', reason || 'Deleted by moderator', undefined, undefined, opts);
}

// Age review config
export interface AgeReviewConfig {
  auto_delete_on_deny: boolean;
}

export async function getAgeReviewConfig(apiUrl: string): Promise<AgeReviewConfig> {
  return apiRequest<AgeReviewConfig>(apiUrl, '/api/age-review/config', 'GET');
}

export async function updateAgeReviewConfig(
  apiUrl: string,
  config: Partial<AgeReviewConfig>,
  opts?: LoginOpts,
): Promise<AgeReviewConfig> {
  return apiRequest<AgeReviewConfig>(apiUrl, '/api/age-review/config', 'PUT', config, opts);
}
