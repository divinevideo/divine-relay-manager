import {
  type AgeReviewCase,
  type AgeReviewState,
  type AgeBand,
  AGE_BANDS,
  AGE_REVIEW_STATES,
  TERMINAL_STATES,
  ACCOUNT_RESTRICTED_AGE_REVIEW_STATES,
  foldByState,
  VALID_TRANSITIONS,
  isAccountRestrictedAgeReviewState,
  deriveResponseClock,
  type ModerationStatusResponse,
  AGE_REVIEW_DECISION_ACTION,
  AGE_REVIEW_SUPPORT_EMAIL,
  DEADLINE_DAYS,
  appealOwnsPause,
  undoRestartsResponse,
  defaultResolutionForBand,
  CLEAR_RESOLUTIONS,
  isClearResolution,
  type ClearResolution,
  type CaseNoticeOutcome,
  type EnforcementLegStatus,
  type AgeReviewEnforcement,
  type AgeReviewCaseResponse,
  type FunnelModerationCounts,
  type AgeReviewFunnelResponse,
  FUNNEL_ZENDESK_QUERIES,
} from '../../shared/age-review';
import { runBulkModeration, type BulkModerateEnv } from './bulk-moderate';
import { deleteBulkFailure, ensureBulkNotesTable, storeBulkNotes } from './bulk-notes';
import { getActiveAgeReviewCase } from './age-review-lookup';
import { isLowerHex64 } from './hex';
import { canonicalHex64 } from '../../shared/hex-id';
import { nip19 } from 'nostr-tools';
import { resolveZendeskCreds } from './zendesk-sync';
import { ageReviewNotesJobId, autoDeletePendingWarning, bulkLegStoppedWarning, MAX_NOTES_PER_WRITE, notSavedWarning, type AccountBulkAction, type BulkNote } from '../../shared/bulk-moderation';
import { suspendUser, unsuspendUser, banUser, clearVerifiedMinor, setVerifiedMinor, createMinorAccount, HEX_64, type KeycastEnv, type KeycastReason, type KeycastResult } from './keycast-client';
import { suspendPubkey, unsuspendPubkey, banPubkey, readPubkeyBan, type BanPubkeyResult, type SecretStoreSecret } from './nip86';
import { readSuspensionEntry, type SuspensionEntry } from './suspended-content';
import { ageReviewRestrictionNotice, type CaseNotice, type SendCaseNotice, type SendRestrictionNotice } from './age-review-notice';
import { withTimeLimit } from './timed-suspensions-io';
import { markHumanReviewed } from './human-decision';
import { buildAgeReviewIdentityBlock, buildClaimedParentName, toNpub } from './report-note';
import {
  approvalRegistryStatements,
  convergeProjection,
  clearSubject,
  fingerprintProvisioningRequest,
  markProjectionAttempt,
  markProjectionComplete,
  markProjectionUnclaimed,
  pendingProjectionJobs,
  pendingSubjectClears,
  rearmUnclaimedProjections,
  resolveByPubkey,
  settleSupersededClear,
  UUID_RE,
} from './protected-minors';
import { digestProvisioningFingerprint, findProvisioningTombstone, resolveTombstoneKey } from './retention';
import { errorNameOnly } from './error-name';
import { noteClaimedModerator } from './moderator-identity';
import { greenlightRetiredResponse } from './greenlight-retired';
import {
  parseConsentMultipart,
  trackConsentObject,
  deleteConsentObjectUnlessHeld,
  R2MultipartVideoWriter,
  ConsentUploadError,
  CONSENT_BODY_LIMIT,
  type ConsentMultipartResult,
  type ConsentVideoEnv,
} from './consent-video';

// banPubkey reports a ban that landed while its content purge errored or timed
// out as success, which is right for a moderator's Ban button. Deny and expiry
// exist to purge the account's posts, so for them that leg is not done: keep
// it failed, with the reason, so "Enforcement incomplete" still surfaces.
//
// A plain `ok` here means "ban in effect, purge scheduled", not "purge done":
// depending on funnelcake's BAN_PURGE_MODE the purge may not have run yet, and
// this guard cannot tell a finished purge from a pending one. See banPubkey in
// nip86.ts for what funnelcake's modes mean here.
function failUnlessPurgeConfirmed(result: BanPubkeyResult): { success: boolean; error?: string } {
  return result.contentRemovalUnconfirmed
    ? { success: false, error: `${BAN_APPLIED_PREFIX} content removal not confirmed: ${result.relayError}` }
    : result;
}

const BAN_APPLIED_PREFIX = 'Ban applied;';

// Whether a denial's relay ban is in effect: the leg succeeded, or only its
// content purge went unconfirmed (failUnlessPurgeConfirmed). The person is
// banned either way.
function banApplied(succeeded: boolean, error: string | undefined): boolean {
  return succeeded || (error?.startsWith(BAN_APPLIED_PREFIX) ?? false);
}

// How long a relay read that only decides a case's message may take, as a
// whole. callNip86Rpc awaits the signing key (a Secrets Store lookup in
// production) before its own 5s fetch timeout starts, so without this a stalled
// lookup would hold up the enforcement legs after the read. 1s over that fetch
// timeout, for the key.
const NOTICE_READ_TIMEOUT_MS = 6_000;

// A relay read for a case's message, bounded by NOTICE_READ_TIMEOUT_MS. A read
// that throws or takes longer answers 'unknown', so no message is sent and
// enforcement carries on.
async function noticeRead<T>(what: string, read: () => Promise<T>, deadline = Infinity): Promise<T | 'unknown'> {
  const budget = Math.min(NOTICE_READ_TIMEOUT_MS, deadline - Date.now());
  if (budget <= 0) return 'unknown';
  try {
    return await withTimeLimit(what, budget, () => read());
  } catch (error) {
    console.error(`[age-review] ${what} for the case message failed:`, errorNameOnly(error));
    return 'unknown';
  }
}

// Runs convergeProjection after a keycast projection landed (#192). The
// projection itself already succeeded, so a failed re-arm is logged rather than
// turned into a 500 or a retry of the call that worked.
async function convergeAfterProjection(
  db: D1Database, pubkey: string, projected: 'active' | 'cleared',
): Promise<void> {
  try {
    await convergeProjection(db, pubkey, projected);
  } catch (error) {
    console.error(`[age-review] Protected-minor projection convergence (${projected}) failed:`, error);
  }
}

/**
 * The identity a case captured at creation, as stored on `age_review_cases`.
 * Every field is optional: capture is best-effort, and an account that had no
 * profile -- or whose profile was already hidden by enforcement -- yields none.
 */
type AgeReviewCaseIdentity = Pick<
  Partial<AgeReviewCase>,
  'account_name' | 'account_nip05' | 'account_vine_username' | 'appeal_deadline_at'
>;

export interface AgeReviewEnv extends BulkModerateEnv, KeycastEnv, ConsentVideoEnv {
  SLACK_WEBHOOK_URL?: string;
  PROTECTED_MINOR_TOMBSTONE_KEY?: string | SecretStoreSecret;
  ZENDESK_SUBDOMAIN?: string | SecretStoreSecret;
  ZENDESK_API_TOKEN?: string | SecretStoreSecret;
  ZENDESK_EMAIL?: string | SecretStoreSecret;
  ZENDESK_FIELD_CATEGORY?: string;
  ZENDESK_FIELD_ISSUE?: string;
  ZENDESK_FIELD_AGE_REVIEW_DEADLINE?: string;
  // Group to route resolved tickets to (the Trust & Safety queue), instead of
  // assigning the API credential's owner. Numeric Zendesk group id as a string.
  ZENDESK_GROUP_ID?: string;
  // Identity domain used to derive an account's NIP-05 from its username on the
  // operator-created path. Environment-specific: staging accounts do not live
  // under the production domain.
  NIP05_DOMAIN?: string;
  // Service binding to divine-name-server, for the search's username lookup.
  // Bound in production only (wrangler.prod.toml).
  NAME_SERVER?: Fetcher;
}

interface ZendeskClientConfig {
  auth: string;
  baseUrl: string;
  email: string;
}

// ---------------------------------------------------------------------------
// Admin API handlers (behind verifyAdminAccess)
// ---------------------------------------------------------------------------

const AGE_CHECK_CONTACTED_SQL = `state = 'open_reported' AND created_via IN ('report','private_report')
  AND age_check_status = 'sent' AND closed_at IS NULL AND redacted_at IS NULL`;
const AGE_CHECK_FOLLOWUP_SQL = `(${AGE_CHECK_CONTACTED_SQL} AND age_check_ticket_id IS NULL AND age_check_at <= datetime('now','-48 hours')) IS TRUE AS age_check_followup`;

export async function handleGetAgeReviewCases(
  request: Request,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);

  const url = new URL(request.url);
  const stateFilter = url.searchParams.get('state');
  const bandFilter = url.searchParams.get('age_band');

  const conditions: string[] = [];
  const binds: string[] = [];

  if (stateFilter === 'active') {
    conditions.push(`state NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})`);
    binds.push(...TERMINAL_STATES);
  } else if (stateFilter === 'closed') {
    conditions.push(`state IN (${TERMINAL_STATES.map(() => '?').join(',')})`);
    binds.push(...TERMINAL_STATES);
  } else if (stateFilter && AGE_REVIEW_STATES.includes(stateFilter as AgeReviewState)) {
    conditions.push('state = ?');
    binds.push(stateFilter);
  }

  if (bandFilter && AGE_BANDS.includes(bandFilter as AgeBand)) {
    conditions.push('suspected_age_band = ?');
    binds.push(bandFilter);
  }

  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const due = 'datetime(COALESCE(appeal_deadline_at, CASE WHEN clock_paused = 0 THEN deadline_at END))';
  // Keep urgent cases first. Within each group show appeals before
  // ordinary cases so the generic Buzz link works even at the list cap.
  // Classify before the cap, without changing any enforcement deadlines.
  const result = await env.DB.prepare(`SELECT *,
    ${AGE_CHECK_FOLLOWUP_SQL}
    FROM age_review_cases${where}
    ORDER BY (${due} <= datetime('now', '+2 days')) IS TRUE DESC,
      appeal_deadline_at IS NOT NULL DESC,
      CASE WHEN (${due} <= datetime('now', '+2 days')) IS TRUE THEN ${due} END ASC,
      (${AGE_CHECK_CONTACTED_SQL} AND age_check_ticket_id IS NOT NULL) DESC,
      age_check_followup DESC, ${due} IS NULL, ${due} ASC, id ASC LIMIT 500`).bind(...binds).all<AgeReviewCase>();
  const counts = stateFilter === 'active' && result.results.length === 500
    ? await env.DB.prepare(`SELECT COUNT(*) AS total,
        COUNT(CASE WHEN ${due} <= datetime('now', '+2 days') THEN 1 END) AS urgent
        FROM age_review_cases${where}`).bind(...binds).first()
    : null;
  return json({ success: true, cases: result.results, ...counts }, 200, corsHeaders);
}

/**
 * Per-state case counts for the moderator queue — one `GROUP BY state` over the
 * whole table (age-band scoped to match the list). Returned as `by_state` so the
 * queue's drill-down chip counts are exact regardless of the list query's LIMIT
 * 500, which a client-side tally over the capped list could not be.
 */
export async function handleGetAgeReviewCaseCounts(
  request: Request,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);

  const bandFilter = new URL(request.url).searchParams.get('age_band');
  let query = 'SELECT state, COUNT(*) AS n FROM age_review_cases';
  const binds: string[] = [];
  if (bandFilter && AGE_BANDS.includes(bandFilter as AgeBand)) {
    query += ' WHERE suspected_age_band = ?';
    binds.push(bandFilter);
  }
  query += ' GROUP BY state';

  const result = await env.DB.prepare(query).bind(...binds).all<{ state: string; n: number }>();
  return json({ success: true, by_state: foldByState(result.results ?? []) }, 200, corsHeaders);
}

const AGE_REVIEW_SEARCH_LIMIT = 50;
const AGE_REVIEW_SEARCH_MIN_TEXT = 2;
const USERNAME_LOOKUP_TIMEOUT_MS = 2000;
// NIP-05 limits a local part to these characters.
const NIP05_LOCAL_PART = /^[a-z0-9._-]+$/;

// Keys pasted into the search box (lowercased by then), never looked up:
// a lookup puts the name in a URL, which request logs can keep. An nsec is a private
// key, so it is refused anywhere in the text. An npub or nprofile reaches here
// only if it did not decode, and 40 or more hex digits only if not exactly 64.
const KEY_SHAPED = /nsec1|^(?:npub|nprofile)1|^[0-9a-f]{40,}$/;

function isUsernameCandidate(name: string): boolean {
  if (KEY_SHAPED.test(name)) return false;
  if (name.length > 63) return false;
  if (NIP05_LOCAL_PART.test(name)) return true;
  // The Divine name server also accepts internationalized DNS labels.
  // Encode the input as host data and check that IDNA produces one label.
  try {
    const { hostname } = new URL(`https://${encodeURIComponent(name)}.invalid`);
    return /^[a-z0-9-]{1,63}\.invalid$/.test(hostname);
  } catch {
    return false;
  }
}

type UsernameLookup =
  | { status: 'found'; name: string; pubkey: string; exact: boolean }
  | { status: 'not_found' | 'unavailable' | 'skipped' };

/**
 * Resolve a typed Divine username to the pubkey that holds it now, through the
 * NIP-05 endpoint on NIP05_DOMAIN (the Divine name server). Only cases saved
 * with the username in their NIP-05 or vine username are findable by name, so
 * this covers an account whose profile never carried it or whose profile
 * lookup failed when the case opened.
 *
 * It answers with the CURRENT holder: a username given up and taken by someone
 * else points at the new account, so the client labels these results.
 *
 * Reached over the NAME_SERVER service binding, never a plain fetch: the name
 * server is a Worker routed on this worker's own zone, and a Worker's fetch to
 * its own zone goes to the zone's origin, skipping Workers routed there (and
 * sending the moderator's query to that origin). The URL keeps the NIP-05 path
 * and query; the binding routes it to the name server whatever the host.
 *
 * Runs only with BOTH the binding and NIP05_DOMAIN, which production alone has
 * (wrangler.prod.toml; test/name-server-lookup-config.test.ts pins staging and
 * local to neither), so those environments never call the production name
 * server. Best-effort: a slow, failed, redirected or malformed answer is
 * 'unavailable' and the search goes on with saved names. No caching here beyond
 * what the endpoint's own headers give.
 */
async function lookupUsernamePubkey(query: string, env: AgeReviewEnv): Promise<UsernameLookup> {
  const name = query.toLowerCase();
  if (!env.NAME_SERVER || !env.NIP05_DOMAIN || !isUsernameCandidate(name)) return { status: 'skipped' };
  try {
    // Redirects are not followed: a 3xx fails `res.ok` below rather than
    // sending the query, and trusting the answer from, wherever it points.
    const res = await env.NAME_SERVER.fetch(
      `https://${env.NIP05_DOMAIN}/.well-known/nostr.json?name=${encodeURIComponent(name)}`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(USERNAME_LOOKUP_TIMEOUT_MS), redirect: 'manual' },
    );
    if (!res.ok) {
      console.warn(`[age-review search] username lookup answered ${res.status}`);
      return { status: 'unavailable' };
    }
    const body: unknown = await res.json();
    const names = (body as { names?: unknown } | null)?.names;
    if (typeof names !== 'object' || names === null || Array.isArray(names)) {
      console.warn('[age-review search] username lookup returned no names object');
      return { status: 'unavailable' };
    }
    // The name server keys the answer by the name as queried.
    if (!Object.hasOwn(names, name)) return { status: 'not_found' };
    const pubkey = (names as Record<string, unknown>)[name];
    if (!isLowerHex64(pubkey)) {
      console.warn('[age-review search] username lookup returned a malformed pubkey');
      return { status: 'unavailable' };
    }
    // The answer is keyed by the name as queried, not the name matched, so
    // `exact` claims the query is that username only when the name server
    // cannot have matched another spelling. Its dotless fallback
    // (divine-name-server src/routes/nip05.ts) would answer a dotted query
    // with the holder of the name minus its dots; today that server refuses
    // dotted names (validateUsername), so that part is defensive. It also
    // folds compatibility letters (styled, fullwidth, ligatures) to the plain
    // username through IDNA, so a query NFKC changes is another spelling.
    // Comparing against NFC keeps a decomposed accent, the same letter, exact.
    // IDNA also drops most default-ignorable characters (a zero-width space, a
    // soft hyphen), which NFKC keeps, so a query holding one is another
    // spelling. The joiners it keeps in context (ZWNJ, ZWJ) are caught too,
    // which only errs toward the "resolves to" wording.
    const exact = !name.includes('.') && name.normalize('NFC') === name.normalize('NFKC')
      && !/\p{Default_Ignorable_Code_Point}/u.test(name);
    return { status: 'found', name, pubkey: pubkey as string, exact };
  } catch (err) {
    console.warn('[age-review search] username lookup failed:', errorNameOnly(err));
    return { status: 'unavailable' };
  }
}

// The search's order, for merging the username's cases into the name matches:
// open before closed, newest first, then id. Mirrors the SQL ORDER BY below.
function compareSearchRows(a: AgeReviewCase, b: AgeReviewCase): number {
  const closed = (c: AgeReviewCase) => (TERMINAL_STATES.includes(c.state) ? 1 : 0);
  return closed(a) - closed(b)
    || (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// The pubkey a search query names: 64-character hex in either case, an npub or
// an nprofile, bare or as a NIP-21 `nostr:` link (what clients copy). Null for
// anything else, which is then matched as text. Cases are stored under a
// lowercase pubkey (#313), so the result is lowercase.
function searchQueryPubkey(query: string): string | null {
  const hex = canonicalHex64(query);
  if (hex) return hex;
  const bech32 = query.replace(/^nostr:/i, '');
  if (!/^(?:npub|nprofile)1/i.test(bech32)) return null;
  try {
    const decoded = nip19.decode(bech32);
    if (decoded.type === 'npub') return canonicalHex64(decoded.data);
    if (decoded.type === 'nprofile') return decoded.data.pubkey;
  } catch {
    // Not a valid encoding: search for it as text instead.
  }
  return null;
}

/**
 * POST /api/age-review/search with a JSON body containing the search term as q.
 *
 * Finds cases across every state and age band, for the queue's search box
 * (#446). It runs here rather than over the loaded list because that list is
 * capped at 500 rows (#254).
 *
 * A pubkey query (hex, npub or nprofile) is an exact match on the case's
 * pubkey. Anything else is a substring match on the identity stored on the case
 * when it opened: the profile name, the NIP-05 (which carries a Divine username
 * as `_@<username>.<domain>`) and the vine username. Those columns are the
 * source because enforcement hides a banned account's profile from relay
 * queries, so a live lookup would miss exactly the accounts moderators most
 * need to find. Retention clears those columns on old closed cases, so those
 * are found by pubkey only.
 *
 * The table holds one row per case, so the substring match is a full scan by
 * design; a substring match cannot use an index anyway. A pubkey query
 * uses idx_age_review_pubkey. SQLite's lower() folds case for ASCII letters only.
 */
export async function handleSearchAgeReviewCases(
  request: Request,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const headers = { ...corsHeaders, 'Cache-Control': 'private, no-store' };
  const body = await request.json().catch(() => null) as { q?: unknown } | null;
  const query = typeof body?.q === 'string' ? body.q.trim() : '';
  const pubkey = searchQueryPubkey(query);
  if (!pubkey && query.length < AGE_REVIEW_SEARCH_MIN_TEXT) {
    return json({ success: false, error: `Search needs at least ${AGE_REVIEW_SEARCH_MIN_TEXT} characters` }, 400, headers);
  }
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, headers);

  let where: string;
  let binds: string[];
  if (pubkey) {
    where = 'pubkey = ?';
    binds = [pubkey];
  } else {
    // instr, not LIKE: D1 caps a LIKE pattern at 50 bytes, which a mistyped
    // npub exceeds. It also matches % and _ as typed.
    // instr compares code points, and an accented name can be saved composed
    // (NFC, "é") or decomposed (NFD, "e" plus a combining accent), so the query
    // is tried in both forms, and as typed: some text is in neither form as
    // saved (a Kelvin sign, which both rewrite as K). An ASCII query has one.
    const forms = [...new Set([query, query.normalize('NFC'), query.normalize('NFD')])];
    const columns = ['account_name', 'account_nip05', 'account_vine_username'];
    where = forms.flatMap(() => columns.map(column => `instr(lower(${column}), lower(?)) > 0`)).join(' OR ');
    binds = forms.flatMap(form => columns.map(() => form));
  }
  // Open cases first, as the likelier reason to search; newest first within
  // each. One row past the limit tells us the list was cut short.
  const terminal = TERMINAL_STATES.map(() => '?').join(',');
  const db = env.DB;
  const select = (whereSql: string, whereBinds: string[]) => db.prepare(
    `SELECT *, ${AGE_CHECK_FOLLOWUP_SQL} FROM age_review_cases WHERE ${whereSql}
     ORDER BY (state IN (${terminal})) ASC, created_at DESC, id ASC
     LIMIT ${AGE_REVIEW_SEARCH_LIMIT + 1}`,
  ).bind(...whereBinds, ...TERMINAL_STATES).all<AgeReviewCase>();

  // The username lookup runs beside the name query, so a slow name server
  // costs at most its timeout, not that plus the query.
  const [result, username] = await Promise.all([
    select(where, binds),
    pubkey ? Promise.resolve<UsernameLookup>({ status: 'skipped' }) : lookupUsernamePubkey(query, env),
  ]);
  let rows = result.results ?? [];
  let truncated = rows.length > AGE_REVIEW_SEARCH_LIMIT;
  if (username.status === 'found') {
    // The username's holder is the account the query names (for a non-exact
    // query, the account the name server resolved it to), so its cases take
    // their places under the cap first and the name matches fill the rest. In
    // plain order, 50 newer open name matches pushed them out.
    const owned = (await select('pubkey = ?', [username.pubkey])).results ?? [];
    const ownedIds = new Set(owned.map(r => r.id));
    const others = rows.filter(r => !ownedIds.has(r.id));
    // Each query stops one row past the cap, so more than 50 between the two
    // (they share no case) means some were left out, and 50 or fewer means
    // both lists are complete.
    truncated = owned.length + others.length > AGE_REVIEW_SEARCH_LIMIT;
    rows = [...owned, ...others].slice(0, AGE_REVIEW_SEARCH_LIMIT).sort(compareSearchRows);
  }
  return json({
    success: true,
    cases: rows.slice(0, AGE_REVIEW_SEARCH_LIMIT),
    truncated,
    // An empty pubkey result is definitive. A name miss can still leave
    // cases that are only findable by pubkey.
    match: pubkey ? 'pubkey' : 'name',
    username_lookup: username.status,
    username: username.status === 'found'
      ? { name: username.name, pubkey: username.pubkey, exact: username.exact }
      : null,
  }, 200, headers);
}

export async function handleGetAgeReviewCase(
  caseId: string,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);

  const row = await env.DB.prepare('SELECT * FROM age_review_cases WHERE id = ?')
    .bind(caseId).first<AgeReviewCase>();

  if (!row) return json({ success: false, error: 'Case not found' }, 404, corsHeaders);
  return json({ success: true, case: row }, 200, corsHeaders);
}

/**
 * Refuse-and-route guard shared by the interactive enforcement endpoints
 * (relay-rpc suspend/unsuspend/unban, bulk-moderate enqueue, and
 * moderate-media on the account a request names or, for a SAFE or
 * AGE_RESTRICTED, on the file's owner): if the pubkey has
 * an open (non-terminal) age-review case, returns a structured 409
 * (`age_review_active` + caseId/state) that the frontend turns into a redirect
 * to the case; returns null when nothing blocks the action.
 *
 * Fails open by default: the guard is a safety net (the report hand-off is the
 * primary path), so a transient D1 error must not block core moderation — log
 * and proceed. Age-review's own enforcement calls the nip86 helpers /
 * runBulkModeration directly, so it never hits the guarded endpoints.
 *
 * `failClosed` inverts that for the REVERSAL direction, where the default is
 * the wrong trade. Failing open on a suspend over-enforces: visible, and
 * undone by the moderator who did it. Failing open on an unsuspend or unban
 * silently LIFTS a minor-safety hold while reporting success, so nobody learns
 * the check never ran — and those calls now arrive from automation rather than
 * a human who might notice. The cost is that a real outage blocks reversals
 * entirely, which is accepted: an outage long enough to matter is not tenable
 * and has to be fixed rather than papered over. `banpubkey` is unguarded, so
 * severe enforcement still works throughout.
 *
 * Under `failClosed` there are two ways the check "cannot happen", and both
 * refuse identically: no DB binding, and a thrown lookup. A non-canonical pubkey
 * in the request is NOT one of them: it lifts nothing on the account a case is
 * about (see the guard body), so there is nothing to refuse on its behalf.
 *
 * `failClosed` is opt-in PER CALL SITE, not a property of the guard. Four call
 * sites pass it today: relay-rpc's reversals, bulk-moderate's loosening
 * actions (age-gate-all, un-age-restrict-all), moderate-media's account
 * check (a note's Restore), and moderate-media's lift guard (a SAFE or
 * AGE_RESTRICTED, #335). The lift guard checks the owner the media server
 * names and, when the lift check names one, the account moderation-service
 * records as the file's uploader (moderation-service#242). It refuses a
 * non-canonical uploader before calling here, since this guard's "no case"
 * for one would allow the lift. The rest of bulk deliberately fails open; see
 * LOOSENS_AGE_REVIEW_HOLD in bulk-moderate.ts.
 */
export async function ageReviewActiveGuard(
  pubkey: string,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
  error: string,
  opts: { failClosed?: boolean } = {},
): Promise<Response | null> {
  // 503, not 409: "could not check" is a different answer from "there is a
  // case", and 5xx is the retryable class. No caseId/state, since neither is
  // known.
  const cannotCheck = () => json({
    success: false,
    error: 'Could not check age-review status. Try again.',
    code: 'age_review_check_failed',
  }, 503, corsHeaders);

  // A non-canonical pubkey in the request proceeds in both modes, and that is not
  // the same omission the earlier version made. It skipped on the stated grounds
  // that the caller validates, which no caller did. The reason now is the legacy
  // relay rows: the reverse direction deliberately carries such values so a row
  // banned with one stays removable (see handleRelayRpc), and refusing here would
  // block exactly that. Such a value reaches only the relay rows written with it:
  // the relay matches bytes exactly and Keycast refuses anything but lowercase
  // hex, so it lifts nothing on the account a case is about. Every case is
  // stored under a lowercase pubkey (#313), so the lookup below matches exactly.
  //
  // The enforce direction does not reach this: handleRelayRpc answers those with a
  // 400 first, since a ban on a value the relay cannot match enforces on nobody.
  if (!/^[0-9a-f]{64}$/.test(pubkey)) return null;

  // A missing binding is the check not happening, so it refuses under
  // failClosed exactly as a thrown lookup does. Handling only the throw would
  // leave the PERSISTENT failure lifting holds while the transient one refused,
  // which is the wrong way round. Every deployment binds DB (wrangler prod,
  // staging and local), so this costs real traffic nothing.
  if (!env.DB) {
    if (opts.failClosed) {
      console.error('[ageReviewActiveGuard] no DB binding; refusing (fail-closed)');
      return cannotCheck();
    }
    return null;
  }

  let activeCase: AgeReviewCase | null = null;
  try {
    activeCase = await getActiveAgeReviewCase(pubkey, env);
  } catch (err) {
    if (opts.failClosed) {
      console.error('[ageReviewActiveGuard] lookup failed; refusing (fail-closed):', err);
      return cannotCheck();
    }
    console.error('[ageReviewActiveGuard] lookup failed; proceeding:', err);
  }
  if (!activeCase) return null;
  return json({
    success: false,
    error,
    code: 'age_review_active',
    caseId: activeCase.id,
    state: activeCase.state,
  }, 409, corsHeaders);
}

/**
 * GET /api/age-review/active-case?pubkey=<hex>
 *
 * Returns the active (non-terminal) age-review case for a pubkey, or null.
 * Read-only. Powers the report hand-off deep-link, the Ban warning, and the
 * relay-RPC guard-response rendering.
 */
export async function handleGetActiveAgeReviewCase(
  pubkey: string,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  // Callers send canonical lowercase hex, and cases are stored that way (#313),
  // so validate case-sensitively. Validate before the DB check so a malformed
  // pubkey is a 400, not a 500.
  if (!/^[0-9a-f]{64}$/.test(pubkey)) {
    return json({ success: false, error: 'Invalid pubkey' }, 400, corsHeaders);
  }
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);
  const row = await getActiveAgeReviewCase(pubkey, env);
  return json({ success: true, case: row }, 200, corsHeaders);
}

export async function handleUpdateAgeReviewCase(
  request: Request,
  caseId: string,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
  // The moderator the fetch handler verified from the login header, or
  // undefined. It is the Keycast audit actor on every leg below and the
  // protected-minor subject's cleared_by on a deny. It is not written to the
  // case's moderator_pubkey column, which gates Greenlight attachment and
  // voluntary-case detection.
  moderator: string | undefined,
  // Sends the person the restriction message (age-review-notice.ts). Without one, no message is
  // sent and the response reports the notice as not attempted.
  prepareRestrictionNotice?: (options?: { waitForConfirmation: boolean }) => Promise<SendRestrictionNotice>,
  prepareCaseNotice?: () => Promise<SendCaseNotice>,
  { noticeDeadline = Date.now() + 25_000, skipBanNotices = true } = {},
): Promise<Response> {
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);

  const existing = await env.DB.prepare('SELECT * FROM age_review_cases WHERE id = ?')
    .bind(caseId).first<AgeReviewCase>();
  if (!existing) return json({ success: false, error: 'Case not found' }, 404, corsHeaders);

  if (TERMINAL_STATES.includes(existing.state as AgeReviewState)) {
    return json({ success: false, error: 'Cannot modify a closed case' }, 400, corsHeaders);
  }

  const body = await request.json() as Record<string, unknown>;
  // A body moderator is never recorded or used; a differing claim is only logged.
  const claimedModerator: unknown = body.moderator_pubkey;
  noteClaimedModerator('/api/age-review/cases', claimedModerator, moderator);
  const updates: string[] = [];
  const binds: unknown[] = [];
  let responseDeadline = existing.deadline_at;

  // optimistic locking. Validate expected_version's type like every other
  // field (a bad type is a 400, not a conflict), then reject a stale client
  // write up front; the server-read CAS below is the real guard.
  const versionConflict = (currentVersion: number = existing.version) => json({
    success: false,
    error: 'Case was modified by another request',
    code: 'version_conflict',
    current_version: currentVersion,
  }, 409, corsHeaders);

  if (body.expected_version !== undefined && typeof body.expected_version !== 'number') {
    return json({ success: false, error: 'expected_version must be a number' }, 400, corsHeaders);
  }
  if (body.expected_version !== undefined && body.expected_version !== existing.version) {
    return versionConflict();
  }

  const undoAppeal = body.undo_appeal === true;
  if (undoAppeal && (!existing.appeal_deadline_at || body.expected_version === undefined
    || Object.keys(body).some(key => key !== 'undo_appeal' && key !== 'expected_version'))) {
    return json({ success: false, error: 'Undo requires the current appeal version and no other changes' }, 409, corsHeaders);
  }
  if (existing.appeal_deadline_at && body.clock_paused !== undefined) {
    return json({ success: false, error: 'The response clock is paused during an appeal' }, 409, corsHeaders);
  }
  if (undoAppeal) {
    updates.push('appeal_deadline_at = NULL', 'appeal_pause_from = NULL', 'last_alerted_at = NULL', 'alert_claimed_at = NULL');
    if (appealOwnsPause(existing)) {
      updates.push('clock_paused = 0', 'clock_paused_at = NULL', 'remaining_days_when_paused = NULL');
      if (existing.remaining_days_when_paused != null) {
        responseDeadline = new Date(Date.now() + existing.remaining_days_when_paused * 86400000).toISOString();
      }
    }
  }

  // State transition
  if (body.state && typeof body.state === 'string') {
    if (!AGE_REVIEW_STATES.includes(body.state as AgeReviewState)) {
      return json({ success: false, error: `Invalid state: ${body.state}` }, 400, corsHeaders);
    }
    const allowed = VALID_TRANSITIONS[existing.state as AgeReviewState];
    if (!allowed?.includes(body.state as AgeReviewState)) {
      return json({
        success: false,
        error: `Cannot transition from '${existing.state}' to '${body.state}'`,
      }, 400, corsHeaders);
    }
    updates.push('state = ?');
    binds.push(body.state);
    // Carry only an appeal-owned pause forward. A mismatched marker records
    // an older Worker advancing the case independently during a rollback.
    if (existing.appeal_deadline_at && !TERMINAL_STATES.includes(body.state as AgeReviewState)) {
      updates.push('appeal_pause_from = ?');
      binds.push(appealOwnsPause(existing) ? body.state : null);
    }
    updates.push("moderation_started_at = COALESCE(moderation_started_at, datetime('now'))");
    // The response clock starts when the person is asked (#215): entering a
    // restricted state from outside one gives them the full DEADLINE_DAYS from
    // now, whether the case came from a report (whose clock started when the
    // report arrived) or a voluntary application (which had none). Moving
    // between restricted states keeps the running clock, and a paused clock
    // keeps its paused remaining days.
    if (
      isAccountRestrictedAgeReviewState(body.state as AgeReviewState)
      && !isAccountRestrictedAgeReviewState(existing.state as AgeReviewState)
      && (!existing.clock_paused || appealOwnsPause(existing))
    ) {
      responseDeadline = new Date(Date.now() + DEADLINE_DAYS * 24 * 60 * 60 * 1000).toISOString();
      // An appeal received before restriction freezes the new full window.
      if (appealOwnsPause(existing)) {
        updates.push('remaining_days_when_paused = ?');
        binds.push(DEADLINE_DAYS);
      }
    }
    if (TERMINAL_STATES.includes(body.state as AgeReviewState)) {
      if (existing.appeal_deadline_at) {
        // An older tab can poll the latest version without displaying appeals.
        if (body.expected_version === undefined || body.expected_appeal_deadline_at !== existing.appeal_deadline_at) {
          return json({ success: false, error: 'Reload and review the appeal before deciding' }, 409, corsHeaders);
        }
        updates.push('appeal_deadline_at = NULL', 'appeal_pause_from = NULL');
      }
      updates.push("closed_at = COALESCE(closed_at, datetime('now'))", 'claim_link_url = NULL');
    }
  }

  // Age band change
  if (body.suspected_age_band && typeof body.suspected_age_band === 'string') {
    if (!AGE_BANDS.includes(body.suspected_age_band as AgeBand)) {
      return json({ success: false, error: `Invalid age band: ${body.suspected_age_band}` }, 400, corsHeaders);
    }
    updates.push('suspected_age_band = ?');
    binds.push(body.suspected_age_band);
    updates.push('allowed_resolution = ?');
    binds.push(defaultResolutionForBand(body.suspected_age_band as AgeBand));
  }

  // Clear resolution (#192). The moderator states which kind of Clear this is,
  // because only an explicit 13-15 approval may confer durable protected-minor
  // status; dismissing a report on a default-band case must not.
  if (body.resolution !== undefined || body.state === 'cleared') {
    if (body.state !== 'cleared') {
      return json({ success: false, error: "resolution is only valid with state 'cleared'" }, 400, corsHeaders);
    }
    if (!isClearResolution(body.resolution)) {
      return json({
        success: false,
        error: `resolution must be one of: ${CLEAR_RESOLUTIONS.join(', ')}`,
      }, 400, corsHeaders);
    }
    // Band validity was checked above, so the post-update band is one of AGE_BANDS.
    const effectiveBand = typeof body.suspected_age_band === 'string'
      ? body.suspected_age_band
      : existing.suspected_age_band;
    if (body.resolution === 'approved_minor' && effectiveBand !== 'age_13_15') {
      return json({ success: false, error: 'approved_minor requires the 13-15 age band' }, 400, corsHeaders);
    }
    // The protected-minor binding CHECKs a 64-char lowercase hex pubkey; a case
    // that fails it would roll the approval batch back on every retry.
    if (body.resolution === 'approved_minor' && !HEX_64.test(existing.pubkey)) {
      return json({ success: false, error: 'approved_minor requires a case with a valid 64-char hex pubkey' }, 400, corsHeaders);
    }
    updates.push('clear_resolution = ?');
    binds.push(body.resolution);
  }
  const approvingMinor = body.state === 'cleared' && body.resolution === 'approved_minor';

  // Clock pause/resume
  if (body.clock_paused === true && !existing.clock_paused) {
    const now = new Date();
    const deadline = responseDeadline ? new Date(responseDeadline) : null;
    const remainingDays = deadline
      ? Math.max(0, (deadline.getTime() - now.getTime()) / (24 * 60 * 60 * 1000))
      : null;
    updates.push('clock_paused = 1', 'clock_paused_at = ?', 'remaining_days_when_paused = ?');
    binds.push(now.toISOString(), remainingDays);
  } else if (body.clock_paused === false && existing.clock_paused) {
    const remaining = existing.remaining_days_when_paused ?? DEADLINE_DAYS;
    const newDeadline = new Date(Date.now() + remaining * 24 * 60 * 60 * 1000).toISOString();
    updates.push('clock_paused = 0', 'clock_paused_at = NULL', 'remaining_days_when_paused = NULL');
    responseDeadline = newDeadline;
  }

  // Keep the moderator follow-up visible even if the request stops between
  // committing undo and sending its corrected notice.
  if (undoAppeal && undoRestartsResponse(existing)) {
    updates.push('pending_notice_deadline = ?');
    binds.push(responseDeadline);
  }
  if (responseDeadline !== existing.deadline_at) {
    updates.push('deadline_at = ?');
    binds.push(responseDeadline);
  }

  // Resolution note
  if (body.resolution_note !== undefined) {
    if (body.resolution_note !== null && typeof body.resolution_note !== 'string') {
      return json({ success: false, error: 'resolution_note must be a string or null' }, 400, corsHeaders);
    }
    updates.push('resolution_note = ?');
    binds.push(body.resolution_note as string | null);
  }

  // Parent contact email
  if (body.parent_contact_email !== undefined) {
    const email = body.parent_contact_email as string | null;
    if (email !== null && (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254)) {
      return json({ success: false, error: 'Invalid email format' }, 400, corsHeaders);
    }
    updates.push('parent_contact_email = ?');
    binds.push(email);
  }

  if (updates.length === 0) {
    return json({ success: false, error: 'No valid fields to update' }, 400, corsHeaders);
  }

  updates.push("updated_at = datetime('now')");
  updates.push('version = version + 1');

  // ... and compare-and-swap on the version we read. If a concurrent
  // writer (another moderator, or the deadline cron) committed between our
  // read and this write, changes === 0 and we abort BEFORE running any
  // enforcement -- the loser must not apply side effects for a state it no
  // longer owns.
  const casStatement = env.DB.prepare(
    `UPDATE age_review_cases SET ${updates.join(', ')} WHERE id = ? AND version = ?`
  ).bind(...binds, caseId, existing.version);

  // An approval records the protected-minor subject in the same transaction as the
  // CAS, so a case is never approved without its durable record (#192).
  let updateResult: D1Result;
  // Observed, not assumed: the approval's last registry statement arms the
  // projection job, and only an armed job means D1 holds an active subject.
  let approvalJobArmed = false;
  if (approvingMinor) {
    try {
      const results = await env.DB.batch([
        casStatement,
        ...approvalRegistryStatements(env.DB, {
          caseId,
          pubkey: existing.pubkey,
          landedVersion: existing.version + 1,
          now: new Date().toISOString(),
        }),
      ]);
      updateResult = results[0];
      approvalJobArmed = results[results.length - 1].meta?.changes === 1;
    } catch (error) {
      console.error('[age-review] Approval batch failed; nothing was written:', error);
      return json({ success: false, error: 'Approval may not have been recorded. Reload the case before retrying.' }, 500, corsHeaders);
    }
  } else if (undoAppeal) {
    const results = await env.DB.batch([
      env.DB.prepare(`INSERT INTO age_review_activity (case_id, kind, actor, created_at, undo_version)
        SELECT id, 'undo', ?, ?, version + 1 FROM age_review_cases WHERE id = ? AND version = ?`)
        .bind(moderator ?? 'moderator', new Date().toISOString(), caseId, existing.version),
      casStatement,
    ]);
    updateResult = results[1];
  } else {
    updateResult = await casStatement.run();
  }

  // The primary key limits this write to one case. D1 also counts any
  // queue trigger writes, so ending an appeal can report multiple changes.
  if (!updateResult.meta?.changes) {
    // A concurrent writer bumped the version between our read and this write, so
    // existing.version is now stale. Re-read the row to report the TRUE current
    // version. (The up-front check above can safely return existing.version
    // because no write has happened yet; on a CAS miss one has.)
    const fresh = await env.DB.prepare('SELECT version FROM age_review_cases WHERE id = ?')
      .bind(caseId).first<{ version: number }>();
    return versionConflict(fresh?.version ?? existing.version);
  }

  let updated = await env.DB.prepare('SELECT * FROM age_review_cases WHERE id = ?')
    .bind(caseId).first<AgeReviewCase>();

  const requestedState = typeof body.state === 'string'
    ? body.state as AgeReviewState
    : undefined;
  const enteredRestrictedState = requestedState !== undefined
    && isAccountRestrictedAgeReviewState(requestedState)
    && !isAccountRestrictedAgeReviewState(existing.state);
  const clearedCase = requestedState === 'cleared';
  const deniedCase = requestedState === 'denied_closed';

  // Non-critical: sync Zendesk ticket when case reaches terminal state
  const newState = requestedState ?? existing.state;
  if (TERMINAL_STATES.includes(newState)) {
    try {
      const note = (body.resolution_note as string | undefined) ?? existing.resolution_note;
      await syncAgeReviewTicketResolution(caseId, newState, note ?? null, env,
        clearedCase && isClearResolution(body.resolution) ? body.resolution : undefined);
    } catch (error) {
      console.error('[age-review] Failed to sync Zendesk ticket resolution:', error);
    }
  }

  // Non-critical: create internal Zendesk ticket when moderator restricts an account
  // (parent-contact flow creates its own ticket with requester email; this covers
  // moderator-initiated restriction where no parent email exists yet)
  if (
    enteredRestrictedState &&
    !existing.zendesk_ticket_id &&
    !updated?.zendesk_ticket_id
  ) {
    try {
      const zendeskTicketId = await createAgeReviewInternalTicket(caseId, env);
      if (updated && zendeskTicketId) {
        updated = { ...updated, zendesk_ticket_id: zendeskTicketId };
      }
    } catch (error) {
      console.error('[age-review] Failed to create internal Zendesk ticket:', error);
    }
  }

  // Enforcement legs are safety-critical: track each leg's real outcome and
  // surface failure -- the API must not report success when a minor's content
  // was not actually restricted or their account not suspended. (Zendesk above
  // stays non-critical and swallowed.)
  let bulk: EnforcementLegStatus = 'not_attempted';
  let bulkError: string | undefined;
  let bulkNotes: BulkNote[] = [];
  let bulkFailures: string[] = [];
  let bulkActionTriggered: string | undefined;
  let relay: EnforcementLegStatus = 'not_attempted';
  let relayError: string | undefined;
  let priorSuspension: SuspensionEntry | 'unknown' | null = null;
  let priorBan: boolean | 'unknown' | null = null;
  let keycast: EnforcementLegStatus = 'not_attempted';
  let keycastError: string | undefined;
  let keycastMinorClear: EnforcementLegStatus = 'not_attempted';
  let keycastMinorClearError: string | undefined;
  let subjectClear: EnforcementLegStatus = 'not_attempted';
  let subjectClearError: string | undefined;
  let subjectActivate: EnforcementLegStatus = 'not_attempted';
  let subjectActivateError: string | undefined;
  let keycastMinorSet: EnforcementLegStatus = 'not_attempted';
  let keycastMinorSetError: string | undefined;
  let keycastMinorSetUnclaimed = false;
  let minorProjectionPubkey = existing.pubkey;

  // Shared wrapper for the relay and Keycast legs (both resolve to
  // { success, error }). Returns not_attempted when no call applies.
  const runStatusLeg = async (
    label: string,
    call: () => Promise<{ success: boolean; error?: string; notFound?: boolean }> | undefined,
  ): Promise<{ status: EnforcementLegStatus; error?: string }> => {
    try {
      const result = await call();
      if (!result) return { status: 'not_attempted' };
      if (result.success) return { status: 'ok' };
      // Keycast has no record of the subject: a self-custody account with no
      // Divine login. Nothing was left unenforced -- the relay leg is what
      // restricts these accounts, and it runs regardless of key custody -- so
      // reporting this as a failure sent moderators to escalate a non-problem
      // (issue #191). The relay legs never set notFound.
      if (result.notFound) {
        console.log(`[age-review] ${label} ${requestedState} not applicable: subject has no keycast account`);
        return { status: 'not_applicable' };
      }
      console.error(`[age-review] ${label} ${requestedState} failed: ${result.error}`);
      return { status: 'failed', error: result.error };
    } catch (error) {
      console.error(`[age-review] ${label} action failed:`, error);
      return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  };

  if (requestedState !== undefined) {
    // Plain unsuspendpubkey is an unconditional delete that answers ok whether
    // or not the pubkey was suspended. Read the suspended list before lifting
    // so a clear only sends ACCOUNT_RESTORED when a suspension was actually in
    // place.
    if (clearedCase && prepareCaseNotice) {
      priorSuspension = await noticeRead('Suspended-list read', () => readSuspensionEntry(existing.pubkey, env), noticeDeadline);
    }
    // banpubkey answers ok for an account already on the ban list, such as one
    // Reports banned (which sends its own ACCOUNT_BANNED) while this case was
    // open. Read the ban list before banning so a deny only sends ACCOUNT_BANNED
    // for a ban it made.
    if (deniedCase && prepareCaseNotice && !skipBanNotices) {
      priorBan = await noticeRead('Ban-list read', () => readPubkeyBan(existing.pubkey, env), noticeDeadline);
    }

    // Relay-level pubkey enforcement: suspendpubkey (reversible) hides the user's
    // existing events AND blocks new writes regardless of key custody (Keycast
    // suspend does not stop a self-custody / local-key signer); unsuspendpubkey
    // reverses it on clear (existing content reappears on the ~5-min MV refresh);
    // banpubkey purges (one-way) on deny/expiry.
    const relayLeg = await runStatusLeg('Relay', () =>
      enteredRestrictedState ? suspendPubkey(existing.pubkey, 'age_review', env)
      : clearedCase ? unsuspendPubkey(existing.pubkey, env)
      : deniedCase ? banPubkey(existing.pubkey, 'age_review_denied', env).then(failUnlessPurgeConfirmed)
      : undefined);
    relay = relayLeg.status;
    relayError = relayLeg.error;

    // Relay/media bulk content action (own shape: throws on failure, and deny
    // only deletes when auto_delete_on_deny is set).
    try {
      if (enteredRestrictedState) {
        ({ notes: bulkNotes } = await triggerBulkModerate(existing.pubkey, 'age-restrict-all', 'Age review restriction', env));
        bulk = 'ok';
        bulkActionTriggered = 'age-restrict-all';
      } else if (clearedCase) {
        ({ notes: bulkNotes } = await triggerBulkModerate(existing.pubkey, 'un-age-restrict-all', 'Age review cleared', env));
        bulk = 'ok';
        bulkActionTriggered = 'un-age-restrict-all';
      } else if (deniedCase) {
        const config = await getAgeReviewConfig(env.DB!);
        if (config.auto_delete_on_deny) {
          ({ notes: bulkNotes } = await triggerBulkModerate(existing.pubkey, 'delete-all', 'Age review denied', env));
          bulk = 'ok';
          bulkActionTriggered = 'delete-all';
        }
      }
    } catch (error) {
      bulk = 'failed';
      bulkError = error instanceof Error ? error.message : String(error);
      if (error instanceof BulkLegError) ({ notes: bulkNotes, failures: bulkFailures } = error);
      console.error('[age-review] Bulk action failed:', error);
    }
    // existing.version + 1: the version this transition's compare-and-swap wrote.
    await keepBulkNotes(env, caseId, existing.pubkey, existing.version + 1, requestedState, bulkNotes, bulkFailures);

    // Keycast account status.
    const keycastLeg = await runStatusLeg('Keycast', () =>
      enteredRestrictedState ? suspendUser(existing.pubkey, 'age_review', env, moderator)
      : clearedCase ? unsuspendUser(existing.pubkey, env, moderator)
      : deniedCase ? banUser(existing.pubkey, 'age_review_denied', env, moderator)
      : undefined);
    keycast = keycastLeg.status;
    keycastError = keycastLeg.error;

    // Clear verified_minor on the DENY/revoke transition ONLY (issue #147:
    // "Revoking an approved minor... clears verified_minor"). Compose, don't
    // couple: the status outcome above stays this side's decision; this leg
    // only lifts the protected-minor flag so protections release across
    // clients (#174).
    //
    // Deliberately NOT on `cleared`: `cleared` is the favorable outcome and is
    // overloaded. For an approved 13-15 minor it keeps the account open, and that
    // confirmed protected minor must KEEP verified_minor; clearing there would
    // strip protection from a minor, the worst failure direction on this path.
    // The flag is therefore cleared only on deny/revoke, and SET only on an
    // explicit `approved_minor` Clear (the set leg below, #192). A `not_minor`
    // Clear touches neither: an over-protected mistaken adult is the safe side.
    // keycast's clear is an idempotent no-op for never-minor accounts, so no
    // pre-read is needed.
    //
    // actor (clear and set alike) = the moderator verified from the login token
    // (#178). There is no fallback to the case's moderator_pubkey column: only a
    // request body ever wrote it, so it names nobody the worker verified. Without
    // a verified login the actor is undefined and keycast keeps a log-only audit.
    const minorFlagActor = moderator;
    // A newer approval of this account landed while this denial ran its other
    // legs: latest decision wins, so its protections, keycast flag included, stay.
    // The denial's relay ban, purge and keycast ban above have already run and
    // stand; they are deliberately not reported or undone. Only an approval
    // through another case for the same protected minor, landing while this
    // handler runs, can get here.
    let subjectKeptActive = false;
    if (deniedCase && env.DB) {
      try {
        const result = await clearSubject(env.DB, existing.pubkey, minorFlagActor, 'age_review_denied', undefined, caseId);
        subjectClear = result.success ? 'ok' : 'failed';
        subjectClearError = result.error;
        minorProjectionPubkey = result.projectionPubkey ?? existing.pubkey;
        subjectKeptActive = result.keptActive === true;
        if (!result.success) {
          console.error(`[age-review] Protected subject clear ${requestedState} failed: ${result.error}`);
        }
      } catch (error) {
        subjectClear = 'failed';
        subjectClearError = error instanceof Error ? error.message : String(error);
        console.error('[age-review] Protected subject clear action failed:', error);
      }
    }
    const minorClearLeg = await runStatusLeg('Keycast verified_minor clear', () =>
      deniedCase && subjectClear !== 'failed' && !subjectKeptActive
        ? clearVerifiedMinor(minorProjectionPubkey, minorFlagActor, 'age_review_denied', env)
        : undefined);
    keycastMinorClear = minorClearLeg.status;
    keycastMinorClearError = minorClearLeg.error;
    // `not_applicable` settles the job for the same reason `ok` does: there is no
    // keycast account to project onto, so leaving the job pending only defers the
    // identical answer to a cron tick.
    if (deniedCase && (keycastMinorClear === 'ok' || keycastMinorClear === 'not_applicable') && env.DB) {
      try {
        await markProjectionComplete(env.DB, minorProjectionPubkey, 'cleared');
      } catch (error) {
        // The pending job remains a safe retry boundary after the projection
        // itself succeeded, so do not turn an applied denial into a 500.
        console.error('[age-review] Failed to mark protected-minor projection complete:', error);
      }
    }
    // A failed call is in doubt: it may have landed (a timeout), and a racing
    // caller may already have completed this subject's job, so nothing would
    // retry. Converge after every attempt, not only after a success.
    if (deniedCase && keycastMinorClear !== 'not_attempted' && env.DB) {
      await convergeAfterProjection(env.DB, minorProjectionPubkey, 'cleared');
    }

    // Approval (#192): the subject committed with the CAS above, and its armed job
    // proves it. Project it onto keycast now; anything a retry could still fix
    // stays pending for the cron.
    if (approvingMinor && approvalJobArmed) {
      subjectActivate = 'ok';
    } else if (approvingMinor) {
      // The case is approved but D1 holds no active subject for this pubkey (a
      // registry invariant break, such as a live binding to a cleared subject).
      // Setting keycast would project a classification D1 does not hold, and
      // convergence would then undo it; a human has to look.
      subjectActivate = 'failed';
      subjectActivateError = 'Approval recorded, but no protected-minor projection was armed: '
        + 'the account has no active protected subject. Check the registry.';
      console.error(`[age-review] Protected subject activation failed: ${subjectActivateError}`);
    }
    let minorSetResult: KeycastResult | undefined;
    const minorSetLeg = await runStatusLeg('Keycast verified_minor set', () =>
      subjectActivate === 'ok'
        ? setVerifiedMinor(existing.pubkey, minorFlagActor, 'age_review_approved', env)
          .then((result) => { minorSetResult = result; return result; })
        : undefined);
    keycastMinorSet = minorSetLeg.status;
    keycastMinorSetError = minorSetLeg.error;
    keycastMinorSetUnclaimed = minorSetResult?.unclaimed === true;
    // `unclaimed` is reported as failed (the flag is not applied) but settled:
    // keycast refuses that row until the account is claimed, so a retry every
    // tick would only re-fail. The cron tries it again on a slower schedule (#304).
    if (approvingMinor && env.DB
      && (keycastMinorSet === 'ok' || keycastMinorSet === 'not_applicable' || minorSetResult?.unclaimed)) {
      try {
        if (minorSetResult?.unclaimed) {
          await markProjectionUnclaimed(env.DB, existing.pubkey);
        } else {
          await markProjectionComplete(env.DB, existing.pubkey, 'active');
        }
      } catch (error) {
        console.error('[age-review] Failed to mark approval projection complete:', error);
      }
    }
    // Converge after every attempted set, including an in-doubt failure. A refused
    // (unclaimed) set changed nothing in keycast, so it cannot have overwritten a
    // racing clear.
    if (approvingMinor && env.DB && keycastMinorSet !== 'not_attempted' && !minorSetResult?.unclaimed) {
      await convergeAfterProjection(env.DB, existing.pubkey, 'active');
    }
  }

  // A person's decision on the account: restrict, clear and deny each record one,
  // so the Reports queue counts it for the account's under-16 reports, which
  // usually name a post rather than the account. Non-critical, like the
  // message below: the case and its enforcement stand whatever becomes of it.
  let decision: EnforcementLegStatus = 'not_attempted';
  const decisionAction = enteredRestrictedState ? AGE_REVIEW_DECISION_ACTION.restricted
    : clearedCase ? AGE_REVIEW_DECISION_ACTION.cleared
    : deniedCase ? AGE_REVIEW_DECISION_ACTION.denied
    : null;
  if (decisionAction && env.DB) {
    try {
      await env.DB.prepare(`
        INSERT INTO moderation_decisions (target_type, target_id, action, reason, moderator_pubkey, report_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind('pubkey', existing.pubkey, decisionAction, `Age review case ${caseId}: ${existing.state} to ${requestedState}`,
        moderator ?? null, existing.report_id ?? null).run();
      decision = 'ok';
      // As /api/decisions does for an account: a person's decision keeps auto-hide off it.
      await markHumanReviewed(env.DB, 'pubkey', existing.pubkey);
    } catch (error) {
      decision = 'failed';
      console.error('[age-review] Failed to record the moderator decision:', error);
    }
  }

  // Tell the person when first restricted or when a moderator undo restores
  // a response deadline. Non-critical: the account is restricted whatever
  // becomes of the message, so the outcome is reported (notice) but never fails
  // the transition or counts towards enforcementComplete. Awaited, not
  // fire-and-forget, so the response says whether it was sent.
  let notice: EnforcementLegStatus = 'not_attempted';
  let noticeOutcome: CaseNoticeOutcome | undefined;
  const restarted = undoAppeal && undoRestartsResponse(existing)
    && updated?.state === existing.state && updated.deadline_at === responseDeadline && !updated.clock_paused;
  if ((enteredRestrictedState || restarted) && prepareRestrictionNotice) {
    try {
      // Give the restriction message's credential lookup its own fixed bound rather
      // than shrinking it against noticeDeadline: slow bulk media work can pass
      // the 25s response budget, and this message is the person's only deadline
      // and instructions. Once prepared, caseNoticeSender answers 'pending' when
      // the response budget is spent and finishes the send under waitUntil.
      const sendRestrictionNotice = await withTimeLimit('Prepare restriction notice',
        NOTICE_READ_TIMEOUT_MS, () => prepareRestrictionNotice({ waitForConfirmation: restarted }));
      // Enforcement can outlast an appeal or undo. An undo restoring the
      // deadline sends its own notice. Never follow it with the older one.
      const latest = await env.DB.prepare(`SELECT *, EXISTS (
        SELECT 1 FROM age_review_activity WHERE case_id = age_review_cases.id AND undo_version > ?
      ) AS later_undo FROM age_review_cases WHERE id = ?`)
        .bind(existing.version + 1, caseId).first<AgeReviewCase & { later_undo: number }>();
      if (latest) {
        const { later_undo, ...subject } = latest;
        updated = subject;
        if (isAccountRestrictedAgeReviewState(subject.state) && (!later_undo || subject.clock_paused)
          && (!restarted || (!subject.clock_paused && subject.deadline_at === responseDeadline))) {
          const deadline = subject.clock_paused ? null : subject.deadline_at;
          const sent = await sendRestrictionNotice(existing.pubkey,
            ageReviewRestrictionNotice(subject.suspected_age_band as AgeBand, deadline, !!subject.appeal_deadline_at));
          noticeOutcome = sent === 'pending' ? 'pending' : sent ? 'sent' : 'unconfirmed';
          notice = sent === true ? 'ok' : 'failed';
          if (sent === true && restarted) {
            await env.DB.prepare(`UPDATE age_review_cases SET pending_notice_deadline = NULL
              WHERE id = ? AND pending_notice_deadline = ? AND deadline_at = ? AND clock_paused = 0`)
              .bind(caseId, deadline, deadline).run();
            updated.pending_notice_deadline = null;
          }
          if (!sent) console.error('[age-review] Restriction message was not confirmed as sent');
        }
      }
    } catch (error) {
      notice = 'failed';
      noticeOutcome = 'unconfirmed';
      console.error('[age-review] Restriction message failed:', error);
    }
  }
  if (prepareCaseNotice && (clearedCase || deniedCase)) {
    let sendCaseNotice: SendCaseNotice | 'unknown' = 'unknown';
    let caseNotice: CaseNotice | null = null;
    if (clearedCase) {
      if (relay !== 'ok' || (keycast !== 'ok' && keycast !== 'not_applicable')) {
        // Keycast too: an account whose Divine login stays suspended is not
        // restored. not_applicable is a self-custody account, which has no
        // Keycast login, so the relay lift is its whole restore.
        noticeOutcome = 'skipped';
      } else if (priorSuspension === 'unknown') {
        noticeOutcome = 'unchecked';
        console.error('[age-review] Suspension list unreadable before a clear: no restored message sent');
      } else if (!priorSuspension?.suspended) {
        noticeOutcome = 'skipped';
      } else {
        // Resolve credentials before the final reads. A moderator may have
        // suspended or banned this account again while the binding loaded.
        sendCaseNotice = await noticeRead('Prepare restoration notice', prepareCaseNotice, noticeDeadline);
        // A banned account can still be on the suspended list, so a lifted
        // suspension does not make it restored: as a manual Unsuspend does
        // (restoreAfterManualUnsuspend), send it only on a confirmed "not banned".
        // And only while it is still unsuspended: another moderator can suspend
        // it again while the legs above run, and the relay's unsuspend deletes
        // synchronously, so a fresh read answers for now. A banned or
        // re-suspended account gets nothing; an unreadable list sends nothing
        // and reports the message not sent.
        const [ban, current] = await Promise.all([
          noticeRead('Ban-list read', () => readPubkeyBan(existing.pubkey, env), noticeDeadline),
          noticeRead('Suspended-list read', () => readSuspensionEntry(existing.pubkey, env), noticeDeadline),
        ]);
        if (ban === true || (current !== 'unknown' && current.suspended)) {
          noticeOutcome = 'skipped';
        } else if (ban === 'unknown' || current === 'unknown') {
          noticeOutcome = 'unchecked';
          console.error('[age-review] Ban or suspension list unreadable after a clear: no restored message sent');
        } else {
          caseNotice = { action: 'ACCOUNT_RESTORED' };
        }
      }
    } else if (deniedCase) {
      if (skipBanNotices || !banApplied(relay === 'ok', relayError) || priorBan === true) {
        noticeOutcome = 'skipped';
      } else if (priorBan === 'unknown') {
        noticeOutcome = 'unchecked';
        console.error('[age-review] Ban list unreadable before a denial: no banned message sent');
      } else {
        sendCaseNotice = await noticeRead('Prepare ban notice', prepareCaseNotice, noticeDeadline);
        const current = await noticeRead('Ban-list read', () => readPubkeyBan(existing.pubkey, env), noticeDeadline);
        if (current === 'unknown') {
          noticeOutcome = 'unchecked';
          console.error('[age-review] Ban list unreadable after a denial: no banned message sent');
        } else if (current) {
          caseNotice = { action: 'ACCOUNT_BANNED' };
        } else {
          noticeOutcome = 'skipped';
        }
      }
    }
    if (caseNotice && sendCaseNotice === 'unknown') {
      noticeOutcome = 'unconfirmed';
    } else if (caseNotice && sendCaseNotice !== 'unknown') {
      try {
        const sent = await sendCaseNotice(existing.pubkey, caseNotice);
        noticeOutcome = sent === 'pending' ? 'pending' : sent ? 'sent' : 'unconfirmed';
        if (sent === 'pending') console.log(`[age-review] ${caseNotice.action} message still sending; answered without it`);
        else if (!sent) console.error(`[age-review] ${caseNotice.action} message was not confirmed as sent`);
      } catch (error) {
        noticeOutcome = 'unconfirmed';
        console.error(`[age-review] ${caseNotice.action} message failed:`, error);
      }
    }
    // `notice` as an older client reads it: 'failed' tells the moderator the
    // person may not know, which holds for every outcome but sent and skipped.
    if (noticeOutcome !== undefined) {
      notice = noticeOutcome === 'sent' ? 'ok' : noticeOutcome === 'skipped' ? 'not_attempted' : 'failed';
    }
  }

  // A failed critical leg is reported (success:false, HTTP 207) so the
  // moderator/UI sees enforcement is incomplete. The DB state change persists;
  // remediation must re-run the failed downstream enforcement outside this
  // state-transition handler.
  // `updated` is the row re-read after the CAS succeeded, so it must exist;
  // guard for the type system and surface the impossible case rather than
  // emitting case:null.
  if (!updated) {
    return json({ success: false, error: 'Case not found after update' }, 500, corsHeaders);
  }
  const enforcement: AgeReviewEnforcement = {
    relay, relayError, bulk, bulkError, keycast, keycastError, notice, decision,
    ...(noticeOutcome ? { noticeOutcome } : {}),
    keycastMinorClear, keycastMinorClearError, subjectClear, subjectClearError,
    subjectActivate, subjectActivateError, keycastMinorSet, keycastMinorSetError,
    ...(keycastMinorSetUnclaimed ? { keycastMinorSetUnclaimed: true } : {}),
    // Kept under the case by keepBulkNotes too; the response lets the case
    // screen show them at once.
    ...(bulkNotes.length > 0 ? { bulkNotes } : {}),
    // Every failure line, for the case screen's panel (bulkError carries three).
    ...(bulkFailures.length > 0 ? { bulkFailures } : {}),
  };
  const enforcementComplete = relay !== 'failed' && bulk !== 'failed' && keycast !== 'failed'
    && keycastMinorClear !== 'failed' && subjectClear !== 'failed'
    && subjectActivate !== 'failed' && keycastMinorSet !== 'failed';
  const response: AgeReviewCaseResponse = {
    success: enforcementComplete,
    case: updated,
    bulkActionTriggered,
    keycastUpdated: keycast === 'ok',
    enforcementComplete,
    enforcement,
  };
  return json(response, enforcementComplete ? 200 : 207, corsHeaders);
}

// ---------------------------------------------------------------------------
// Minor onboarding (behind admin auth)
// ---------------------------------------------------------------------------

/**
 * A protected subject's source case and how that case was opened. Both can be
 * null: the schema does not require a source case, and the case row can be
 * gone (hence the LEFT JOIN).
 */
async function findSubjectSourceCase(db: D1Database, subjectId: string): Promise<{
  source_case_id: string | null; created_via: string | null; zendesk_ticket_id: number | null; redacted_at: string | null;
} | null> {
  return db.prepare(`SELECT s.source_case_id, c.created_via, c.zendesk_ticket_id, c.redacted_at
    FROM protected_minor_subjects s LEFT JOIN age_review_cases c ON c.id = s.source_case_id
    WHERE s.subject_id = ?`).bind(subjectId)
    .first<{ source_case_id: string | null; created_via: string | null; zendesk_ticket_id: number | null; redacted_at: string | null }>();
}

const USERNAME_BELONGS_TO_EXISTING_ACCOUNT = 'username_belongs_to_existing_account';
const ACCOUNT_SETUP_UNFINISHED = 'account_setup_unfinished';
const ACCOUNT_SETUP_UNFINISHED_MESSAGE = "Account setup didn't finish. No link issued. Ask engineering to complete it.";

function usernameTakenMessage(ticketId: number | null): string {
  const ticket = ticketId !== null ? ` (from ticket #${ticketId})` : '';
  return `Username already taken by an unclaimed account${ticket}. No link was issued. If this request is for the same child, ask engineering for a new link. Otherwise, choose a different username.`;
}

/**
 * The ticket of the case this dialog opened for a protected account, so a
 * refusal can point support at it. Only a minor-onboarding case that
 * retention has not redacted: a report case's ticket is the reporter's, not
 * the family's. Never the pubkey or case
 * id. Best effort: a failed lookup only drops the ticket from the message.
 */
async function findOnboardingTicket(db: D1Database, pubkey: string | undefined): Promise<number | null> {
  if (!pubkey || !isLowerHex64(pubkey)) return null;
  try {
    const bound = await resolveByPubkey(db, pubkey);
    if (!bound) return null;
    const source = await findSubjectSourceCase(db, bound.subjectRef);
    // A redacted case keeps no detail to read back.
    return source?.created_via === 'minor_onboarding' && source.redacted_at === null
      ? source.zendesk_ticket_id ?? null : null;
  } catch (err) {
    console.error('[age-review] Could not look up the existing account\'s ticket for a refusal', err);
    return null;
  }
}

/**
 * The refusal an operation closed as 'failed' stands for. The close stores
 * the existing account a new operation collided with in result_pubkey, and
 * nothing for setup that never finished. PR #430.
 */
async function closedOperationRefusal(
  db: D1Database, resultPubkey: string | null, provisioningOperationId: string, corsHeaders: Record<string, string>,
): Promise<Response> {
  return resultPubkey
    ? json({ success: false, code: USERNAME_BELONGS_TO_EXISTING_ACCOUNT,
      error: usernameTakenMessage(await findOnboardingTicket(db, resultPubkey)),
      provisioning_operation_id: provisioningOperationId }, 409, corsHeaders)
    : json({ success: false, code: ACCOUNT_SETUP_UNFINISHED, error: ACCOUNT_SETUP_UNFINISHED_MESSAGE,
      provisioning_operation_id: provisioningOperationId }, 409, corsHeaders);
}

export async function handleCreateMinorAccount(
  request: Request,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);

  let body: { username?: string; display_name?: string; zendesk_ticket_id?: number; provisioning_operation_id?: string };
  try {
    body = await request.json();
  } catch {
    return json({ success: false, error: 'Invalid JSON body' }, 400, corsHeaders);
  }

  const username = body.username?.trim().toLowerCase();
  if (!username) {
    return json({ success: false, error: 'username is required' }, 400, corsHeaders);
  }
  // Matches divine-mobile's DivineUsernamePolicy (3-63 chars, [a-z0-9-], no leading/trailing hyphens)
  if (username.length < 3 || username.length > 63 || !/^[a-z0-9-]+$/.test(username) || username.startsWith('-') || username.endsWith('-')) {
    return json({ success: false, error: 'username must be 3-63 characters, lowercase alphanumeric or hyphens, cannot start or end with a hyphen' }, 400, corsHeaders);
  }

  if (body.display_name !== undefined && typeof body.display_name !== 'string') {
    return json({ success: false, error: 'display_name must be a string' }, 400, corsHeaders);
  }
  const displayName = body.display_name?.trim() || undefined;
  const provisioningOperationId = body.provisioning_operation_id ?? crypto.randomUUID();
  if (!UUID_RE.test(provisioningOperationId)) {
    return json({ success: false, error: 'provisioning_operation_id must be a lowercase UUID' }, 400, corsHeaders);
  }

  if (body.zendesk_ticket_id !== undefined && body.zendesk_ticket_id !== null) {
    if (typeof body.zendesk_ticket_id !== 'number' || !Number.isInteger(body.zendesk_ticket_id) || body.zendesk_ticket_id <= 0) {
      return json({ success: false, error: 'zendesk_ticket_id must be a positive integer' }, 400, corsHeaders);
    }
  }

  const requestFingerprint = await fingerprintProvisioningRequest({
    kind: 'onboarding', username, displayName, zendeskTicketId: body.zendesk_ticket_id,
  });
  const compacted = await findProvisioningTombstone(env.DB, provisioningOperationId);
  if (compacted) {
    const key = await resolveTombstoneKey(env.PROTECTED_MINOR_TOMBSTONE_KEY, compacted.key_id);
    if (!key || compacted.kind !== 'onboarding') {
      return json({ success: false, code: 'provisioning_operation_conflict', error: 'Provisioning operation conflicts with its original request' }, 409, corsHeaders);
    }
    const digest = await digestProvisioningFingerprint(key, requestFingerprint);
    if (digest !== compacted.request_digest) {
      return json({ success: false, code: 'provisioning_operation_conflict', error: 'Provisioning operation conflicts with its original request' }, 409, corsHeaders);
    }
    return json({ success: false, code: 'provisioning_operation_compacted', replayed: true,
      error: 'The original provisioning result has completed its detailed retention period.' }, 410, corsHeaders);
  }
  let existingOperation = await env.DB.prepare(`SELECT kind, request_fingerprint, state, subject_id, result_pubkey
    FROM protected_minor_provisioning_operations WHERE provisioning_operation_id = ?`).bind(provisioningOperationId)
    .first<{ kind: string; request_fingerprint: string; state: string; subject_id: string | null; result_pubkey: string | null }>();
  if (existingOperation && (existingOperation.kind !== 'onboarding' || existingOperation.request_fingerprint !== requestFingerprint)) {
    return json({ success: false, code: 'provisioning_operation_conflict', error: 'Provisioning operation conflicts with its original request' }, 409, corsHeaders);
  }
  // PR #430. An operation closed by the refusal below stays refused, with the
  // same answer it got then. Keycast is not asked again: it would answer this
  // operation id with the existing account's link. The closed row says which
  // refusal it was: result_pubkey holds the existing account a new operation
  // collided with, and is NULL for setup that never finished.
  if (existingOperation?.state === 'failed') {
    return closedOperationRefusal(env.DB, existingOperation.result_pubkey, provisioningOperationId, corsHeaders);
  }
  if (!existingOperation) {
    const now = new Date().toISOString();
    try {
      await env.DB.prepare(`INSERT INTO protected_minor_provisioning_operations
        (provisioning_operation_id, subject_id, kind, request_fingerprint, state, created_at, updated_at)
        VALUES (?, NULL, 'onboarding', ?, 'pending', ?, ?)`)
        .bind(provisioningOperationId, requestFingerprint, now, now).run();
    } catch {
      return json({ success: false, error: 'Could not persist provisioning operation; no account was created.' }, 500, corsHeaders);
    }
  }

  const result = await createMinorAccount(username, displayName, env, provisioningOperationId);
  // PR #430. Keycast keys an existing account on the username alone, so a new
  // operation naming a username that already belongs to any unclaimed minor
  // gets that account's live claim link back: possibly another family's
  // child. Only this dialog's own operation may receive an existing account,
  // and Relay Manager knows an operation is its own only once it has recorded
  // Keycast's answer for it (result_pubkey, set right after a fresh create).
  // Without that record (a new operation, or an earlier attempt that never
  // got or kept an answer) "already existed" cannot be told apart from a
  // collision, so it is refused: no link, no pubkey, nothing written except
  // closing the operation so its retries are refused too.
  //
  // Two refusals, because support acts on them differently. A new operation
  // collided with an account that already holds the username: pick another
  // username, or ask engineering if it is the same child. An earlier attempt
  // of this operation left no record: setup may have created this very
  // account and lost the answer, so it is escalated, not renamed. The close
  // stores the existing account's pubkey for the first and nothing for the
  // second, which is how a retry tells them apart. It only takes an operation
  // with no recorded result: a concurrent attempt that already recorded
  // Keycast's 201 owns the operation.
  //
  // In a double submit only the request that inserted the row can tell a
  // collision from unfinished setup (the other saw a pending row with no
  // record). So a close also takes a row already closed as unfinished: the
  // inserter's collision replaces it (an unfinished close over one is a
  // no-op). A request whose close lands nothing answers from the row, so the
  // row, its retries and the later answers agree.
  if (result.success && result.created !== true && !existingOperation?.result_pubkey) {
    const collided = !existingOperation;
    const ticketId = collided ? await findOnboardingTicket(env.DB, result.pubkey) : null;
    const storedPubkey = collided && result.pubkey && isLowerHex64(result.pubkey) ? result.pubkey : null;
    let closed = false;
    try {
      const close = await env.DB.prepare(`UPDATE protected_minor_provisioning_operations SET state = 'failed', result_pubkey = ?, updated_at = ?
        WHERE provisioning_operation_id = ? AND kind = 'onboarding' AND state IN ('pending', 'failed') AND result_pubkey IS NULL`)
        .bind(storedPubkey, new Date().toISOString(), provisioningOperationId).run();
      closed = close.meta.changes === 1;
    } catch (err) {
      // Still refused: a retry meets this same check until the close lands.
      console.error('[age-review] Could not close a refused minor-account operation', err);
    }
    if (!closed) {
      const row = await env.DB.prepare(`SELECT state, result_pubkey FROM protected_minor_provisioning_operations
        WHERE provisioning_operation_id = ?`).bind(provisioningOperationId)
        .first<{ state: string; result_pubkey: string | null }>().catch(() => null);
      if (row?.state === 'failed') {
        return closedOperationRefusal(env.DB, row.result_pubkey, provisioningOperationId, corsHeaders);
      }
      // Otherwise the close failed outright, or a concurrent attempt recorded
      // Keycast's 201 and owns the operation: answer this request's reading.
    }
    if (!collided) {
      console.warn('[age-review] Refused a minor-account operation whose earlier attempt left no record');
      return json({ success: false, code: ACCOUNT_SETUP_UNFINISHED, error: ACCOUNT_SETUP_UNFINISHED_MESSAGE,
        provisioning_operation_id: provisioningOperationId }, 409, corsHeaders);
    }
    console.warn('[age-review] Refused a new minor-account operation: the username already belongs to an existing account');
    return json({ success: false, code: USERNAME_BELONGS_TO_EXISTING_ACCOUNT, error: usernameTakenMessage(ticketId),
      provisioning_operation_id: provisioningOperationId }, 409, corsHeaders);
  }
  // Lowercase only: cases are looked up that way (#313), and the provisioning
  // tables reject any other form, so check before the result, case, subject or
  // binding is written, as the replacement path does. Keycast did create an
  // account here, so the error says what went wrong rather than "failed".
  if (result.success && !isLowerHex64(result.pubkey)) {
    console.error('[age-review] Keycast returned a pubkey that is not lowercase hex; nothing recorded');
    return json({ success: false, error: 'Keycast returned a malformed pubkey; the account may exist in Keycast', provisioning_operation_id: provisioningOperationId }, 502, corsHeaders);
  }
  if (!result.success || !result.pubkey || (result.account_state !== 'claimed' && !result.claim_url)) {
    const is409 = result.error?.startsWith('409:');
    const is4xx = result.error?.match(/^4\d{2}:/);
    const status = is409 ? 409 : is4xx ? 400 : 502;
    return json({ success: false, error: result.error ?? 'Keycast account creation failed', provisioning_operation_id: provisioningOperationId }, status, corsHeaders);
  }

  if (existingOperation?.result_pubkey && existingOperation.result_pubkey !== result.pubkey) {
    return json({ success: false, code: 'provisioning_result_conflict', error: 'Provisioning replay returned a conflicting result' }, 409, corsHeaders);
  }
  if (existingOperation?.state !== 'complete') {
    // A failed write acknowledgment or re-read does not establish the current
    // operation state. Retry with the same ID so the ownership checks use a
    // fresh read. Do not return the link or pubkey on either error.
    const failedToRecord = (step: string, err: unknown): Response => {
      console.error(`[age-review] ${step} for a minor-account operation; no link returned`, err);
      return json({ success: false, error: 'Could not persist provisioning result. Retry with the same operation ID.',
        provisioning_operation_id: provisioningOperationId }, 500, corsHeaders);
    };
    const observedAt = new Date().toISOString();
    // A request that saw Keycast create the account (201) is authoritative
    // for this operation id: if a concurrent attempt closed it before this
    // answer arrived (as unfinished, or as a collision with this very account,
    // having been served Keycast's replay of it), it is reopened and recorded
    // here. A row holding a different account stays closed (the last clause).
    // Only a 201 request can meet a failed row here (others without a record
    // are refused above, and a close never takes a recorded row), so the
    // created gate is defense in depth. PR #430.
    let observed: D1Result;
    try {
      observed = await env.DB.prepare(`UPDATE protected_minor_provisioning_operations
        SET result_pubkey = ?, state = 'pending', updated_at = ?
        WHERE provisioning_operation_id = ? AND kind = 'onboarding'
          AND (state = 'pending' OR (? = 1 AND state = 'failed'))
          AND (result_pubkey IS NULL OR result_pubkey = ?)`)
        .bind(result.pubkey, observedAt, provisioningOperationId, result.created === true ? 1 : 0, result.pubkey).run();
    } catch (err) {
      return failedToRecord('Could not record Keycast\'s answer', err);
    }
    if (observed.meta.changes !== 1) {
      let current: { kind: string; request_fingerprint: string; state: string; subject_id: string | null; result_pubkey: string | null } | null;
      try {
        current = await env.DB.prepare(`SELECT kind, request_fingerprint, state, subject_id, result_pubkey
          FROM protected_minor_provisioning_operations WHERE provisioning_operation_id = ?`).bind(provisioningOperationId)
          .first<{ kind: string; request_fingerprint: string; state: string; subject_id: string | null; result_pubkey: string | null }>();
      } catch (err) {
        return failedToRecord('Could not re-read an operation after recording Keycast\'s answer changed nothing', err);
      }
      // Closed under this request (it could not be reopened): its refusal is
      // the answer, rather than a registry write that could land nothing.
      if (current?.state === 'failed') {
        return closedOperationRefusal(env.DB, current.result_pubkey, provisioningOperationId, corsHeaders);
      }
      if (current?.result_pubkey && current.result_pubkey !== result.pubkey) {
        return json({ success: false, code: 'provisioning_result_conflict', error: 'Provisioning replay returned a conflicting result' }, 409, corsHeaders);
      }
      if (!current || current.kind !== 'onboarding') {
        return json({ success: false, error: 'Could not persist provisioning result. Retry with the same operation ID.', provisioning_operation_id: provisioningOperationId }, 500, corsHeaders);
      }
      existingOperation = current;
    } else if (existingOperation) {
      existingOperation = { ...existingOperation, result_pubkey: result.pubkey };
    }
  }

  if (existingOperation?.state === 'complete') {
    if (existingOperation.result_pubkey !== result.pubkey || !existingOperation.subject_id) {
      return json({ success: false, code: 'provisioning_result_conflict', error: 'Provisioning replay returned a conflicting result' }, 409, corsHeaders);
    }
    const prior = await findSubjectSourceCase(env.DB, existingOperation.subject_id);
    // Issue #428. The replay above asked Keycast for the account's claim link
    // again. Depending on the Keycast version that is the still-valid link or
    // a new one that replaces it; either way the case should carry the expiry
    // of the link just handed back, not an earlier one. Only a case this
    // dialog created, for this pubkey (a replacement account inherits a
    // subject whose source case is the old account's), and not once retention
    // has redacted it. The ticket is left alone, since a replay carries the
    // original request's ticket by fingerprint. The expiry is bookkeeping and the link is what support
    // needs, so a failed write is logged and the link is still returned.
    if (typeof result.claim_url === 'string' && prior?.source_case_id && prior.created_via === 'minor_onboarding') {
      try {
        await env.DB.prepare(`UPDATE age_review_cases SET claim_link_expires_at = ?
          WHERE id = ? AND pubkey = ? AND redacted_at IS NULL`)
          .bind(result.expires_at ?? null, prior.source_case_id, result.pubkey).run();
      } catch (err) {
        console.error('[age-review] Could not refresh the claim link expiry on replay; returning the link anyway', err);
      }
    }
    return json({ success: true, pubkey: result.pubkey, claim_url: result.claim_url, expires_at: result.expires_at,
      account_state: result.account_state, case_id: prior?.source_case_id ?? undefined,
      provisioning_operation_id: provisioningOperationId, replayed: true }, 200, corsHeaders);
  }

  const caseId = crypto.randomUUID();
  const subjectId = crypto.randomUUID();
  let completed = false;
  try {
    // Identity is known up front on this path -- the operator supplied it -- so
    // there is nothing to look up. Storing it keeps this case as identifiable as
    // a report-created one, where the name has to be fetched before enforcement
    // hides the profile.
    //
    // account_name prefers display_name, so the username would be dropped
    // entirely whenever one is supplied. It is stored twice over, because the
    // two places it can go fail in different environments:
    //
    //  - account_nip05 records the address the account is expected to claim.
    //    Divine's NIP-05 is the subdomain form `_@<username>.<domain>`, so the
    //    username is recoverable from it. Derived from what the operator gave
    //    us, not read back from Keycast -- the create-minor-account response
    //    carries no nip05. No fallback domain on purpose: staging accounts do
    //    not live under the production identity domain, and guessing one would
    //    write a wrong address into a record agents read to decide who a case
    //    is about. Unconfigured stores nothing rather than something false.
    //
    //  - account_vine_username holds the username itself, unconditionally.
    //    Without this, an unconfigured NIP05_DOMAIN means a case created with a
    //    display_name keeps no trace of the username at all -- and because this
    //    path stamps identity_captured_at, the backfill's `IS NULL` keying never
    //    revisits the row, so the loss is permanent. That is the exact defect
    //    the nip05 derivation was added to close; it just has to survive in the
    //    environment shipped without the config too. The column is unused on
    //    this path and resolveHandle already falls back to it, so it costs
    //    nothing and reads correctly wherever the block is rendered.
    const nip05 = env.NIP05_DOMAIN ? `_@${username}.${env.NIP05_DOMAIN}` : null;
    const now = new Date().toISOString();
    // Every write is gated on the operation still being this request's to
    // complete: pending, with this request's result recorded. The writes
    // change nothing that condition reads and a batch is one transaction, so
    // they land together or not at all, and a completion that changes nothing
    // means nothing else landed either (PR #430).
    const completable = `protected_minor_provisioning_operations.provisioning_operation_id = ?
      AND protected_minor_provisioning_operations.kind = 'onboarding'
      AND protected_minor_provisioning_operations.state = 'pending'
      AND protected_minor_provisioning_operations.result_pubkey = ?`;
    const whileCompletable = `WHERE EXISTS (SELECT 1 FROM protected_minor_provisioning_operations WHERE ${completable})`;
    const completableBinds = [provisioningOperationId, result.pubkey];
    const written = await env.DB.batch([env.DB.prepare(`
      INSERT INTO age_review_cases
      (id, pubkey, suspected_age_band, state, allowed_resolution, resolution_note, created_via, claim_link_url, claim_link_expires_at, zendesk_ticket_id,
       account_name, account_nip05, account_vine_username, identity_captured_at, closed_at, clear_resolution)
      SELECT ?, ?, 'age_13_15', 'cleared', 'parent_video_or_email', 'Approved via parental consent (minor onboarding)', 'minor_onboarding', NULL, ?, ?, ?, ?, ?, ?, ?, 'approved_minor'
      ${whileCompletable}
    `).bind(
      caseId,
      result.pubkey,
      result.expires_at ?? null,
      body.zendesk_ticket_id ?? null,
      displayName ?? username,
      nip05,
      username,
      now,
      now,
      ...completableBinds,
    ), env.DB.prepare(`INSERT INTO protected_minor_subjects
      (subject_id, source_case_id, classification_state, classified_at) SELECT ?, ?, 'active', ? ${whileCompletable}`)
      .bind(subjectId, caseId, now, ...completableBinds),
    env.DB.prepare(`INSERT INTO protected_minor_account_bindings
      (id, subject_id, pubkey, bound_at) SELECT ?, ?, ?, ? ${whileCompletable}`)
      .bind(crypto.randomUUID(), subjectId, result.pubkey, now, ...completableBinds),
    env.DB.prepare(`UPDATE protected_minor_provisioning_operations
      SET subject_id = ?, state = 'complete', result_pubkey = ?, updated_at = ?
      WHERE ${completable}`)
      .bind(subjectId, result.pubkey, now, ...completableBinds)]);
    completed = written[written.length - 1].meta.changes === 1;
  } catch (err) {
    console.error('[age-review] D1 audit record failed for minor account', err);
    // No case_id: nothing was saved under it, and the retry that records the
    // account creates a different case (issue #436).
    return json({
      success: false,
      error: `Account created in Keycast but registry persistence failed. Retry with provisioning operation ${provisioningOperationId}.`,
      pubkey: result.pubkey,
      provisioning_operation_id: provisioningOperationId,
    }, 500, corsHeaders);
  }

  if (!completed) {
    console.warn('[age-review] Minor account registry write landed nothing: the operation was no longer this request\'s to complete');
    return json({ success: false, error: 'Could not persist provisioning result. Retry with the same operation ID.',
      provisioning_operation_id: provisioningOperationId }, 500, corsHeaders);
  }

  console.log('[age-review] Minor account created and registry state persisted');

  return json({
    success: true,
    pubkey: result.pubkey,
    claim_url: result.claim_url,
    expires_at: result.expires_at,
    account_state: result.account_state,
    case_id: caseId,
    provisioning_operation_id: provisioningOperationId,
  }, 200, corsHeaders);
}

// ---------------------------------------------------------------------------
// Mobile-facing endpoints (behind NIP-98 user auth)
// ---------------------------------------------------------------------------

function isVoluntaryGreenlightCase(reviewCase: AgeReviewCase): boolean {
  return (reviewCase.greenlight_requested_at != null || reviewCase.created_via === 'greenlight_application')
    && reviewCase.moderator_pubkey === null
    && reviewCase.moderation_started_at == null
    && ['open_reported', 'submitted_for_review'].includes(reviewCase.state);
}

function canSubmitParentConsent(reviewCase: AgeReviewCase): boolean {
  return (isVoluntaryGreenlightCase(reviewCase) && reviewCase.state === 'open_reported')
    || !!VALID_TRANSITIONS[reviewCase.state]?.includes('submitted_for_review');
}

export async function handleGetModerationStatus(
  userPubkey: string,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.DB) {
    // Distinct, greppable marker so this fail-open path is alertable via log
    // monitoring (#197) -- the minor-review gate failing open during a DB
    // outage should never be silent, even though we deliberately keep it
    // fail-open here (see the proactive cron alert in index.ts scheduled()).
    // MODERATION_STATUS_DB_UNAVAILABLE is intentionally a separate marker from
    // index.ts's "D1 UNAVAILABLE" -- this one fires per live request that just
    // failed open; that one fires from the cron proactively detecting the DB
    // binding is absent. Not a typo -- two distinct signals.
    console.error('[age-review] MODERATION_STATUS_DB_UNAVAILABLE — DB binding absent, returning fail-open active status for', userPubkey);
    return json({ restriction: { status: 'active' } } satisfies ModerationStatusResponse, 200, corsHeaders);
  }

  // Only surface restriction for states where a moderator has reviewed.
  // open_reported is pre-review — a single unsolicited report should not
  // restrict the user before a human confirms.
  const RESTRICTED_STATES: readonly AgeReviewState[] = [
    'under_moderator_review',
    'restricted_pending_user_response',
    'restricted_pending_parental_consent',
    'restricted_pending_support_email',
    'submitted_for_review',
    'needs_follow_up',
  ];
  // A family's own Greenlight application that no moderator has looked at is
  // no longer surfaced either. Greenlight intake is retired (2026-12-15), so
  // showing it would invite a consent submission the app can no longer make;
  // it waits in the moderator queue like any unreviewed report.
  const activeCase = await env.DB.prepare(`
    SELECT * FROM age_review_cases
    WHERE pubkey = ? AND state IN (${RESTRICTED_STATES.map(() => '?').join(',')})
    ORDER BY created_at DESC LIMIT 1
  `).bind(userPubkey, ...RESTRICTED_STATES).first<AgeReviewCase>();

  if (!activeCase) {
    return json({ restriction: { status: 'active' } } satisfies ModerationStatusResponse, 200, corsHeaders);
  }

  const now = new Date();
  const minorReviewCase = {
      id: activeCase.id,
      state: activeCase.state,
      suspectedAgeBand: activeCase.suspected_age_band,
      // The app uses this field to decide whether to offer the consent screen.
      // Legacy cases keep their stored resolution and use the support appeal.
      allowedResolution: activeCase.allowed_resolution === 'parent_video_or_email'
        ? 'support_review_only'
        : activeCase.allowed_resolution,
      instructions: null,
      supportEmail: AGE_REVIEW_SUPPORT_EMAIL,
      moderationConversationPubkey: null,
      moderationConversationId: null,
      responseDeadline: deriveResponseClock(activeCase, now),
  };
  const status: ModerationStatusResponse = isVoluntaryGreenlightCase(activeCase)
    ? { restriction: { status: 'active' }, minorReviewCase }
    : { restriction: { status: 'restricted_minor_review' }, minorReviewCase };
  return json(status, 200, corsHeaders);
}

// Since Divine Greenlight was retired (2026-12-15), index.ts routes here only
// for a case marked as a claimed 16+ account (age_16_plus_claimed). This pauses
// the clock and moves the case to restricted_pending_support_email, so a 16+
// account holder can stop the automatic close. Every other case gets 410.
// The route checks the band on a read of its own, and a moderator can change
// the band after that, so this handler checks it again on every read it acts on.
export async function handleParentContact(
  request: Request,
  caseId: string,
  userPubkey: string,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);

  const activeCase = await env.DB.prepare(
    'SELECT * FROM age_review_cases WHERE id = ? AND pubkey = ?'
  ).bind(caseId, userPubkey).first<AgeReviewCase>();

  // The same answer the route gives a missing case, or one that is not a
  // claimed 16+ account.
  if (!activeCase || activeCase.suspected_age_band !== 'age_16_plus_claimed') {
    return greenlightRetiredResponse(corsHeaders);
  }

  if (TERMINAL_STATES.includes(activeCase.state as AgeReviewState)) {
    return json({ success: false, error: 'Case is already closed' }, 400, corsHeaders);
  }

  const body = await request.json() as { email?: string };
  if (!body.email) {
    return json({ success: false, error: 'email is required' }, 400, corsHeaders);
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.email) || body.email.length > 254) {
    return json({ success: false, error: 'Invalid email format' }, 400, corsHeaders);
  }

  // Contact submission may only advance a case that is already restricted.
  // Entering the restricted workflow requires the moderator path to apply the
  // account restriction. Recheck on retry using the newly read state.
  const canTakeContact = (c: AgeReviewCase) => {
    const state = c.state as AgeReviewState;
    return isAccountRestrictedAgeReviewState(state)
      && (VALID_TRANSITIONS[state]?.includes('restricted_pending_support_email') ?? false);
  };
  if (!canTakeContact(activeCase)) {
    return json({
      success: false,
      error: `Cannot submit parent contact from state '${activeCase.state}'`,
    }, 400, corsHeaders);
  }

  // Save parent email, pause the clock (if not already paused), and transition state
  // This path stays within the restricted workflow, so it intentionally does not
  // resync Keycast. Account suspension is handled when the case first enters a
  // restricted state via handleUpdateAgeReviewCase.
  //
  // Compare-and-swap on the version we read: without it, a moderator who
  // cleared or denied the case after our read would see it put back under
  // restriction. On a miss, re-read once and re-check, like the consent and
  // parent-reply paths, so an unrelated bump does not fail the submission.
  let current: AgeReviewCase | null = activeCase;
  let written = false;
  for (let attempt = 0; attempt < 2 && current; attempt++) {
    // Closed, or in a state that cannot take the contact: nothing to retry,
    // as on the consent path. A closed case has no transitions.
    if (attempt > 0 && !canTakeContact(current)) {
      return json({ success: false, error: 'Case changed during submission' }, 409, corsHeaders);
    }

    let result: D1Result;
    if (current.clock_paused) {
      // Contact owns its own pause, even if an earlier appeal is undone.
      result = await env.DB.prepare(`
        UPDATE age_review_cases
        SET parent_contact_email = ?,
            state = 'restricted_pending_support_email', appeal_pause_from = NULL,
            updated_at = datetime('now'), version = version + 1
        WHERE id = ? AND version = ?
      `).bind(body.email, caseId, current.version).run();
    } else {
      const now = new Date();
      const deadline = current.deadline_at ? new Date(current.deadline_at) : null;
      const remainingDays = deadline
        ? Math.max(0, (deadline.getTime() - now.getTime()) / (24 * 60 * 60 * 1000))
        : DEADLINE_DAYS;

      result = await env.DB.prepare(`
        UPDATE age_review_cases
        SET parent_contact_email = ?,
            clock_paused = 1,
            clock_paused_at = ?,
            remaining_days_when_paused = ?,
            state = 'restricted_pending_support_email',
            updated_at = datetime('now'), version = version + 1
        WHERE id = ? AND version = ?
      `).bind(body.email, now.toISOString(), remainingDays, caseId, current.version).run();
    }
    if (result.meta?.changes === 1) {
      written = true;
      break;
    }
    // Only the first miss re-reads: after the second there is no attempt left.
    if (attempt === 0) {
      current = await env.DB.prepare('SELECT * FROM age_review_cases WHERE id = ? AND pubkey = ?')
        .bind(caseId, userPubkey).first<AgeReviewCase>();
      // Gone, or no longer a claimed 16+ account: the route's answer, as on
      // the first read, since a fresh request would get it too.
      if (!current || current.suspected_age_band !== 'age_16_plus_claimed') {
        return greenlightRetiredResponse(corsHeaders);
      }
    }
  }
  // Nothing below may run for a case this request did not write.
  if (!written) {
    return json({ success: false, error: 'Case changed during submission; retry' }, 409, corsHeaders);
  }

  // The contact is saved. Resolve credentials before the last read so an
  // intervening appeal changes both kinds of outreach before dispatch.
  try {
    const zendesk = await getZendeskClientConfig(env);
    if (zendesk) {
      const latest = await env.DB.prepare(`SELECT * FROM age_review_cases WHERE id = ? AND pubkey = ?
        AND parent_contact_email = ? AND state = 'restricted_pending_support_email'
        AND suspected_age_band = 'age_16_plus_claimed'`).bind(caseId, userPubkey, body.email).first<AgeReviewCase>();
      if (latest?.zendesk_ticket_id) {
        await updateTicketWithParentContact(latest.zendesk_ticket_id, body.email, latest.suspected_age_band as AgeBand,
          env, zendesk, latest);
      } else if (latest) {
        await createAgeReviewTicket(caseId, body.email, latest.suspected_age_band as AgeBand,
          latest.appeal_deadline_at ?? latest.deadline_at, env, zendesk, latest);
      }
    }
  } catch (error) {
    console.error('[age-review] Failed to sync parent contact to Zendesk:', error);
  }

  return json({ success: true }, 200, corsHeaders);
}

// Not routed since Divine Greenlight was retired (2026-12-15): index.ts answers
// this path with 410 before reaching here. Kept, with its tests, until the
// consent-upload code is removed as a unit; the retention and legal-hold tests
// for clips already stored build their fixtures through it.
//
// The clip lives in a private R2 bucket (see consent-video.ts), so the old
// 50 MB Zendesk attachment ceiling no longer applies. Leave 2 MB for
// multipart overhead, count the stream while parsing, and never buffer the
// whole recording in Worker memory.
export async function handleParentConsent(
  request: Request,
  caseId: string,
  userPubkey: string,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
  payloadHash: string | undefined,
): Promise<Response> {
  if (!payloadHash || !/^[0-9a-f]{64}$/.test(payloadHash)) {
    return json({ success: false, error: 'A signed consent payload is required' }, 401, corsHeaders);
  }
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);

  let current = await env.DB.prepare('SELECT * FROM age_review_cases WHERE id = ? AND pubkey = ?')
    .bind(caseId, userPubkey).first<AgeReviewCase>();
  if (!current) return json({ success: false, error: 'Case not found' }, 404, corsHeaders);
  // A successful retry must not re-upload the video or add another comment.
  const alreadySubmitted = current.state === 'submitted_for_review';
  if (TERMINAL_STATES.includes(current.state as AgeReviewState)) {
    return json({ success: false, error: 'Case is already closed' }, 400, corsHeaders);
  }
  if (current.suspected_age_band === 'under_13') {
    return json({ success: false, error: 'Under-13 cases require support review only' }, 400, corsHeaders);
  }
  if (current.allowed_resolution !== 'parent_video_or_email') {
    return json({ success: false, error: 'Parent consent video is not available for this case' }, 400, corsHeaders);
  }
  if (!alreadySubmitted && !canSubmitParentConsent(current)) {
    return json({ success: false, error: `Cannot submit parent consent from state '${current.state}'` }, 400, corsHeaders);
  }
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('multipart/form-data;')) {
    return json({ success: false, error: 'multipart/form-data is required' }, 400, corsHeaders);
  }
  const declaredLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declaredLength) && declaredLength > CONSENT_BODY_LIMIT) {
    return json({ success: false, error: 'Consent upload exceeds 82 MB' }, 413, corsHeaders);
  }
  if (!request.body) return json({ success: false, error: 'email and video are required' }, 400, corsHeaders);

  const nowSeconds = Math.floor(Date.now() / 1000);
  const leaseUntil = nowSeconds + 10 * 60;
  type Submission = {
    status: string; ticket_id: number | null; lease_until: number; created_at: number;
    receipt_id: string | null; object_key: string | null;
    case_version: number | null; ticket_attempt_at: number | null; payload_hash: string | null;
  };
  // Read any prior submission before consuming the body: a retry resumes
  // against its stored object and receipt, and an invalid body must be
  // rejected without creating a submission row.
  const prior = await env.DB.prepare(`SELECT status, ticket_id, lease_until, created_at, receipt_id, object_key, case_version, ticket_attempt_at, payload_hash
    FROM age_review_parent_consent_submissions WHERE case_id = ?`)
    .bind(caseId).first<Submission>();
  if (alreadySubmitted && (!prior || prior.payload_hash !== payloadHash
    || prior.status === 'commented' || prior.status === 'attached')) {
    try {
      await parseConsentMultipart(request.body, request.headers.get('Content-Type')!, { payloadHash }, { onVideoChunk: () => {} });
      const accepted = await env.DB.prepare('SELECT payload_hash, object_key, status FROM age_review_parent_consent_submissions WHERE case_id = ?')
        .bind(caseId).first<{ payload_hash: string | null; object_key: string | null; status: string }>();
      // A row a send-back reset cleared holds no clip either.
      if (!accepted || accepted.object_key == null) {
        return json({ success: false, error: 'This case was already submitted for review' }, 409, corsHeaders);
      }
      if (accepted?.payload_hash !== payloadHash) {
        return json({ success: false, error: 'A different consent upload is already recorded; contact support for a new submission' }, 409, corsHeaders);
      }
      if (accepted.status !== 'commented' && accepted.status !== 'attached') {
        return json({ success: false, error: 'Consent submission is already in progress; retry' }, 409, corsHeaders);
      }
      return json({ success: true }, 200, corsHeaders);
    } catch (error) {
      if (error instanceof ConsentUploadError) return json({ success: false, error: error.message }, error.status, corsHeaders);
      console.error('[age-review] Failed to read consent retry:', error);
      return json({ success: false, error: 'Could not read consent video; retry' }, 503, corsHeaders);
    }
  }

  let submission: Submission = prior ?? {
    status: 'processing', ticket_id: null, lease_until: leaseUntil,
    created_at: nowSeconds, receipt_id: null, object_key: null,
    case_version: null, ticket_attempt_at: null, payload_hash: null,
  };
  // A moderator can send a submitted case back for a fresh clip. That round
  // must not inherit the old submission: the case version moved on, so the
  // commented row is consumed and a new receipt/object pair starts. A retry
  // inside the same round resumes only when its saved body digest matches.
  // Legacy recorded uploads without a digest require reconciliation.
  const isNewRound = !alreadySubmitted && (submission.status === 'commented' || submission.status === 'attached')
    && submission.case_version != null && submission.case_version !== current.version;
  if (isNewRound) {
    submission = { ...submission, status: 'processing', receipt_id: null, object_key: null, case_version: null, ticket_attempt_at: null, payload_hash: null };
  }
  const replacingStored = !alreadySubmitted && prior?.status === 'stored'
    && prior.payload_hash != null && prior.payload_hash !== payloadHash;
  const receiptId = replacingStored ? crypto.randomUUID() : submission.receipt_id ?? crypto.randomUUID();
  const recordedObjectKey = submission.object_key;

  const alreadyCommented = !isNewRound
    && (submission.status === 'commented' || submission.status === 'attached');
  const bucket = env.CONSENT_VIDEO_BUCKET;
  let alreadyStored = alreadyCommented;
  if (!replacingStored && !alreadyStored && submission.status === 'stored' && bucket && recordedObjectKey) {
    alreadyStored = (await bucket.head(recordedObjectKey)) !== null;
  }
  // Legacy stored rows have no trustworthy body identity: do not bless a
  // different body as a retry. Recorded legacy uploads need reconciliation;
  // a known stored body may be replaced only before its reviewer link exists.
  // An upload that stopped before it was stored was never linked, so a
  // different body may take it over once its lease has lapsed.
  const conflictingBody = !isNewRound && !replacingStored && prior != null
    && ['stored', 'commented', 'attached'].includes(prior.status)
    && prior.payload_hash !== payloadHash;
  const replayedRound = isNewRound && prior?.payload_hash === payloadHash;
  const needUpload = !alreadyStored && !conflictingBody && !replayedRound;
  // An upload always goes to a key of its own. The key a prior row names can
  // belong to a concurrent request that still holds the lease, and this
  // request only learns whether it won after the upload has completed.
  const objectKey = needUpload ? crypto.randomUUID() : recordedObjectKey ?? crypto.randomUUID();

  // Stream the multipart body: the video goes straight into R2 (or is
  // discarded on a resume where the object is already stored), and only the
  // small email field is retained.
  let writer: R2MultipartVideoWriter | null = null;
  let parsed: ConsentMultipartResult;
  try {
    parsed = await parseConsentMultipart(request.body, request.headers.get('Content-Type')!, { payloadHash }, {
      onVideoStart: async (contentType) => {
        if (needUpload && bucket) {
          writer = new R2MultipartVideoWriter(bucket, objectKey);
          await writer.start(contentType);
        }
      },
      onVideoChunk: async (chunk) => { await writer?.write(chunk); },
    });
    if (!parsed.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(parsed.email) || parsed.email.length > 254) {
      throw new ConsentUploadError(400, 'Invalid email format');
    }
    if (replayedRound) {
      throw new ConsentUploadError(409, 'A new consent upload is required after send-back');
    }
    if (conflictingBody) {
      throw new ConsentUploadError(409, 'A different consent upload is already recorded; contact support for a new submission');
    }
    // Keep R2 multipart parts unreadable until the entire signed body and
    // email have validated. A mismatch only aborts this upload.
    if (writer) {
      await trackConsentObject(env.DB, caseId, objectKey);
      await (writer as R2MultipartVideoWriter).finish();
    }
  } catch (error) {
    await (writer as R2MultipartVideoWriter | null)?.abort();
    if (error instanceof ConsentUploadError) {
      return json({ success: false, error: error.message }, error.status, corsHeaders);
    }
    console.error('[age-review] Failed to store consent video:', error);
    return json({ success: false, error: 'Could not store consent video; retry' }, 503, corsHeaders);
  }

  const email = parsed.email;
  if (!bucket && needUpload) {
    return json({ success: false, error: 'Consent upload is not configured' }, 503, corsHeaders);
  }

  // A request that stops before recording its clip deletes it: no D1 row
  // names that key. The inventory keeps failed deletes retryable.
  const discardOwnClip = async (): Promise<void> => {
    if (!needUpload || !bucket) return;
    try {
      await deleteConsentObjectUnlessHeld(env.DB!, bucket, caseId, objectKey);
    } catch (error) {
      console.error('[age-review] Failed to delete unrecorded consent video:', error);
    }
  };

  // A new round may replace an older stored clip only after verification.
  if (isNewRound) {
    // Inventory the old clip first: once the reset below lands, no row names
    // it, and retention retries a failed delete from the inventory.
    const previousObjectKey = prior?.object_key ?? null;
    if (previousObjectKey) await trackConsentObject(env.DB, caseId, previousObjectKey);
    // Reset only the round this request read, while its case is still where
    // this request read it, and take the retry lease with it. A slower
    // request must not wipe a round another request recorded, and must not
    // reopen a case another request has since submitted.
    const reset = await env.DB.prepare(`UPDATE age_review_parent_consent_submissions
      SET status = 'processing', receipt_id = NULL, object_key = NULL, content_type = NULL,
        size_bytes = NULL, case_version = NULL, ticket_attempt_at = NULL, upload_token = NULL, payload_hash = NULL,
        lease_until = ?
      WHERE case_id = ? AND status = ? AND case_version = ?
        AND EXISTS (SELECT 1 FROM age_review_cases WHERE id = ? AND version = ? AND state = ?)`)
      .bind(leaseUntil, caseId, prior!.status, prior!.case_version, caseId, current.version, current.state).run();
    if (reset.meta?.changes !== 1) {
      await discardOwnClip();
      return json({ success: false, error: 'Submission changed; retry' }, 409, corsHeaders);
    }
    // Delete the old clip only once this round owns the row, so a request
    // that loses the reset never removes the clip its case was submitted with.
    if (bucket && previousObjectKey) {
      try {
        await deleteConsentObjectUnlessHeld(env.DB, bucket, caseId, previousObjectKey);
      } catch (error) {
        console.error('[age-review] Failed to delete the previous consent video:', error);
      }
    }
  }

  // Claim the submission row only after the body has validated, then take
  // the retry lease so two live submissions cannot comment twice.
  // claimedObjectKey is the key this request expects the row to name when it
  // marks its clip stored: its own on a fresh claim, none after a new round's
  // reset, and the earlier read's on a resume. If another request recorded a
  // clip since that read, the mark misses and this request answers retry.
  let claimedObjectKey: string | null = objectKey;
  let claimedPayloadHash: string | null = payloadHash;
  const inserted = await env.DB.prepare(`INSERT OR IGNORE INTO age_review_parent_consent_submissions
    (case_id, lease_until, created_at, receipt_id, object_key, payload_hash)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM age_review_consent_objects WHERE object_key = ? AND state = 'pending')`)
    .bind(caseId, leaseUntil, nowSeconds, receiptId, objectKey, payloadHash, objectKey).run();
  if (inserted.meta?.changes !== 1) {
    if (!prior) {
      await discardOwnClip();
      return json({ success: false, error: 'Submission changed; retry' }, 409, corsHeaders);
    }
    claimedObjectKey = isNewRound ? null : prior.object_key;
    claimedPayloadHash = isNewRound ? null : prior.payload_hash;
    if (prior.status !== 'commented' && prior.status !== 'attached') {
      // A processing takeover must not skip the stored-replacement link check
      // if another request stored its clip while this body was streaming.
      const lock = await env.DB.prepare(`UPDATE age_review_parent_consent_submissions
        SET lease_until = ? WHERE case_id = ? AND status IN ('processing', 'stored') AND lease_until < ?
          AND object_key IS ? AND payload_hash IS ? AND status = ?`)
        .bind(leaseUntil, caseId, nowSeconds, prior.object_key, prior.payload_hash, prior.status).run();
      if (lock.meta?.changes !== 1) {
        await discardOwnClip();
        return json({ success: false, error: 'Consent submission is already in progress; retry' }, 409, corsHeaders);
      }
    }
    submission = prior;
  }

  const db = env.DB;
  const releaseLease = async (key: string | null = objectKey, hash: string | null = payloadHash): Promise<void> => {
    try {
      await db.prepare(`UPDATE age_review_parent_consent_submissions SET lease_until = 0
        WHERE case_id = ? AND status IN ('processing', 'stored')
          AND object_key IS ? AND payload_hash IS ? AND lease_until = ?`).bind(caseId, key, hash, leaseUntil).run();
    } catch (releaseError) {
      console.error('[age-review] Failed to release parent consent retry lease:', releaseError);
    }
  };

  if (replacingStored) {
    // A failed response may still have posted the old link. Do not repoint
    // that receipt at a different recording. Check while holding the lease.
    try {
      const existingTicketId = prior.ticket_id ?? current.zendesk_ticket_id;
      if (!existingTicketId && prior.ticket_attempt_at != null) {
        throw new ConsentUploadError(409, 'Consent submission needs manual review; contact support');
      }
      if (existingTicketId) {
        const zendesk = await getZendeskClientConfig(env);
        if (!zendesk) throw new Error('Zendesk credentials unavailable');
        if (!prior.receipt_id || await hasConsentReviewLink(zendesk, existingTicketId, prior.receipt_id)) {
          throw new ConsentUploadError(409, 'A different consent upload is already recorded; contact support for a new submission');
        }
      }
    } catch (error) {
      await discardOwnClip();
      await releaseLease(prior.object_key, prior.payload_hash);
      if (error instanceof ConsentUploadError) return json({ success: false, error: error.message }, error.status, corsHeaders);
      console.error('[age-review] Failed to check previous consent reviewer link:', error);
      return json({ success: false, error: 'Could not submit consent video; retry' }, 503, corsHeaders);
    }
  }

  if (needUpload) {
    if (claimedObjectKey && claimedObjectKey !== objectKey) {
      await trackConsentObject(env.DB, caseId, claimedObjectKey);
    }
    // Adopt this request's clip only if the row still names the key it held
    // when it claimed the row. A request that stalled past its lease must
    // not repoint the row at a clip the next holder has already replaced.
    // Losing here means another request holds the row, so its lease stays.
    const marked = await env.DB.prepare(`UPDATE age_review_parent_consent_submissions
      SET status = 'stored', content_type = ?, size_bytes = ?, receipt_id = ?, object_key = ?, lease_until = ?, payload_hash = ?,
        disposed_at = NULL, created_at = CASE WHEN ? THEN ? ELSE created_at END
      WHERE case_id = ? AND object_key IS ? AND payload_hash IS ?
        AND status IN ('processing', 'stored') AND lease_until = ?
        AND (? = 0 OR (ticket_id IS ? AND ticket_attempt_at IS ?
          AND EXISTS (SELECT 1 FROM age_review_cases WHERE id = ? AND version = ? AND state = ?)))
        AND EXISTS (SELECT 1 FROM age_review_consent_objects WHERE object_key = ? AND state = 'pending')`)
      .bind(parsed.videoContentType, parsed.videoSize, receiptId, objectKey, leaseUntil, payloadHash,
        replacingStored ? 1 : 0, nowSeconds, caseId, claimedObjectKey, claimedPayloadHash, leaseUntil,
        replacingStored ? 1 : 0, prior?.ticket_id ?? null, prior?.ticket_attempt_at ?? null,
        caseId, current.version, current.state, objectKey).run();
    if (marked.meta?.changes !== 1) {
      await discardOwnClip();
      await releaseLease(claimedObjectKey, claimedPayloadHash);
      return json({ success: false, error: 'Submission changed; retry' }, 409, corsHeaders);
    }
    submission.status = 'stored';
    // The clip this one replaces is no longer named by any row, so
    // the independent inventory keeps it discoverable if deletion fails.
    if (claimedObjectKey && claimedObjectKey !== objectKey && bucket) {
      try {
        await deleteConsentObjectUnlessHeld(env.DB, bucket, caseId, claimedObjectKey);
      } catch (error) {
        console.error('[age-review] Failed to delete the replaced consent video:', error);
      }
    }
  }

  // The reviewer link must be on the ticket before the case advances. A
  // failed Zendesk call leaves the case eligible for the parent to retry.
  try {
    if (!alreadyCommented) {
      const zendesk = await getZendeskClientConfig(env);
      if (!zendesk) throw new Error('Zendesk credentials unavailable');
      const reviewUrl = `${new URL(request.url).origin}/api/age-review/consent-video/${receiptId}`;
      const commentBody = `Parent consent video submitted for review. Review the private consent video: ${reviewUrl}`;
      const existingTicketId = submission.ticket_id ?? current.zendesk_ticket_id;
      // Ticket creation has a provider idempotency window of two hours. If a
      // stored submission is old and still has no ticket, creation's outcome
      // is unknown; stop automatic retries rather than risk a second ticket.
      // Support can reconcile the case and clear this record.
      if (prior && submission.status === 'stored' && !existingTicketId
        && submission.ticket_attempt_at !== null
        && nowSeconds - submission.ticket_attempt_at >= 50 * 60) {
        // Non-retryable on purpose: automatic retries stop here and support
        // reconciles by hand, rather than the client looping on a 503.
        return json({ success: false, error: 'Consent submission needs manual review; contact support' }, 409, corsHeaders);
      }
      let alreadyLinked = false;
      if (existingTicketId) {
        alreadyLinked = await hasConsentReviewLink(zendesk, existingTicketId, receiptId);
      }

      if (!alreadyLinked) {
        let linkedTicketId = existingTicketId;
        if (existingTicketId) {
          const commented = await fetch(`${zendesk.baseUrl}/tickets/${existingTicketId}`, {
            method: 'PUT',
            headers: { Authorization: `Basic ${zendesk.auth}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket: { comment: { body: commentBody, public: false } } }),
          });
          if (!commented.ok) throw new Error(`Zendesk reviewer-link comment failed: ${commented.status}`);
        } else {
          if (submission.ticket_attempt_at === null) {
            await env.DB.prepare(`UPDATE age_review_parent_consent_submissions
              SET ticket_attempt_at = ? WHERE case_id = ? AND ticket_attempt_at IS NULL`)
              .bind(nowSeconds, caseId).run();
            submission.ticket_attempt_at = nowSeconds;
          }
          const ticketId = await createAgeReviewTicket(caseId, email, current.suspected_age_band as AgeBand,
            current.deadline_at, env, zendesk, current, undefined, reviewUrl);
          if (!ticketId) throw new Error('Zendesk ticket was not linked');
          linkedTicketId = ticketId;
          await env.DB.prepare(`UPDATE age_review_parent_consent_submissions SET ticket_id = ? WHERE case_id = ?`)
            .bind(ticketId, caseId).run();
        }
        if (!linkedTicketId || !(await hasConsentReviewLink(zendesk, linkedTicketId, receiptId))) {
          throw new Error('Zendesk did not show the consent reviewer link on the ticket');
        }
        submission.ticket_id = linkedTicketId;
      }
      const marked = await env.DB.prepare(`UPDATE age_review_parent_consent_submissions
        SET status = 'commented', ticket_id = ?, lease_until = 0, upload_token = NULL, case_version = ?
        WHERE case_id = ? AND object_key = ? AND payload_hash = ? AND lease_until = ?`)
        .bind(submission.ticket_id ?? existingTicketId, current.version, caseId, objectKey, payloadHash, leaseUntil).run();
      if (marked.meta?.changes !== 1) throw new Error('D1 did not record consent reviewer link');
    }
  } catch (error) {
    console.error('[age-review] Failed to link consent video for review:', error);
    await releaseLease();
    return json({ success: false, error: 'Could not submit consent video; retry' }, 503, corsHeaders);
  }

  for (let attempt = 0; attempt < 2 && current; attempt++) {
    if (current.state === 'submitted_for_review') {
      const accepted = await db.prepare('SELECT payload_hash, object_key, status FROM age_review_parent_consent_submissions WHERE case_id = ?')
        .bind(caseId).first<{ payload_hash: string | null; object_key: string | null; status: string }>();
      return accepted?.payload_hash === payloadHash && accepted.object_key === objectKey && accepted.status === 'commented'
        ? json({ success: true }, 200, corsHeaders)
        : json({ success: false, error: 'Submission changed; retry' }, 409, corsHeaders);
    }
    if (!canSubmitParentConsent(current)) {
      return json({ success: false, error: 'Case changed during submission' }, 409, corsHeaders);
    }
    const now = new Date();
    const deadline = current.deadline_at ? new Date(current.deadline_at) : null;
    const remainingDays = current.clock_paused
      ? current.remaining_days_when_paused
      : deadline ? Math.max(0, (deadline.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)) : DEADLINE_DAYS;
    const result = await env.DB.prepare(`
      UPDATE age_review_cases SET parent_contact_email = ?, state = 'submitted_for_review',
        clock_paused = 1, clock_paused_at = ?, remaining_days_when_paused = ?, appeal_pause_from = NULL,
        updated_at = datetime('now'), version = version + 1
      WHERE id = ? AND pubkey = ? AND version = ?
        AND EXISTS (SELECT 1 FROM age_review_parent_consent_submissions
          WHERE case_id = ? AND object_key = ? AND payload_hash = ? AND status = 'commented')
    `).bind(email, now.toISOString(), remainingDays, caseId, userPubkey, current.version, caseId, objectKey, payloadHash).run();
    if (result.meta?.changes === 1) return json({ success: true }, 200, corsHeaders);
    current = await env.DB.prepare('SELECT * FROM age_review_cases WHERE id = ? AND pubkey = ?')
      .bind(caseId, userPubkey).first<AgeReviewCase>();
  }
  return json({ success: false, error: 'Case changed during submission; retry' }, 409, corsHeaders);
}

// ---------------------------------------------------------------------------
// Zendesk integration
// ---------------------------------------------------------------------------

const BAND_DISPLAY: Record<AgeBand, string> = {
  under_13: 'Under 13',
  age_13_15: '13-15',
  age_16_plus_claimed: '16+ (claimed)',
};

async function hasConsentReviewLink(zendesk: ZendeskClientConfig, ticketId: number, receiptId: string): Promise<boolean> {
  for (let page = 1; page <= 10; page++) {
    const pagination = page === 1 ? '' : `&page=${page}`;
    const comments = await fetch(`${zendesk.baseUrl}/tickets/${ticketId}/comments?sort_order=desc&per_page=100${pagination}`, {
      headers: { Authorization: `Basic ${zendesk.auth}`, Accept: 'application/json' },
    });
    if (!comments.ok) throw new Error(`Zendesk comment lookup failed: ${comments.status}`);
    const data = await comments.json() as { comments?: Array<{ body?: string; plain_body?: string }>; next_page?: string | null };
    if (!Array.isArray(data.comments)) throw new Error('Zendesk comment lookup returned no comments list');
    if (data.comments.some((comment) => comment.body?.includes(receiptId) || comment.plain_body?.includes(receiptId))) return true;
    if (!data.next_page) return false;
  }
  // Absence on the first page is not proof that an older link was never posted.
  throw new Error('Zendesk comment lookup exceeded pagination limit');
}

async function getZendeskClientConfig(env: AgeReviewEnv): Promise<ZendeskClientConfig | null> {
  const creds = await resolveZendeskCreds(env);
  if (!creds) return null;
  return {
    auth: btoa(`${creds.email}/token:${creds.apiToken}`),
    baseUrl: `https://${creds.subdomain}.zendesk.com/api/v2`,
    email: creds.email,
  };
}

/**
 * Escape text for interpolation into the HTML outreach body. The display name
 * and NIP-05 come from the account's own kind-0 and are stored raw, so every
 * render surface has to neutralize them itself.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The same 80 characters `sanitizeInline` allows a rendered handle. */
const IDENTITY_MAX_LEN = 80;

/**
 * Strip what has no business in a rendered identity and truncate to the cap.
 *
 * Control characters and zero-width joiners are removed rather than escaped:
 * they cannot help a parent recognise an account, and a zero-width character
 * inside a hostname is a way to hide one from `looksLinkish` while a mail
 * client's own parser still sees the link.
 *
 * Truncation is by code point, not code unit -- emoji in display names are
 * ordinary, and slicing one in half emits a lone surrogate into the mail body.
 * The ellipsis matches `sanitizeInline`, so a cut name is not presented to a
 * parent as if it were whole.
 */
function cleanIdentityText(value: string): string {
  // Control characters, invisible/format characters, and unpaired surrogates,
  // tested by Unicode property rather than an enumerated list: the set that can
  // hide a hostname from `looksLinkish` while a mail client still parses one is
  // far wider than the well-known zero-width characters, and includes the bidi
  // controls. Property escapes do not trip no-control-regex, so noInlineConfig
  // is not a constraint here.
  const stripped = Array.from(value)
    .filter((ch) => !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(ch))
    .join('')
    .trim();
  const points = Array.from(stripped);
  return points.length > IDENTITY_MAX_LEN
    ? `${points.slice(0, IDENTITY_MAX_LEN).join('')}…`
    : stripped;
}

/**
 * True when a display name is trying to look like a link.
 *
 * Escaping stops markup, not linkification: mail clients auto-link bare URLs in
 * text, and `report-note.ts` wraps these same values in a code span for exactly
 * this reason. That defence does not carry over here, because this render goes
 * out as mail rather than into an agent-facing note.
 *
 * The threat is specific. The account under review picks its own kind-0 display
 * name AND supplies the address this mail is sent to, so a name of
 * "verify at http://not-divine.example/claim" would have Divine Trust & Safety
 * deliver an attacker's link, under Divine's branding, to an address the
 * attacker chose. Dropping the row is the safe failure: the parent still gets
 * the username and the ID.
 *
 * Compared on a normalized copy, because a linkifier resolves hostnames under
 * UTS-46: U+3002, U+FF0E and U+FF61 all map to `.`, so `evil。example` is a
 * hostname to the client and was not to an ASCII-only check. NFKC alone does
 * not cover it -- it folds U+FF0E and leaves the other two -- so they are
 * replaced outright.
 *
 * Deliberately blunt. A dotted token with a letter suffix is enough to trip it,
 * so a legitimate name like "Anna.Marie" is dropped too. Losing a display name
 * costs recognisability; shipping a live link costs more.
 */
function looksLinkish(value: string): boolean {
  const normalized = value.normalize('NFKC').replace(/[。．｡]/g, '.');
  return (
    /:\/\/|\bwww\./iu.test(normalized) ||
    /[\p{L}\p{N}-]+\.[\p{L}]{2,}/u.test(normalized) ||
    // A bare IPv4 host has no letters after the final dot, so the rule above
    // does not see it. Narrower than widening that suffix class, which would
    // also drop ordinary names containing a decimal.
    /\b\d{1,3}(\.\d{1,3}){3}\b/.test(normalized)
  );
}

/**
 * The display form of a NIP-05, or undefined when we will not vouch for it.
 *
 * Two gates. Shape first: anything carrying a scheme, a path, whitespace or a
 * second `@` is not a NIP-05.
 *
 * Then the issuing domain, which is the gate that matters. A NIP-05 is a bare
 * hostname by construction, so `looksLinkish` cannot be applied to it -- it
 * would reject every legitimate value. That leaves the same hole this row was
 * supposed to be exempt from: `account_nip05` is unverified kind-0 the account
 * chose, so `_@claim-your-teen-account.example` would render as a clean, highly
 * linkifiable hostname, mailed under Divine branding to an address the same
 * account supplied. We can only vouch for domains we issue, so anything else is
 * dropped.
 *
 * Unset `NIP05_DOMAIN` therefore renders no username at all. That is the same
 * call #222 made for the capture side: staging accounts come from a different
 * Keycast instance, and no username beats a wrong or unvouched one.
 *
 * NIP-05 calls `_@domain` the "root" identifier and says to display it as the
 * bare domain (nips/05.md, "Showing just the domain as an identifier"). Divine
 * issues `_@<username>.<NIP05_DOMAIN>`, so the prefix is noise to a parent. Any
 * other local part is left intact unless it is itself hostname-shaped: the host
 * gate does not see the local part, so a `looksLinkish` one is dropped below.
 */
function displayNip05(nip05: string, issuingDomain?: string): string | undefined {
  if (!issuingDomain) return undefined;
  if (!/^[a-z0-9._-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(nip05)) return undefined;

  const host = nip05.split('@').pop() ?? '';
  const domain = issuingDomain.toLowerCase();
  const lowerHost = host.toLowerCase();
  if (lowerHost !== domain && !lowerHost.endsWith(`.${domain}`)) return undefined;

  // The gate above constrains only the host. The local part is attacker-chosen
  // kind-0 and NIP-05 permits `.` there, so it can be hostname-shaped
  // (`www.evil.example@divine.video`) even when the host is ours. Drop it for the
  // same reason looksLinkish drops a display name: a mail client may parse a link
  // out of text delivered under Divine branding. The root form `_@…` and a plain
  // local part like `alice` survive; only a dotted, hostname-shaped one is refused.
  if (looksLinkish(nip05.split('@')[0] ?? '')) return undefined;

  const display = nip05.startsWith('_@') ? nip05.slice(2) : nip05;
  return display.length > 0 && display.length <= IDENTITY_MAX_LEN ? display : undefined;
}

/**
 * Tells the parent which account this is about.
 *
 * A narrower set than agents get: the contact-notes block also carries the case
 * deeplink, the band, and the claimed-and-unverified qualifier. A parent needs
 * only enough to recognise their child's account.
 *
 * `account_vine_username` is captured and is the agent block's third fallback,
 * but is deliberately not shown here. It may have informed what became the
 * Divine username, but by the time a case exists the original Vine name that
 * happened to be carried over is not what a parent would recognise.
 *
 * Every row is conditional except the npub. Capture is best effort -- an account
 * whose profile was already hidden by enforcement yields no name and no NIP-05
 * -- but the pubkey is on the case row and always resolves.
 */
function buildAccountIdentityHtml(
  identity: AgeReviewCaseIdentity & { pubkey?: string },
  issuingDomain?: string,
): string {
  const rows: string[] = [];

  // Cleaned and capped before the link check, never after: the check has to run
  // on exactly the string that gets rendered, or truncation could cut a URL out
  // of view of the check while leaving one in the mail.
  const name = identity.account_name ? cleanIdentityText(identity.account_name) : undefined;
  const nip05 = identity.account_nip05
    ? displayNip05(identity.account_nip05.trim(), issuingDomain)
    : undefined;

  if (name && !looksLinkish(name)) rows.push(`Display name: ${escapeHtml(name)}`);
  // The escape here cannot fire: displayNip05's charset already excludes every
  // HTML-special character, so a markup-bearing value is dropped before it
  // arrives. Kept so the row does not become the one that forgot, if that
  // validation is ever loosened. Deliberately not covered by a test -- there is
  // no input that would reach it.
  if (nip05) rows.push(`Username: ${escapeHtml(nip05)}`);
  if (identity.pubkey) rows.push(`ID: ${escapeHtml(toNpub(identity.pubkey))}`);
  if (rows.length === 0) return '';

  return `<p>The account under review:<br>\n${rows.join('<br>\n')}</p>`;
}

/**
 * The first message a parent or guardian receives.
 *
 * Divine Greenlight is retired (2026-12-15): Divine accounts are for people 16
 * and older. So this no longer asks for a consent video or describes a 13-15
 * route. It states the policy, keeps the 16+ reply path, and tells the family
 * a parent or guardian can hold their own account. Its only callers are the
 * parent-contact handler, routed only for a claimed 16+ case, and the
 * parent-consent handler, which is no longer routed.
 *
 * One template covers both bands this path can reach. It carries no age-band
 * label because the same message is sent to a 13-15 case and to someone
 * claiming to be 16 or older, and "possibly under 16" is true of both.
 *
 * It names the account. That is a deliberate reversal of the position #222 took
 * for this message, taken by the T&S lead: a parent cannot act on a review
 * without knowing which account it concerns. The risk #222 named is real and
 * unchanged -- the address is supplied by the account under review and is
 * unverified until someone replies from it -- so the requester name stays
 * address-only and this is the only surface where the handle reaches an
 * unverified recipient.
 *
 * Sent as HTML: Zendesk renders `html_body` through the account's mail template
 * and derives the plain-text alternative itself.
 */
export function buildParentOutreachBody(
  identity: AgeReviewCaseIdentity & { pubkey?: string } = {},
  issuingDomain?: string,
): string {
  const identityHtml = buildAccountIdentityHtml(identity, issuingDomain);

  return [
    '<p>Hello,</p>',
    '',
    '<p>An account on Divine was flagged as possibly belonging to someone under 16. ' +
      'Divine accounts are for people 16 and older.</p>',
    ...(identityHtml ? ['', identityHtml] : []),
    '',
    '<p>If the account holder is 16 or older, reply to this email and tell us. ' +
      'We will take another look.</p>',
    '',
    // The contact address is unverified. Don't disclose an appeal or give
    // the family a response deadline while a moderator owes the next step.
    ...(identity.appeal_deadline_at ? [
      '<p>A moderator will review the account. There is no reply deadline at this time.</p>',
    ] : [
      '<p>If the account holder is under 16, the account will be deleted. ' +
        'A parent or guardian can hold their own Divine account and use it with their family.</p>',
      '',
      '<p>Please reply within 15 days. If we do not hear back by then, Divine&#39;s team will review the account and decide what happens to it.</p>',
    ]),
    '',
    '<p><strong>Please do not send government IDs, payment details, school or medical records, ' +
      'or passwords.</strong></p>',
    '',
    '<p>If you have questions, or want tips on supporting your family&#39;s healthy use of social media, ' +
      'visit our <a href="https://divine.video/family">For Families page</a>.</p>',
    '',
    '<p>You can also reply directly to this email with any questions.</p>',
    '',
    '<p>Thank you,<br>',
    'Divine Trust &amp; Safety</p>',
  ].join('\n');
}

function buildAgeReviewCustomFields(
  env: AgeReviewEnv,
  deadlineAt: string | null,
): { id: number; value: string }[] {
  const customFields: { id: number; value: string }[] = [];

  if (env.ZENDESK_FIELD_CATEGORY && env.ZENDESK_FIELD_ISSUE) {
    customFields.push(
      { id: parseInt(env.ZENDESK_FIELD_CATEGORY, 10), value: 'trust___safety' },
      { id: parseInt(env.ZENDESK_FIELD_ISSUE, 10), value: 'content_report_under_16' },
    );
  }

  const deadlineField = buildDeadlineCustomField(deadlineAt, env);
  if (deadlineField) customFields.push(deadlineField);

  return customFields;
}

// Bracketed on purpose: sanitizeInline strips [ and ], so no account-chosen
// name can reproduce these markers and forge a block boundary in the notes.
const CONTACT_NOTES_START = '--- [Divine age review] ---';
const CONTACT_NOTES_END = '--- [end Divine age review] ---';

/**
 * Resolve a ticket requester to a contact it is safe to write case data onto.
 *
 * The parent address is supplied by the teen under review and is validated
 * only as email-shaped. Zendesk resolves `requester: {email}` to an *existing*
 * user when one matches, and permits agents to be requesters -- so naming a
 * Divine staff address makes that staff member the requester of the case
 * ticket. A Zendesk display name is global, so renaming them would put a
 * minor's handle in the header of every mail they later send, on any ticket.
 *
 * A non-null `parent_contact_email` on the case does not establish this: that
 * column is written before the Zendesk call, and the call's failure is
 * swallowed, so the row can claim a parent while the requester is still the
 * admin who opened the internal ticket.
 *
 * Returns null when the contact is anyone other than the end user at exactly
 * the address we were given. Callers must not write on null.
 */
async function resolveVerifiedParentContact(
  requesterId: number,
  expectedEmail: string,
  zendesk: ZendeskClientConfig,
): Promise<{ notes: string } | null> {
  const res = await fetch(`${zendesk.baseUrl}/users/${requesterId}`, {
    headers: { 'Authorization': `Basic ${zendesk.auth}`, 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error(`Zendesk contact read failed: ${res.status}`);

  const user = (await res.json() as {
    user?: { role?: string; email?: string; notes?: string | null };
  }).user;
  if (!user) return null;

  if (user.role !== 'end-user') {
    console.warn(`[age-review] Refusing to write case data to a non-end-user contact (role=${user.role})`);
    return null;
  }
  if ((user.email ?? '').toLowerCase() !== expectedEmail.toLowerCase()) {
    console.warn('[age-review] Refusing to write case data: requester is not the parent address on the case');
    return null;
  }
  return { notes: user.notes ?? '' };
}

/**
 * Splice our block into a contact's existing `notes`, replacing only a block we
 * wrote before.
 *
 * `notes` is a single free-text field a human writes in too, and the bottom of
 * it is exactly where an agent adds a line. So both sides are preserved: text
 * before our block and text after it. Only the region between our own markers
 * is replaced, which keeps repeated attaches -- a re-submitted parent address,
 * or two cases sharing one address -- from stacking copies up.
 */
export function composeContactNotes(current: string, block: string): string {
  const start = current.indexOf(CONTACT_NOTES_START);
  const head = (start === -1 ? current : current.slice(0, start)).trimEnd();

  let tail = '';
  if (start !== -1) {
    const endIdx = current.indexOf(CONTACT_NOTES_END, start);
    tail = endIdx === -1
      // No end marker, so we cannot tell where our block stopped and an agent's
      // text began. Keep the remainder: this field belongs to the agent, and a
      // visible duplicate is something they can fix, whereas a silent deletion
      // is not something they can even notice.
      ? current.slice(start + CONTACT_NOTES_START.length).trimStart()
      : current.slice(endIdx + CONTACT_NOTES_END.length).trimStart();
  }

  return [head, CONTACT_NOTES_START, block, CONTACT_NOTES_END, tail]
    .filter((part) => part !== '')
    .join('\n');
}

/**
 * Append the identity block to a Zendesk contact's `notes`, which is where an
 * agent sees who a requester is without opening the case.
 *
 * Writes nothing unless the requester verifies as the end user at the parent
 * address on the case -- see resolveVerifiedParentContact for why the case row
 * alone is not evidence of that.
 *
 * Best-effort by contract: the caller's outreach must not fail because
 * enrichment did.
 */
async function writeParentContactNotes(
  requesterId: number,
  parentEmail: string,
  block: string,
  zendesk: ZendeskClientConfig,
): Promise<void> {
  const contact = await resolveVerifiedParentContact(requesterId, parentEmail, zendesk);
  if (!contact) return;

  const res = await fetch(`${zendesk.baseUrl}/users/${requesterId}`, {
    method: 'PUT',
    headers: { 'Authorization': `Basic ${zendesk.auth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: { notes: composeContactNotes(contact.notes, block) } }),
  });
  if (!res.ok) {
    throw new Error(`Zendesk contact write failed: ${res.status}`);
  }
}

async function createAgeReviewTicket(
  caseId: string,
  parentEmail: string,
  ageBand: AgeBand,
  deadlineAt: string | null,
  env: AgeReviewEnv,
  zendesk: ZendeskClientConfig,
  identity: AgeReviewCaseIdentity & { pubkey?: string } = {},
  uploadToken?: string,
  consentReviewUrl?: string,
): Promise<number | null> {
  if (!env.DB) return null;

  const subject = `Age review: account may belong to someone under 16 [${caseId}]`;
  const outreachBody = buildParentOutreachBody(identity, env.NIP05_DOMAIN);
  const customFields = buildAgeReviewCustomFields(env, deadlineAt);

  const res = await fetch(`${zendesk.baseUrl}/tickets`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${zendesk.auth}`,
      'Content-Type': 'application/json',
      ...(uploadToken || consentReviewUrl ? { 'Idempotency-Key': `parent-consent-${caseId}` } : {}),
    },
    body: JSON.stringify({
      ticket: {
        subject,
        comment: consentReviewUrl
          ? { body: `Parent consent video submitted for review. Review the private consent video: ${consentReviewUrl}`, public: false }
          : uploadToken
            ? { body: `Parent consent video submitted for review [${caseId}]`, public: false, uploads: [uploadToken] }
            : { html_body: outreachBody, public: true },
        // The address alone. Zendesk renders this into the To: header of every
        // outbound mail, and this ticket's first message goes to an address the
        // teen supplied that nobody has verified -- so it must not carry the
        // account's handle. It gains one only once the parent replies.
        requester: { email: parentEmail, name: parentEmail },
        tags: ['age-review', `age-band-${ageBand}`],
        priority: 'high',
        custom_fields: customFields.length > 0 ? customFields : undefined,
      },
    }),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Zendesk ticket creation failed: ${res.status} - ${errorText}`);
  }

  const data = await res.json() as { ticket?: { id: number; requester_id?: number } };
  if (data.ticket?.id) {
    if (uploadToken || consentReviewUrl) {
      // Record the ticket before the older case link write. If that second D1
      // operation fails, a retry resumes against this ticket instead of
      // creating another one.
      const recorded = await env.DB.prepare(`UPDATE age_review_parent_consent_submissions
        SET ticket_id = ? WHERE case_id = ?`).bind(data.ticket.id, caseId).run();
      if (recorded.meta?.changes !== 1) throw new Error('Could not record Zendesk consent ticket');
    }
    await env.DB.prepare(
      'UPDATE age_review_cases SET zendesk_ticket_id = ? WHERE id = ?'
    ).bind(data.ticket.id, caseId).run();
    console.log('[age-review] Created linked Zendesk ticket');
  }

  await attachIdentityToParentContact({
    requesterId: data.ticket?.requester_id,
    parentEmail,
    caseId,
    ageBand,
    deadlineAt,
    originTicketId: data.ticket?.id ?? null,
    identity,
    zendesk,
  });
  return data.ticket?.id ?? null;
}

/**
 * Put the case identity on the parent's contact record. Agent-only surface.
 *
 * Named arguments rather than positional: this takes several strings, numbers
 * and nullables of the same shape (case id, ticket id, requester id, email),
 * and a silent swap between them would write one case's data onto another
 * case's contact.
 *
 * Wrapped whole and swallowed: the parent's outreach is the critical path and
 * must survive a Zendesk contact API failure.
 */
async function attachIdentityToParentContact(args: {
  requesterId: number | undefined;
  parentEmail: string;
  caseId: string;
  ageBand: AgeBand;
  deadlineAt: string | null;
  originTicketId: number | null;
  identity: AgeReviewCaseIdentity & { pubkey?: string };
  zendesk: ZendeskClientConfig;
}): Promise<void> {
  const { requesterId, parentEmail, caseId, ageBand, deadlineAt, originTicketId, identity, zendesk } = args;

  // Without a requester id there is no contact to write to; without a pubkey or
  // case id the block would render a broken deeplink and identify nothing.
  //
  // The requester-id and pubkey clauses are reachable and tested. The caseId and
  // parentEmail clauses are defence-in-depth against a future caller and are
  // unreachable today: both call sites take caseId from a validated route param
  // or the case row's own id, and parentEmail is rejected as empty by
  // handleParentContact before either path runs. Kept because this function
  // writes a minor's identity to an external system, and cheap; deliberately
  // left untested rather than reached through a contorted fixture.
  if (!requesterId || !identity.pubkey || !caseId || !parentEmail) return;
  try {
    await writeParentContactNotes(
      requesterId,
      parentEmail,
      buildAgeReviewIdentityBlock({
        caseId,
        pubkey: identity.pubkey,
        ageBand: BAND_DISPLAY[ageBand],
        accountName: identity.account_name,
        accountNip05: identity.account_nip05,
        accountVineUsername: identity.account_vine_username,
        originTicketId,
        appeal: !!identity.appeal_deadline_at,
        deadlineAt: deadlineAt ? deadlineAt.split('T')[0] : null,
      }),
      zendesk,
    );
  } catch (error) {
    console.error('[age-review] Failed to write parent contact notes:', error);
  }
}

async function updateTicketWithParentContact(
  ticketId: number,
  parentEmail: string,
  ageBand: AgeBand,
  env: AgeReviewEnv,
  zendesk: ZendeskClientConfig,
  identity: AgeReviewCaseIdentity & { pubkey?: string; id?: string; deadline_at?: string | null } = {},
): Promise<void> {
  const outreachBody = buildParentOutreachBody(identity, env.NIP05_DOMAIN);

  const res = await fetch(`${zendesk.baseUrl}/tickets/${ticketId}`, {
    method: 'PUT',
    headers: {
      'Authorization': `Basic ${zendesk.auth}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ticket: {
        // Address only -- see the note on the creation path. This one is
        // riskier still: it reassigns the requester on a ticket that already
        // exists, so the name lands on a contact an agent may already see.
        requester: { email: parentEmail, name: parentEmail },
        comment: { html_body: outreachBody, public: true },
      },
    }),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Zendesk ticket update failed: ${res.status} - ${errorText}`);
  }
  // The ticket id is the useful identifier here. The address itself is a
  // parent's personal data and does not belong in worker logs.
  console.log('[age-review] Updated linked Zendesk ticket with parent contact');

  const data = await res.json().catch(() => null) as { ticket?: { requester_id?: number } } | null;
  await attachIdentityToParentContact({
    requesterId: data?.ticket?.requester_id,
    parentEmail,
    caseId: identity.id ?? '',
    ageBand,
    deadlineAt: identity.appeal_deadline_at ?? identity.deadline_at ?? null,
    originTicketId: ticketId,
    identity,
    zendesk,
  });
}

function buildDeadlineCustomField(
  deadlineAt: string | null,
  env: AgeReviewEnv,
): { id: number; value: string } | null {
  if (!env.ZENDESK_FIELD_AGE_REVIEW_DEADLINE || !deadlineAt) return null;
  return {
    id: parseInt(env.ZENDESK_FIELD_AGE_REVIEW_DEADLINE, 10),
    value: deadlineAt.split('T')[0],
  };
}

async function createAgeReviewInternalTicket(caseId: string, env: AgeReviewEnv): Promise<number | null> {
  const zendesk = await getZendeskClientConfig(env);
  if (!zendesk) {
    console.warn('[age-review] Missing Zendesk credentials, skipping internal ticket creation');
    return null;
  }
  if (!env.DB) return null;

  // An appeal can open or end while credentials are being resolved.
  const identity = await env.DB.prepare('SELECT * FROM age_review_cases WHERE id = ?').bind(caseId).first<AgeReviewCase>();
  if (!identity || identity.zendesk_ticket_id || !isAccountRestrictedAgeReviewState(identity.state)) return null;
  const { pubkey, suspected_age_band: ageBand } = identity;
  const deadlineAt = identity.appeal_deadline_at ?? identity.deadline_at;
  const subject = `Age review: ${BAND_DISPLAY[ageBand]} account restricted [${caseId}]`;
  // Agent-only. The identity block leads so the first thing a moderator sees is
  // which account this is and a link that opens the case; the pubkey alone told
  // them neither.
  const note = [
    buildAgeReviewIdentityBlock({
      caseId,
      pubkey,
      ageBand: BAND_DISPLAY[ageBand],
      accountName: identity.account_name,
      accountNip05: identity.account_nip05,
      accountVineUsername: identity.account_vine_username,
      appeal: !!identity.appeal_deadline_at,
      deadlineAt: deadlineAt ? deadlineAt.split('T')[0] : null,
    }),
    '',
    'This ticket was created automatically when a moderator restricted the account.',
    'It will be updated if the account holder gives a contact email for a 16+ claim, or when the case is resolved.',
  ].join('\n');

  const customFields = buildAgeReviewCustomFields(env, deadlineAt);

  const res = await fetch(`${zendesk.baseUrl}/tickets`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${zendesk.auth}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ticket: {
        subject,
        comment: { body: note, public: false },
        tags: ['age-review', `age-band-${ageBand}`, 'internal'],
        priority: 'high',
        custom_fields: customFields.length > 0 ? customFields : undefined,
      },
    }),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Zendesk internal ticket creation failed: ${res.status} - ${errorText}`);
  }

  const data = await res.json() as { ticket?: { id: number } };
  if (data.ticket?.id) {
    await env.DB.prepare(
      'UPDATE age_review_cases SET zendesk_ticket_id = ? WHERE id = ?'
    ).bind(data.ticket.id, caseId).run();
    console.log('[age-review] Created internal age-review ticket');
    return data.ticket.id;
  }

  return null;
}

const CLEAR_RESOLUTION_NOTES: Record<ClearResolution, string> = {
  approved_minor: 'approved as a protected 13-15 minor',
  not_minor: 'without approval',
};

export async function syncAgeReviewTicketResolution(
  caseId: string,
  state: AgeReviewState,
  resolutionNote: string | null,
  env: AgeReviewEnv,
  resolution?: ClearResolution,
): Promise<void> {
  if (!env.DB) return;

  const zendesk = await getZendeskClientConfig(env);
  if (!zendesk) return;

  const row = await env.DB.prepare(
    'SELECT zendesk_ticket_id FROM age_review_cases WHERE id = ?'
  ).bind(caseId).first<{ zendesk_ticket_id: number | null }>();

  if (!row?.zendesk_ticket_id) return;

  const ticketId = row.zendesk_ticket_id;

  const noteLines = [
    // `cleared` alone does not tell support whether a re-report will auto-clear.
    `Age review case ${caseId} resolved: **${state}**${resolution ? ` (${CLEAR_RESOLUTION_NOTES[resolution]})` : ''}`,
  ];
  if (resolutionNote) noteLines.push(`Note: ${resolutionNote}`);

  const payload: Record<string, unknown> = {
    ticket: {
      comment: { body: noteLines.join('\n'), public: false },
      status: 'solved',
    },
  };

  // Route to a group (Trust & Safety) rather than assigning the credential owner.
  if (env.ZENDESK_GROUP_ID) {
    (payload.ticket as Record<string, unknown>).group_id = Number(env.ZENDESK_GROUP_ID);
  }

  // Required fields for solving (same pattern as addZendeskInternalNote in index.ts)
  if (env.ZENDESK_FIELD_CATEGORY && env.ZENDESK_FIELD_ISSUE) {
    (payload.ticket as Record<string, unknown>).custom_fields = [
      { id: parseInt(env.ZENDESK_FIELD_CATEGORY, 10), value: 'trust___safety' },
      { id: parseInt(env.ZENDESK_FIELD_ISSUE, 10), value: 'content_report_under_16' },
    ];
  }

  // Catches Zendesk API/network errors here; callers also wrap in try/catch for unexpected errors (e.g. D1 failure on the SELECT above)
  try {
    const res = await fetch(`${zendesk.baseUrl}/tickets/${ticketId}`, {
      method: 'PUT',
      headers: {
        'Authorization': `Basic ${zendesk.auth}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      await res.text();
      console.error(`[age-review] Failed to resolve linked Zendesk ticket: ${res.status}`);
    }
  } catch (error) {
    console.error('[age-review] Error resolving Zendesk ticket:', error);
  }
}

// Caller (index.ts) must verify HMAC signature before dispatching here.
/**
 * Rename the parent's Zendesk contact to carry the account handle, once they
 * have replied.
 *
 * Staged deliberately. Zendesk renders the stored contact name into the To:
 * header of outbound mail, and the address is supplied unverified by the teen
 * under review, so naming the contact after the account any earlier would
 * disclose a real handle to whoever holds a mistyped address. A reply proves
 * the address is live and held by someone engaging with the review.
 *
 * The contact is verified before the write, not merely assumed from the case
 * row -- see resolveVerifiedParentContact. A Zendesk display name is global,
 * so renaming the wrong user would put a minor's handle in the header of every
 * mail they subsequently send.
 *
 * Best-effort by contract -- the caller has already advanced the case, and a
 * Zendesk failure must not change what the webhook reports.
 */
async function upgradeParentContactName(
  ticketId: number,
  caseRow: AgeReviewCase,
  env: AgeReviewEnv,
): Promise<void> {
  if (!caseRow.parent_contact_email) return;

  const name = buildClaimedParentName({
    accountName: caseRow.account_name,
    accountNip05: caseRow.account_nip05,
    accountVineUsername: caseRow.account_vine_username,
  });
  if (!name) return;

  try {
    // Credential resolution is inside the try on purpose: a Secrets Store
    // binding can throw on .get(), and that must degrade like any other
    // enrichment failure rather than escaping this function.
    const zendesk = await getZendeskClientConfig(env);
    if (!zendesk) return;

    const headers = {
      'Authorization': `Basic ${zendesk.auth}`,
      'Content-Type': 'application/json',
    };

    const ticketRes = await fetch(`${zendesk.baseUrl}/tickets/${ticketId}`, { headers });
    if (!ticketRes.ok) throw new Error(`Zendesk ticket read failed: ${ticketRes.status}`);
    const requesterId = (await ticketRes.json() as { ticket?: { requester_id?: number } }).ticket?.requester_id;
    if (!requesterId) return;

    if (!await resolveVerifiedParentContact(requesterId, caseRow.parent_contact_email, zendesk)) return;

    const res = await fetch(`${zendesk.baseUrl}/users/${requesterId}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ user: { name } }),
    });
    if (!res.ok) throw new Error(`Zendesk contact rename failed: ${res.status}`);
    console.log('[age-review] Renamed parent contact for linked ticket');
  } catch (error) {
    console.error('[age-review] Failed to rename parent contact:', error);
  }
}

// A Support lead only. Keep it outside zendesk_ticket_id, whose consumers
// can send private case updates and advance the parent response workflow.
export async function matchAgeCheckTicket(db: D1Database, env: AgeReviewEnv, id: number): Promise<void> {
  const config = await getZendeskClientConfig(env);
  if (!config) throw new Error('Support unavailable');
  const signal = AbortSignal.timeout(8000);
  const read = async (path: string) => {
    const response = await fetch(`${config.baseUrl}/${path}`, {
      headers: { Authorization: `Basic ${config.auth}` }, redirect: 'manual', signal,
    });
    if (!response.ok) throw new Error('Support lookup failed');
    return response.json() as Promise<Record<string, Record<string, unknown>>>;
  };

  const { ticket } = await read(`tickets/${id}`);
  if (!ticket || ticket.id !== id || ticket.is_public !== true ||
      !Array.isArray(ticket.tags) || !ticket.tags.includes('age_check_response') ||
      typeof ticket.requester_id !== 'number' || !Number.isSafeInteger(ticket.requester_id) ||
      ticket.requester_id <= 0 || ticket.requester_id !== ticket.submitter_id ||
      typeof ticket.created_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(ticket.created_at)) return;
  const created = Date.parse(ticket.created_at);
  if (!Number.isFinite(created) || created > Date.now() ||
      new Date(created).toISOString() !== ticket.created_at.replace('Z', '.000Z')) return;

  const { user } = await read(`users/${ticket.requester_id}`);
  if (!user || user.id !== ticket.requester_id || user.role !== 'end-user' ||
      typeof user.external_id !== 'string' || !/^npub1[a-z0-9]{58}$/.test(user.external_id)) return;
  let key: string;
  try {
    const decoded = nip19.decode(user.external_id);
    if (decoded.type !== 'npub' || nip19.npubEncode(decoded.data) !== user.external_id) return;
    key = decoded.data;
  } catch { return; }

  // Recheck in the write after both reads. A replay cannot replace the
  // first candidate or invalidate a moderator's version a second time.
  await db.prepare(`UPDATE age_review_cases SET age_check_ticket_id = ?, version = version + 1
    WHERE pubkey = ? AND state = 'open_reported' AND created_via IN ('report','private_report')
      AND closed_at IS NULL AND redacted_at IS NULL AND age_check_status = 'sent'
      AND age_check_at < datetime(?) AND age_check_ticket_id IS NULL AND zendesk_ticket_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM age_review_cases WHERE zendesk_ticket_id = ? OR age_check_ticket_id = ?)
      AND (SELECT count(*) FROM age_review_cases WHERE pubkey = ? AND closed_at IS NULL) = 1`)
    .bind(id, key, ticket.created_at, id, id, key).run();
}

export async function handleAgeReviewReplyWebhook(
  request: Request,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);

  const body = await request.json() as { ticket_id?: number | string };
  const rawTicketId = body.ticket_id;
  const ticketId = typeof rawTicketId === 'string' ? parseInt(rawTicketId, 10) : rawTicketId;
  if (!ticketId || Number.isNaN(ticketId)) {
    return json({ success: false, error: 'ticket_id is required' }, 400, corsHeaders);
  }

  const activeCase = await env.DB.prepare(
    `SELECT * FROM age_review_cases WHERE zendesk_ticket_id = ? AND state NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})`
  ).bind(ticketId, ...TERMINAL_STATES).first<AgeReviewCase>();

  if (!activeCase) {
    return json({ success: false, error: 'No active case linked to this ticket' }, 404, corsHeaders);
  }

  // Advance the case with optimistic concurrency: CAS on the version we read so
  // a concurrent moderator action isn't clobbered, AND bump version so a
  // moderator holding the pre-reply version is forced to refetch -- their stale
  // expected_version now returns 409 on the case-update PATCH rather than
  // silently overwriting the fact that the parent replied. On a CAS miss we
  // re-read once and re-apply if the case is still advanceable, so a real parent
  // reply is never dropped just because an unrelated write bumped the row.
  //
  // The rename is deliberately NOT tied to this delivery winning the CAS. Its
  // only real precondition is "the parent has replied", which is what reaching
  // this handler means at all -- the Zendesk trigger gates on an end-user public
  // comment on an age-review ticket. Tying it to `changes === 1` made it
  // one-shot: upgradeParentContactName swallows its errors and the handler
  // answers 200 regardless, so Zendesk never redelivers, and the next reply
  // returns early because the case has already advanced. A single transient
  // Zendesk blip therefore left the Requester column showing a bare email
  // permanently, with no path back -- and that column is the readable-queue
  // payoff the staging exists to unlock. Renaming on every delivery is
  // idempotent, still gated on resolveVerifiedParentContact, and self-heals.
  let advanced: AgeReviewCase | null = null;
  let notAdvanceable = false;
  let target: AgeReviewCase | null = activeCase;
  for (let attempt = 0; attempt < 2 && target; attempt++) {
    const allowed = VALID_TRANSITIONS[target.state as AgeReviewState];
    if (!allowed?.includes('submitted_for_review')) {
      notAdvanceable = true;
      break;
    }

    const now = new Date();
    const deadline = target.deadline_at ? new Date(target.deadline_at) : null;
    const remainingDays = target.clock_paused
      ? target.remaining_days_when_paused
      : deadline
        ? Math.max(0, (deadline.getTime() - now.getTime()) / (24 * 60 * 60 * 1000))
        : DEADLINE_DAYS;

    // This path advances an already-restricted case to moderator review, so it
    // intentionally leaves Keycast state unchanged.
    const result = await env.DB.prepare(`
      UPDATE age_review_cases
      SET state = 'submitted_for_review',
          clock_paused = 1, appeal_pause_from = NULL,
          clock_paused_at = ?,
          remaining_days_when_paused = ?,
          updated_at = datetime('now'),
          version = version + 1
      WHERE id = ? AND version = ?
    `).bind(now.toISOString(), remainingDays, target.id, target.version).run();

    if (result.meta?.changes === 1) {
      console.log('[age-review] Parent reply advanced case to submitted_for_review (clock paused)');
      advanced = target;
      break;
    }

    // CAS miss: the row changed between our read and this write. Re-read and retry.
    target = await env.DB.prepare('SELECT * FROM age_review_cases WHERE id = ?')
      .bind(activeCase.id).first<AgeReviewCase>();
  }

  // Every exit below goes through this. The identity fields it reads are written
  // at case creation and never change, so activeCase is as good a source as the
  // re-read row. Still best-effort: it must not change what the webhook reports.
  await upgradeParentContactName(ticketId, activeCase, env);

  if (advanced) {
    return json({ success: true, case_id: advanced.id, new_state: 'submitted_for_review' }, 200, corsHeaders);
  }
  if (notAdvanceable) {
    return json({ success: true, message: 'Case not in a state that can advance to submitted_for_review' }, 200, corsHeaders);
  }

  console.log('[age-review] Parent reply did not advance case because it changed concurrently');
  return json({ success: true, case_id: activeCase.id, message: 'Case changed concurrently; not advanced' }, 200, corsHeaders);
}

// ---------------------------------------------------------------------------
// Cron: deadline checker + Slack alerts
// ---------------------------------------------------------------------------

// How many expired under-13 cases one deadline tick closes (checkAgeReviewDeadlines).
const AUTO_CLOSE_BATCH_LIMIT = 10;

// The note the expiry cron's close writes. One constant, so the close and the
// re-read after a close that threw (cronCloseOutcome) cannot drift apart.
const AUTO_CLOSE_NOTE = 'Auto-closed: deadline expired with no response';

// A close that threw may still have committed. Re-reads the case once:
//   landed: the cron's own close is what landed, i.e. denied_closed at the
//     version after the one it read, with the cron's note. A moderator's own
//     deny also writes denied_closed at that version, under the same notes key
//     (ageReviewNotesJobId(id, version + 1, 'denied_closed')), so the note is
//     what tells the two apart. Known limit: an overlapping tick's close of the
//     same case writes the same note at the same version, so it matches too;
//     its bans and delete are idempotent.
//   restricted: the case still reads restricted, so the next tick retries it.
//   changed: anything else (another close, or the row is gone).
//   unreadable: the re-read itself failed.
async function cronCloseOutcome(
  db: D1Database, row: AgeReviewCase,
): Promise<'landed' | 'restricted' | 'changed' | 'unreadable'> {
  let now: { state: string; version: number; resolution_note: string | null } | null;
  try {
    now = await db.prepare('SELECT state, version, resolution_note FROM age_review_cases WHERE id = ?')
      .bind(row.id).first<{ state: string; version: number; resolution_note: string | null }>();
  } catch (error) {
    console.error('[age-review] Could not re-read an expired case after its close threw:', error);
    return 'unreadable';
  }
  if (now?.state === 'denied_closed' && now.version === row.version + 1 && now.resolution_note === AUTO_CLOSE_NOTE) return 'landed';
  if (now && isAccountRestrictedAgeReviewState(now.state as AgeReviewState)) return 'restricted';
  return 'changed';
}

export async function checkAgeReviewDeadlines(
  env: AgeReviewEnv,
  // Tells an account closed at its deadline that it is banned (age-review-notice.ts).
  sendCaseNotice?: SendCaseNotice,
  // The cron's waitUntil. Given one, the banned messages are handed to it and
  // this returns without waiting for them; without one, it waits for them last.
  keepAlive?: (pending: Promise<unknown>) => void,
): Promise<void> {
  if (!env.DB) return;

  // Alert on cases approaching deadline (within 2 days), skip if alerted in last 12h.
  // Note the deliberate asymmetry: this alert window covers ALL non-terminal cases,
  // whereas auto-close (below) only fires for the restricted set. An expired case in
  // a non-restricted state would therefore be neither auto-closed nor in this window
  // (its deadline is in the past) -- the expired-needs-action alert further down closes
  // that blind spot so such cases still reach a moderator.
  const approaching = await env.DB.prepare(`
    SELECT * FROM age_review_cases
    WHERE state NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})
      AND clock_paused = 0
      AND appeal_deadline_at IS NULL
      AND deadline_at IS NOT NULL
      AND datetime(deadline_at) < datetime('now', '+2 days')
      AND datetime(deadline_at) > datetime('now')
      AND (last_alerted_at IS NULL OR last_alerted_at < datetime('now', '-12 hours'))
    ORDER BY deadline_at ASC
  `).bind(...TERMINAL_STATES).all<AgeReviewCase>();

  if (approaching.results.length > 0 && env.SLACK_WEBHOOK_URL) {
    const sent = await sendSlackAlert(env.SLACK_WEBHOOK_URL, 'approaching', approaching.results);
    if (sent) {
      for (const row of approaching.results) {
        await env.DB.prepare(
          `UPDATE age_review_cases SET last_alerted_at = datetime('now') WHERE id = ? AND version = ?
            AND datetime(deadline_at) > datetime('now')`
        ).bind(row.id, row.version).run();
      }
    }
  }

  // Expired restricted cases. Only an under-13 case is closed and banned here
  // (see below); every other expired case goes to a moderator instead.
  // Only cases the moderator actually RESTRICTED and that are
  // still awaiting a user/parent response. This deliberately excludes
  // open_reported / under_moderator_review (never restricted -- a single
  // unsolicited report must not auto-ban an account no human confirmed) and
  // submitted_for_review (the user already responded) and needs_follow_up (a
  // moderator must act, including on a case the pass below moved there at
  // expiry); the clock must not auto-deny them.
  // compare via datetime() so the ISO-8601 (`...T...Z`) deadline_at is
  // parsed rather than lexically compared against datetime('now') (space form),
  // which otherwise delays expiry until the next UTC midnight.
  const expired = await env.DB.prepare(`
    SELECT * FROM age_review_cases
    WHERE state IN (${ACCOUNT_RESTRICTED_AGE_REVIEW_STATES.map(() => '?').join(',')})
      AND clock_paused = 0
      AND appeal_deadline_at IS NULL
      AND deadline_at IS NOT NULL
      AND datetime(deadline_at) < datetime('now')
    ORDER BY julianday(deadline_at), id
  `).bind(...ACCOUNT_RESTRICTED_AGE_REVIEW_STATES).all<AgeReviewCase>();

  // An open appeal always wins, even if another writer reset clock_paused.
  // Marking also bumps version, so both CAS writes below skip a case appealed
  // after selection. Of the rest, only under-13 expires automatically.
  const autoClosing: AgeReviewCase[] = [];
  for (const row of expired.results) {
    if (row.suspected_age_band === 'under_13') {
      if (autoClosing.length < AUTO_CLOSE_BATCH_LIMIT) autoClosing.push(row);
      continue;
    }
    try {
      const moved = await env.DB.prepare(`
        UPDATE age_review_cases
        SET state = 'needs_follow_up', last_alerted_at = NULL,
            updated_at = datetime('now'), version = version + 1
        WHERE id = ?1 AND version = ?2
      `).bind(row.id, row.version).run();
      console.log(moved.meta?.changes === 1
        ? '[age-review] Expired case sent to a moderator for review'
        : '[age-review] Skipped expired case modified concurrently');
    } catch (error) {
      // The case stays restricted, so the next tick tries again.
      console.error('[age-review] Failed to send an expired case to a moderator; the next tick retries it:', error);
    }
  }

  // Two passes: every expired case is closed and banned first, and only then
  // auto-deleted (see the second pass for why).
  const closedRows: AgeReviewCase[] = [];
  // Accounts to tell they were banned, sent after the auto-deletes (below).
  const bannedToTell: string[] = [];
  // Whether to keep a pending auto-delete line for each case closed below
  // (keepAutoDeletePending). Read once for the tick; if it cannot be read, no
  // line is kept, and the second pass reads the config again for each case.
  let keepPending = false;
  if (autoClosing.length > 0) {
    try {
      keepPending = (await getAgeReviewConfig(env.DB)).auto_delete_on_deny;
    } catch (error) {
      console.error('[age-review] Could not read the age-review config; no pending auto-delete lines this tick:', error);
    }
  }
  for (const row of autoClosing) {
    // CAS on the version we read so the cron doesn't auto-close (and then
    // ban/delete) a case a moderator is concurrently acting on. If the row
    // changed since the SELECT above, skip it -- the moderator's action wins and
    // the next tick re-evaluates. This prevents the cron from clobbering a
    // just-cleared case or double-firing enforcement.
    // A close that throws normally leaves the case restricted, so the next
    // tick retries it. It must not end the tick: the cases closed before it in
    // this pass are already denied_closed, so their auto-deletes run only in
    // the second pass below, and no later tick picks them up again. A write
    // can fail after it committed, so the case is re-read once and carried on
    // as closed if the cron's close landed (cronCloseOutcome). Residual: if
    // the re-read fails too and the close had committed, the case is closed
    // but gets no bans or delete from this or any later tick; the log says so.
    // Whether this tick's own compare-and-swap is known to have closed the case.
    // A close recovered through cronCloseOutcome may be an overlapping tick's,
    // which sends its own banned message, so it sends none: a missed message
    // rather than a second one.
    let ownClose = true;
    try {
      const closeResult = await env.DB.prepare(`
        UPDATE age_review_cases
        SET state = 'denied_closed', resolution_note = ?3,
            closed_at = COALESCE(closed_at, datetime('now')), claim_link_url = NULL,
            updated_at = datetime('now'), version = version + 1
        WHERE id = ?1 AND version = ?2
      `).bind(row.id, row.version, AUTO_CLOSE_NOTE).run();
      if (closeResult.meta?.changes !== 1) {
        console.log('[age-review] Skipped expired case modified concurrently');
        continue;
      }
    } catch (error) {
      const outcome = await cronCloseOutcome(env.DB, row);
      if (outcome === 'restricted') {
        console.error('[age-review] Failed to auto-close expired case; the next tick retries it:', error);
        continue;
      }
      if (outcome === 'changed') {
        console.error('[age-review] Close threw and the case has since changed; skipped:', error);
        continue;
      }
      if (outcome === 'unreadable') {
        console.error('[age-review] Close threw and could not be re-read; if it committed, this case gets no bans or delete:', error);
        continue;
      }
      console.log('[age-review] Close threw but had committed; continuing as closed');
      ownClose = false;
    }
    console.log('[age-review] Auto-closed expired case');
    // Before the bans: from here on the case is closed, and only the second
    // pass deletes its files. row.version + 1 is the version the close wrote.
    if (keepPending) await keepAutoDeletePending(env, row.id, row.pubkey, row.version + 1);
    try {
      await syncAgeReviewTicketResolution(row.id, 'denied_closed', AUTO_CLOSE_NOTE, env);
    } catch (error) {
      console.error('[age-review] Failed to sync Zendesk for auto-closed case:', error);
    }

    try {
      const banResult = await banUser(row.pubkey, 'age_review_expired', env);
      if (banResult.success) {
        console.log('[age-review] Keycast ban sent for expired case');
      } else if (banResult.notFound) {
        console.log('[age-review] Keycast ban not applicable for expired case: no keycast account');
      } else {
        console.error(`[age-review] Keycast ban failed for expired case: ${banResult.error}`);
      }
    } catch (error) {
      console.error('[age-review] Keycast ban failed for expired case:', error);
    }

    // Commit the durable classification clear first. That creates a projection
    // job which this tick (or a later tick after an outage) converges in Keycast.
    const durableClear = await clearSubject(env.DB, row.pubkey, undefined, 'age_review_expired', undefined, row.id);
    if (!durableClear.success) {
      console.error(`[age-review] Protected subject clear failed for expired case: ${durableClear.error}`);
    } else if (durableClear.keptActive) {
      console.info('[age-review] Expired case left protection on: a newer approval owns the subject');
    } else {
      try {
        const projectionPubkey = durableClear.projectionPubkey ?? row.pubkey;
        const clearResult = await clearVerifiedMinor(projectionPubkey, undefined, 'age_review_expired', env);
        // notFound settles the job here too: there is no account to project onto,
        // so leaving it pending only defers the same answer to the cron's retry.
        if (clearResult.success || clearResult.notFound) {
          await markProjectionComplete(env.DB, projectionPubkey, 'cleared');
        } else console.error(`[age-review] Keycast verified_minor clear failed for expired case: ${clearResult.error}`);
        // In doubt on failure too: it may have landed after a racing approval's set.
        await convergeAfterProjection(env.DB, projectionPubkey, 'cleared');
      } catch (error) {
        console.error('[age-review] Keycast verified_minor clear failed for expired case:', error);
      }
    }

    // banpubkey answers ok for an account already on the ban list, such as one
    // Reports banned (and messaged) while the case was open, so as on a
    // moderator's deny, only a ban list read before it tells a new ban.
    const priorBan = sendCaseNotice && ownClose
      ? await noticeRead('Ban-list read', () => readPubkeyBan(row.pubkey, env))
      : null;
    if (priorBan === true) console.log('[age-review] Expired case was already banned; no banned message');
    else if (priorBan === 'unknown') console.error('[age-review] Ban list unreadable before an expired case\'s ban; no banned message');

    // purge the user's events at the relay (one-way) -- the case is closed
    // by deadline, matching the deny outcome. Best-effort; logged on failure.
    // Runs even when a newer approval kept the subject active: as on inline
    // deny, the denial's bans stand and only the protections follow the approval.
    try {
      const relayBan = failUnlessPurgeConfirmed(await banPubkey(row.pubkey, 'age_review_expired', env));
      if (relayBan.success) {
        console.log('[age-review] Relay banpubkey sent for expired case');
      } else {
        console.error(`[age-review] Relay banpubkey failed for expired case: ${relayBan.error}`);
      }
      if (priorBan === false && banApplied(relayBan.success, relayBan.error)) bannedToTell.push(row.pubkey);
    } catch (error) {
      console.error('[age-review] Relay banpubkey failed for expired case:', error);
    }
    closedRows.push(row);
  }

  // The auto-deletes run last, after every expired case's bans in this tick.
  // Each walks its account's files on the media server (#299), so one can spend
  // most of this invocation's subrequests, and no case's bans or minor-flag
  // clear may depend on what a delete leaves. On an account the restrict step
  // suspended, the order costs the delete nothing: the relay already hides a
  // suspended account's events and funnelcake's video list, and the media
  // server's per-uploader list does not depend on the relay. If that suspend
  // had failed, the relay ban hides the account's events from the delete's
  // listing as soon as banpubkey answers, whatever funnelcake's purge mode (its
  // purge runs before that answer, or minutes later when deferred; see #318),
  // so the delete bans none of them itself. No per-event decision rows are
  // written, the Zendesk tickets linked to the events or the account are not
  // resolved, and a report naming only an event no longer reads resolved. The
  // moderator's inline deny already behaves this way.
  // TODO(#319): run this delete as a queued bulk job and recover a lost run.
  for (const row of closedRows) {
    try {
      const config = await getAgeReviewConfig(env.DB!);
      if (config.auto_delete_on_deny) {
        let notes: BulkNote[] = [];
        let failures: string[] = [];
        try {
          ({ notes } = await triggerBulkModerate(row.pubkey, 'delete-all', 'Age review expired -- auto-deleted', env));
          console.log(`[age-review] Auto-deleted content for expired case${notes.length > 0 ? `; ${notes.length} note(s) for a person` : ''}`);
        } catch (error) {
          if (error instanceof BulkLegError) ({ notes, failures } = error);
          throw error;
        } finally {
          // Kept for the case screen, whether the run succeeded or not: no one
          // is shown a cron run's result. row.version + 1 is the version the
          // first pass's close wrote.
          const kept = await keepBulkNotes(env, row.id, row.pubkey, row.version + 1, 'denied_closed', notes, failures);
          // The delete has run and its own lines are kept, so the pending line
          // goes; if they could not be kept, the pending line stays as the only
          // record.
          if (keepPending && kept) await clearAutoDeletePending(env, row.id, row.pubkey, row.version + 1);
        }
      } else if (keepPending) {
        // Turned off since the first pass read it: no delete was meant to run,
        // so the pending line goes. (A read that throws leaves it, and the
        // line's own words still hold.)
        await clearAutoDeletePending(env, row.id, row.pubkey, row.version + 1);
      }
    } catch (error) {
      console.error('[age-review] Auto-delete failed for expired case:', error);
    }
  }

  // The person was told the account would be closed at its deadline; tell them
  // it was. Started after every case's bans and auto-delete, so a message that
  // hangs holds up none of them: a closed case is never picked up again by a
  // later tick. Not awaited here: the retry passes below, and with a keepAlive
  // the cron's later jobs (the timed-suspension lifts among them), run alongside
  // it. Never rejects: a failed message never stops the tick.
  const delivery = sendCaseNotice
    ? deliverDeadlineBanNotices(env, sendCaseNotice, bannedToTell)
    : Promise.resolve();
  keepAlive?.(delivery);

  // A terminal denial is itself the durable retry source if the subject update
  // failed before it could create a projection job.
  let subjectClearRetries: Awaited<ReturnType<typeof pendingSubjectClears>> = [];
  try {
    subjectClearRetries = await pendingSubjectClears(env.DB);
  } catch (error) {
    console.error('[age-review] Failed to load protected-subject clear retries:', error);
  }
  for (const retry of subjectClearRetries) {
    const result = await clearSubject(
      // No moderator: see pendingSubjectClears for why a retry records null.
      env.DB, retry.pubkey, undefined, retry.reason, retry.subjectId, retry.denialCaseId,
    );
    if (!result.success) {
      console.error(`[age-review] Protected-subject clear retry failed: ${result.error}`);
    }
  }

  // A set keycast refused as account_unclaimed is settled, not pending. Re-arm
  // the ones due another try so the pass below sends them (#304).
  try {
    await rearmUnclaimedProjections(env.DB);
  } catch (error) {
    console.error('[age-review] Failed to re-arm protected-minor projections refused as unclaimed:', error);
  }

  // Durable retry boundary for Keycast projection failures after the subject
  // clear commits.
  let projectionJobs: Awaited<ReturnType<typeof pendingProjectionJobs>> = [];
  try {
    projectionJobs = await pendingProjectionJobs(env.DB);
  } catch (error) {
    console.error('[age-review] Failed to load protected-minor projection retries:', error);
  }
  for (const job of projectionJobs) {
    try {
      // A clear for a superseded subject would strip verified_minor from the
      // account's live protected subject; the newer approval owns the flag.
      if (job.superseded) {
        await settleSupersededClear(env.DB, job.subjectId);
        // An earlier attempt at this clear may have failed from our side yet
        // landed in keycast after the new subject's set (a timeout). Re-arm the
        // live subject so the set is re-applied: one extra idempotent PUT.
        await convergeAfterProjection(env.DB, job.pubkey, 'cleared');
        continue;
      }
      const result = job.classification === 'active'
        ? await setVerifiedMinor(job.pubkey, undefined, job.reason as KeycastReason, env)
        : await clearVerifiedMinor(job.pubkey, undefined, job.reason as KeycastReason, env);
      // Settled when a retry on the next tick could change nothing: applied, no
      // keycast account (notFound), or a row keycast refuses to flag (unclaimed).
      // Left pending, those re-call keycast every tick and trip the retention
      // overdue-projection alarm. A refused set is stamped instead, and
      // rearmUnclaimedProjections tries it again later: the refusal lifts once
      // the account is claimed (#304).
      if (result.unclaimed && job.classification === 'active') {
        await markProjectionUnclaimed(env.DB, job.pubkey);
      } else if (result.success || result.notFound || result.unclaimed) {
        await markProjectionComplete(env.DB, job.pubkey, job.classification);
      } else {
        await markProjectionAttempt(env.DB, job.pubkey);
        console.error(`[age-review] Keycast protected-minor projection retry failed: ${result.error}`);
      }
      // A call that landed, or may have (a failure is in doubt, and a racing
      // caller may already have completed this job), can have raced an opposite
      // projection for the same pubkey. A refused (unclaimed) one changed nothing.
      if (!result.unclaimed) {
        await convergeAfterProjection(env.DB, job.pubkey, job.classification);
      }
    } catch (error) {
      try {
        await markProjectionAttempt(env.DB, job.pubkey);
      } catch (markError) {
        console.error('[age-review] Failed to rotate protected-minor projection retry:', markError);
      }
      console.error('[age-review] Keycast protected-minor projection retry failed:', error);
    }
  }

  if (!keepAlive) await delivery;

  if (closedRows.length > 0 && env.SLACK_WEBHOOK_URL) {
    await sendSlackAlert(env.SLACK_WEBHOOK_URL, 'expired', closedRows);
  }

  // Alert on everything still past due after this tick, including restricted
  // cases whose close or move failed. Recheck the live clock here so a
  // concurrent appeal replaces the response deadline with its own deadline.
  if (!env.SLACK_WEBHOOK_URL) return;
  // Lease for a single tick. Only confirmed delivery starts the 12-hour
  // throttle. Another tick can retry if this one stops before dispatch.
  const expiredNeedsAction = await env.DB.prepare(`
    UPDATE age_review_cases SET alert_claimed_at = datetime('now')
    WHERE state NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})
      AND (
        datetime(appeal_deadline_at) <= datetime('now')
        OR (appeal_deadline_at IS NULL AND clock_paused = 0
          AND datetime(deadline_at) < datetime('now'))
      )
      -- A warning before the deadline must not throttle the first overdue alert.
      AND (last_alerted_at IS NULL OR last_alerted_at < datetime('now', '-12 hours')
        OR datetime(last_alerted_at) < datetime(coalesce(appeal_deadline_at, deadline_at)))
      AND (alert_claimed_at IS NULL OR alert_claimed_at <= datetime('now', '-5 minutes'))
    RETURNING *
  `).bind(...TERMINAL_STATES).all<AgeReviewCase & { alert_claimed_at: string }>();

  const claimed = expiredNeedsAction.results;
  if (!claimed.length) return;
  const sent = await sendSlackAlert(env.SLACK_WEBHOOK_URL, 'expired_needs_action', claimed);
  for (const row of claimed) {
    await env.DB.prepare(`UPDATE age_review_cases SET alert_claimed_at = NULL,
      last_alerted_at = CASE WHEN ? THEN datetime('now') ELSE last_alerted_at END
      WHERE id = ? AND alert_claimed_at = ? AND appeal_deadline_at IS ?`)
      .bind(sent ? 1 : 0, row.id, row.alert_claimed_at, row.appeal_deadline_at).run();
  }

}

// Sends ACCOUNT_BANNED to each account the deadline job closed and newly
// banned, one at a time. A moderator can unban a closed case's account before
// its message goes, so each is sent only while the ban list still shows the
// account banned; an unreadable list sends nothing. Each read is bounded
// (noticeRead) and the live sender gives up after TICK_NOTICE_TIMEOUT_MS, so
// the whole run is bounded by the batch (AUTO_CLOSE_BATCH_LIMIT). Never rejects.
async function deliverDeadlineBanNotices(env: AgeReviewEnv, send: SendCaseNotice, pubkeys: string[]): Promise<void> {
  for (const pubkey of pubkeys) {
    try {
      const banned = await noticeRead('Ban-list read', () => readPubkeyBan(pubkey, env));
      if (banned === 'unknown') {
        console.error('[age-review] Ban list unreadable before an expired case\'s banned message; not sent');
        continue;
      }
      if (!banned) {
        console.log('[age-review] Expired case\'s account no longer banned; no banned message');
        continue;
      }
      if (!await send(pubkey, { action: 'ACCOUNT_BANNED' })) {
        console.error('[age-review] Banned message for expired case was not confirmed as sent');
      }
    } catch (error) {
      console.error('[age-review] Banned message for expired case failed:', error);
    }
  }
}

async function sendSlackAlert(
  webhookUrl: string,
  alertType: 'approaching' | 'expired' | 'expired_needs_action',
  cases: AgeReviewCase[],
): Promise<boolean> {
  const emoji = alertType === 'approaching' ? ':warning:' : ':rotating_light:';
  const header = alertType === 'approaching'
    ? `${emoji} ${cases.length} age review case(s) approaching deadline`
    : alertType === 'expired'
      ? `${emoji} ${cases.length} under-13 age review case(s) expired`
      : `${emoji} ${cases.length} age review case(s) past deadline awaiting moderator action`;

  const lines = cases.map(c => {
    const due = c.appeal_deadline_at ?? c.deadline_at;
    const deadline = due ? new Date(due).toISOString().split('T')[0] : 'no deadline';
    return `• ${c.suspected_age_band} — ${c.appeal_deadline_at ? 'appeal ' : ''}deadline: ${deadline} — state: ${c.state}`;
  });

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `${header}\n${lines.join('\n')}` }),
    });
    if (!res.ok) {
      console.error(`[age-review] Slack alert returned ${res.status}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error('[age-review] Failed to send Slack alert:', errorNameOnly(error));
    return false;
  }
}

// Proactive alert for the moderation-status DB-unavailable fail-open (#197).
// Called from index.ts scheduled() once per cron tick when env.DB is absent,
// so the outage isn't silent even though the request path keeps failing open.
export async function sendDbUnavailableAlert(webhookUrl: string, environment: string): Promise<boolean> {
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `:rotating_light: [${environment}] D1 unavailable — age-review moderation-status is failing open (returning unrestricted \`active\`). Investigate the moderation-decisions D1 binding.`,
      }),
    });
    if (!res.ok) {
      console.error(`[age-review] DB-unavailable Slack alert returned ${res.status}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error('[age-review] Failed to send DB-unavailable Slack alert:', errorNameOnly(error));
    return false;
  }
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Bulk action trigger (internal, SYNCHRONOUS)
// ---------------------------------------------------------------------------
// Age-review enforcement runs the bulk action inline and needs the result to set
// the case's enforcement leg status, so it calls runBulkModeration directly
// rather than the async HTTP enqueue path the moderator UI uses. This runs in a
// webhook/cron context (no UI modal to hang), so synchronous is correct here.

// Keeps a transition's bulk failures and notes (see BulkNote) for the case
// screen, which reads them back after a reload (see ageReviewNotesJobId). Not
// part of the transition: awaited, but a failure is logged and nothing else
// changes. At most MAX_NOTES_PER_WRITE rows in one invocation, failures first;
// past that the last row is a failure line saying how many more were not
// saved, so the screen is never silently short. The response still carries
// every one. Returns false only when the rows could not be stored (nothing to
// store, or no DB, is true); callers other than the expiry cron ignore it.
async function keepBulkNotes(
  env: AgeReviewEnv, caseId: string, pubkey: string, version: number, state: string,
  notes: BulkNote[], failures: string[],
): Promise<boolean> {
  if ((notes.length === 0 && failures.length === 0) || !env.DB) return true;
  try {
    let keptFailures = failures;
    let keptNotes = notes;
    const total = failures.length + notes.length;
    if (total > MAX_NOTES_PER_WRITE) {
      const room = MAX_NOTES_PER_WRITE - 1;
      keptFailures = failures.slice(0, room);
      keptNotes = notes.slice(0, room - keptFailures.length);
      const dropped = total - keptFailures.length - keptNotes.length;
      keptFailures = [...keptFailures, notSavedWarning(pubkey, dropped)];
      console.error(`[age-review] kept ${MAX_NOTES_PER_WRITE - 1} of ${total} bulk rows for the case screen`);
    }
    await ensureBulkNotesTable(env.DB);
    await storeBulkNotes(env.DB, ageReviewNotesJobId(caseId, version, state), keptNotes, keptFailures);
    return true;
  } catch (error) {
    console.error('[age-review] could not keep the bulk notes for the case screen:', error);
    return false;
  }
}

// The expiry cron's pending line (see autoDeletePendingWarning): kept for a
// case as soon as the cron closes it, under the key its auto-delete's notes
// use, so its screen says so if the delete does not run or its outcome cannot
// be recorded (the invocation ending first is the usual cause). It does not
// retry anything. Like keepBulkNotes, a failure is logged and nothing
// else changes.
async function keepAutoDeletePending(env: AgeReviewEnv, caseId: string, pubkey: string, version: number): Promise<void> {
  if (!env.DB) return;
  try {
    await ensureBulkNotesTable(env.DB);
    await storeBulkNotes(env.DB, ageReviewNotesJobId(caseId, version, 'denied_closed'), [], [autoDeletePendingWarning(pubkey)]);
  } catch (error) {
    console.error('[age-review] could not keep the pending auto-delete line for the case screen:', error);
  }
}

// Clears that line once the case's auto-delete has run, whatever its outcome,
// and the delete's own lines are kept: a failed delete's failure lines then
// stand as the problem. If they could not be kept, the caller leaves the line
// as the only record. Also cleared when auto-delete was turned off before the
// delete. Exactly that row goes. A failure is logged and nothing else changes.
async function clearAutoDeletePending(env: AgeReviewEnv, caseId: string, pubkey: string, version: number): Promise<void> {
  if (!env.DB) return;
  try {
    await deleteBulkFailure(env.DB, ageReviewNotesJobId(caseId, version, 'denied_closed'), autoDeletePendingWarning(pubkey));
  } catch (error) {
    console.error('[age-review] could not clear the pending auto-delete line:', error);
  }
}

// A failed bulk run, carrying its failure lines (for a run that threw, one
// naming the error) and the notes it still produced.
class BulkLegError extends Error {
  constructor(message: string, readonly notes: BulkNote[], readonly failures: string[]) {
    super(message);
  }
}

// Returns the run's notes for a person (see BulkNote). Throws a BulkLegError on
// a failure, with its failure lines and notes, so the leg reads failed and the
// case screen still shows both. A run that throws before it can report has no
// failure lines of its own, so it gets one naming the error.
async function triggerBulkModerate(
  pubkey: string,
  action: AccountBulkAction,
  reason: string,
  env: AgeReviewEnv,
): Promise<{ notes: BulkNote[] }> {
  let result: Awaited<ReturnType<typeof runBulkModeration>>;
  try {
    result = await runBulkModeration(env, pubkey, action, reason);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BulkLegError(message, [], [bulkLegStoppedWarning(pubkey, message)]);
  }
  const notes = result.notes;
  if (!result.success) {
    const summary = result.failures.slice(0, 3).join('; ');
    throw new BulkLegError(summary || 'Bulk moderate failed', notes, result.failures);
  }
  return { notes };
}

// ---------------------------------------------------------------------------
// Age review configuration (D1)
// ---------------------------------------------------------------------------

interface AgeReviewConfig {
  auto_delete_on_deny: boolean;
}

const DEFAULT_CONFIG: AgeReviewConfig = { auto_delete_on_deny: true };

export async function getAgeReviewConfig(db: D1Database): Promise<AgeReviewConfig> {
  const row = await db.prepare(
    "SELECT value FROM age_review_config WHERE key = 'auto_delete_on_deny'"
  ).first<{ value: string }>();
  return {
    auto_delete_on_deny: row ? row.value === 'true' : DEFAULT_CONFIG.auto_delete_on_deny,
  };
}

export async function updateAgeReviewConfig(
  db: D1Database,
  config: Partial<AgeReviewConfig>,
): Promise<AgeReviewConfig> {
  if (config.auto_delete_on_deny !== undefined) {
    await db.prepare(
      "INSERT INTO age_review_config (key, value) VALUES ('auto_delete_on_deny', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).bind(String(config.auto_delete_on_deny)).run();
  }
  return getAgeReviewConfig(db);
}

// ---------------------------------------------------------------------------
// Greenlight consent funnel
// ---------------------------------------------------------------------------

// One row of the funnel's D1 group-by (state x created_via, with a count).
export interface FunnelRow {
  state: string;
  created_via: string | null;
  c: number;
}

// Pure bucketing of the D1 group-by rows into funnel stages. `cleared` is
// approved (split into new_minor vs restored by created_via); `denied_closed` is
// denied/expired; every other state (the seven non-terminal states, and by
// design any unknown/future state) rolls up to in_progress as "still open".
export function bucketModerationCounts(rows: FunnelRow[]): FunnelModerationCounts {
  const terminal = new Set<string>(TERMINAL_STATES);
  let in_progress = 0;
  let approvedTotal = 0;
  let approvedNewMinor = 0;
  let denied_expired = 0;

  for (const row of rows) {
    const count = row.c ?? 0;
    if (row.state === 'cleared') {
      approvedTotal += count;
      if (row.created_via === 'minor_onboarding') approvedNewMinor += count;
    } else if (row.state === 'denied_closed') {
      denied_expired += count;
    } else if (!terminal.has(row.state)) {
      in_progress += count;
    }
  }

  return {
    in_progress,
    approved: {
      total: approvedTotal,
      restored: approvedTotal - approvedNewMinor,
      new_minor: approvedNewMinor,
    },
    denied_expired,
  };
}

// Count tickets matching a Zendesk Search query via /search/count.json. Takes a
// resolved client config (auth + baseUrl from getZendeskClientConfig) so it does
// not duplicate auth/URL construction. Returns null on any failure so a Zendesk
// hiccup degrades gracefully rather than blocking the moderation half.
export async function fetchZendeskTagCount(
  config: { auth: string; baseUrl: string },
  query: string,
): Promise<number | null> {
  try {
    const url = `${config.baseUrl}/search/count.json?query=${encodeURIComponent(query)}`;
    const response = await fetch(url, { headers: { Authorization: `Basic ${config.auth}` } });
    if (!response.ok) return null;
    const data = await response.json() as { count?: number };
    return typeof data.count === 'number' ? data.count : null;
  } catch {
    return null;
  }
}

// GET /api/age-review/funnel: one D1 group-by for band-accurate moderation
// outcomes, plus Zendesk tag counts for the helpdesk intake stages. The Zendesk
// half is best-effort and nulls out on failure; the D1 half always returns.
export async function handleGetAgeReviewFunnel(
  request: Request,
  env: AgeReviewEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.DB) return json({ success: false, error: 'Database not configured' }, 500, corsHeaders);

  const url = new URL(request.url);
  const bandParam = url.searchParams.get('age_band');
  const ageBand: AgeBand = bandParam && AGE_BANDS.includes(bandParam as AgeBand)
    ? (bandParam as AgeBand)
    : 'age_13_15';

  const rows = await env.DB.prepare(
    'SELECT state, created_via, COUNT(*) AS c FROM age_review_cases WHERE suspected_age_band = ? GROUP BY state, created_via',
  ).bind(ageBand).all<FunnelRow>();
  const moderation = bucketModerationCounts(rows.results ?? []);

  let reports_in: number | null = null;
  let requests_in: number | null = null;
  let video_received: number | null = null;

  try {
    const zendesk = await getZendeskClientConfig(env);
    if (zendesk) {
      [requests_in, video_received, reports_in] = await Promise.all([
        fetchZendeskTagCount(zendesk, FUNNEL_ZENDESK_QUERIES.requests_in),
        fetchZendeskTagCount(zendesk, FUNNEL_ZENDESK_QUERIES.video_received),
        fetchZendeskTagCount(zendesk, FUNNEL_ZENDESK_QUERIES.reports_in),
      ]);
    }
  } catch (error) {
    console.warn('[age-review] Zendesk funnel counts unavailable:', error);
  }

  const payload: AgeReviewFunnelResponse = {
    success: true,
    age_band: ageBand,
    helpdesk: { source: 'zendesk', band_scope: 'all_bands', reports_in, requests_in, video_received },
    moderation: { source: 'd1', band_scope: ageBand, ...moderation },
    generated_at: new Date().toISOString(),
  };
  return json(payload, 200, corsHeaders);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function json(data: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
