import type { SecretStoreSecret } from './nip86';

export interface KeycastEnv {
  KEYCAST_URL?: string;
  KEYCAST_SERVICE_TOKEN?: string | SecretStoreSecret;
}

export interface KeycastResult {
  success: boolean;
  status?: number;
  error?: string;
  /**
   * Keycast has no record of this pubkey: a self-custody account, with no
   * Divine login to act on. Distinct from a failure -- there is nothing here
   * that a retry could fix, and nothing that was left unenforced (issue #191).
   */
  notFound?: boolean;
  /**
   * Keycast refused to flag this row because it has no login credentials
   * (409 account_unclaimed). A retry cannot succeed until the account is claimed.
   */
  unclaimed?: boolean;
  /**
   * Keycast refused a conditional status write because the account is not in the
   * `expected_status` the caller named (409 status_mismatch). Nothing was written.
   */
  conflict?: boolean;
}

export type KeycastReason =
  | 'age_review' | 'age_review_denied' | 'age_review_expired' | 'age_review_approved' | 'moderation';

export const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * True only for keycast's own "no such user" answer. A 404 from a bad route or
 * a gateway is an outage, not a self-custody account, so it must not match:
 * this is the discriminator that keeps not-applicable from swallowing real
 * breakage.
 */
function isKeycastUserNotFound(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  try {
    const data = JSON.parse(trimmed) as Record<string, unknown>;
    const code = typeof data.code === 'string' ? data.code.toLowerCase() : '';
    const error = typeof data.error === 'string' ? data.error.toLowerCase() : '';
    return code === 'user_not_found' || error === 'user_not_found' || error === 'user not found';
  } catch {
    return trimmed.toLowerCase() === 'user not found';
  }
}

/**
 * True only for keycast's refusal to flag a credential-less row (409
 * account_unclaimed). A retry cannot succeed until the account is claimed, so
 * callers must tell it apart from a transient failure; an unrelated 409 must
 * not match.
 */
function isKeycastAccountUnclaimed(text: string): boolean {
  try {
    const data = JSON.parse(text.trim()) as Record<string, unknown>;
    return typeof data.error === 'string' && data.error.startsWith('account_unclaimed');
  } catch {
    return false;
  }
}

/**
 * True only for keycast's conditional-write refusal (409 status_mismatch). Match
 * the JSON error prefix, never a bare 409: account_unclaimed is also a 409 and
 * means something else.
 */
function isKeycastStatusMismatch(text: string): boolean {
  try {
    const data = JSON.parse(text.trim()) as Record<string, unknown>;
    return typeof data.error === 'string' && data.error.startsWith('status_mismatch');
  } catch {
    return false;
  }
}

async function resolveToken(binding: string | SecretStoreSecret | undefined): Promise<string | null> {
  if (!binding) return null;
  const value = typeof binding === 'string' ? binding : await binding.get();
  return value ?? null;
}

async function callKeycast(
  pubkey: string,
  body: { status: string; reason?: KeycastReason; expected_status?: 'suspended'; expected_status_version?: number },
  env: KeycastEnv,
  actor?: string,
  signal?: AbortSignal,
): Promise<KeycastResult> {
  if (!env.KEYCAST_URL || !env.KEYCAST_SERVICE_TOKEN) {
    return { success: false, error: 'not configured' };
  }

  if (!HEX_64.test(pubkey)) {
    return { success: false, error: 'invalid pubkey: must be 64 hex chars' };
  }

  const token = await resolveToken(env.KEYCAST_SERVICE_TOKEN);
  if (!token) {
    return { success: false, error: 'not configured' };
  }

  // Optional moderator attribution: a valid actor makes keycast write a durable
  // admin_audit_events row for the status change (keycast#295 contract /
  // keycast#279). A malformed actor is dropped (keycast 400s on it, which would
  // fail the whole status change) so keycast falls back to log-only. Mirrors
  // clearVerifiedMinor.
  const payload: {
    status: string; reason?: KeycastReason; expected_status?: 'suspended'; expected_status_version?: number; actor?: string;
  } = { ...body };
  if (actor) {
    if (HEX_64.test(actor)) {
      payload.actor = actor;
    } else {
      console.warn(`[keycast] dropping malformed actor for ${body.status}; audit falls back to log-only`);
    }
  }

  try {
    // The caller may have given up during the token lookup; a late write could undo a newer change.
    signal?.throwIfAborted();
    const res = await fetch(`${env.KEYCAST_URL}/api/admin/users/${pubkey}/status`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      ...(signal && { signal }),
    });

    if (!res.ok) {
      const text = await res.text();
      if (res.status === 404 && isKeycastUserNotFound(text)) {
        console.log(`[keycast] ${body.status} not applicable: no keycast account (self-custody)`);
        // `error` stays populated: `notFound` is the discriminator, and callers
        // that only log the error would otherwise print `undefined`.
        return { success: false, status: 404, notFound: true, error: `404: ${text}` };
      }
      if (res.status === 409 && isKeycastStatusMismatch(text)) {
        console.log(`[keycast] ${body.status} not written: account is not in the expected status`);
        return { success: false, status: 409, conflict: true, error: `409: ${text}` };
      }
      console.error(`[keycast] ${body.status} failed: ${res.status}`);
      return { success: false, status: res.status, error: `${res.status}: ${text}` };
    }

    return { success: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[keycast] ${body.status} failed: ${msg}`);
    return { success: false, error: msg };
  }
}

export async function suspendUser(pubkey: string, reason: KeycastReason, env: KeycastEnv, actor?: string): Promise<KeycastResult> {
  return callKeycast(pubkey, { status: 'suspended', reason }, env, actor);
}

/**
 * Set a Keycast account back to `active`. Lifts BOTH `suspended` and `banned`
 * (Keycast uses a single status transition), so this is the restore path for
 * unsuspend AND unban.
 */
export async function unsuspendUser(
  pubkey: string,
  env: KeycastEnv,
  actor?: string,
  opts?: { expectedStatus?: 'suspended'; expectedVersion?: number | null; signal?: AbortSignal },
): Promise<KeycastResult> {
  // Only the timer passes expectedStatus, expectedVersion and signal; moderator
  // lifts stay unconditional and unlimited. expectedVersion is the status_version
  // the timer read: Keycast refuses the write (409) if any status write landed
  // since, including a re-suspend of an already suspended account. A Keycast
  // build without status_version returns none, and the write falls back to the
  // status-only precondition.
  const body: { status: string; expected_status?: 'suspended'; expected_status_version?: number } = { status: 'active' };
  if (opts?.expectedStatus) body.expected_status = opts.expectedStatus;
  if (typeof opts?.expectedVersion === 'number') body.expected_status_version = opts.expectedVersion;
  return callKeycast(pubkey, body, env, actor, opts?.signal);
}

export async function banUser(pubkey: string, reason: KeycastReason, env: KeycastEnv, actor?: string): Promise<KeycastResult> {
  return callKeycast(pubkey, { status: 'banned', reason }, env, actor);
}

/**
 * PUT sets and DELETE clears keycast's verified_minor flag. The two calls share
 * every rule -- pubkey guard, actor drop, query string, and how a refusal is
 * classified -- so they share this body.
 */
async function callVerifiedMinor(
  method: 'PUT' | 'DELETE',
  pubkey: string,
  actor: string | undefined,
  reason: KeycastReason | undefined,
  env: KeycastEnv,
): Promise<KeycastResult> {
  const verb = method === 'PUT' ? 'set' : 'clear';
  if (!env.KEYCAST_URL || !env.KEYCAST_SERVICE_TOKEN) {
    return { success: false, error: 'not configured' };
  }
  if (!HEX_64.test(pubkey)) {
    return { success: false, error: 'invalid pubkey: must be 64 hex chars' };
  }
  const token = await resolveToken(env.KEYCAST_SERVICE_TOKEN);
  if (!token) {
    return { success: false, error: 'not configured' };
  }

  const params = new URLSearchParams();
  if (actor) {
    if (HEX_64.test(actor)) {
      params.set('actor', actor);
    } else {
      console.warn(`[keycast] dropping malformed actor for verified_minor ${verb}; audit falls back to log-only`);
    }
  }
  if (reason) {
    params.set('reason', reason);
  }
  const qs = params.size > 0 ? `?${params.toString()}` : '';

  try {
    const res = await fetch(`${env.KEYCAST_URL}/api/admin/users/${pubkey}/verified-minor${qs}`, {
      method,
      headers: { 'Authorization': `Bearer ${token}` },
    });
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 404 && isKeycastUserNotFound(text)) {
        console.info(`[keycast] verified_minor ${verb} not applicable: no keycast account (self-custody)`);
        return { success: false, status: 404, notFound: true, error: `404: ${text}` };
      }
      if (res.status === 409 && isKeycastAccountUnclaimed(text)) {
        console.error(`[keycast] verified_minor ${verb} refused: account has no login credentials`);
        return { success: false, status: 409, unclaimed: true, error: `409: ${text}` };
      }
      console.error(`[keycast] verified_minor ${verb} failed: ${res.status}`);
      return { success: false, status: res.status, error: `${res.status}: ${text}` };
    }
    return { success: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[keycast] verified_minor ${verb} failed: ${msg}`);
    return { success: false, error: msg };
  }
}

/**
 * Clear a Keycast account's verified_minor flag (protected-minor revocation,
 * issue #147; endpoint from keycast#265). Composes with the status calls —
 * the status outcome stays the caller's decision, this only lifts the flag.
 * Keycast's clear is an idempotent success no-op on never-minor /
 * already-cleared accounts and only writes a durable admin_audit_events row
 * on a real transition, so callers invoke it unconditionally on revoke/deny
 * without a pre-read. `actor` (moderator hex pubkey) and `reason` feed that
 * audit row; a malformed actor is dropped (keycast 400s on it, which would
 * fail the whole clear) so keycast falls back to log-only. Only the
 * revoke-direction reasons are valid here (age_review_denied / _expired);
 * `cleared` is deliberately not a clear trigger (see age-review.ts).
 */
export async function clearVerifiedMinor(
  pubkey: string,
  actor: string | undefined,
  reason: KeycastReason | undefined,
  env: KeycastEnv,
): Promise<KeycastResult> {
  return callVerifiedMinor('DELETE', pubkey, actor, reason, env);
}

/**
 * Confer verified_minor on an existing keycast account (age-review approval,
 * #192). Requires keycast's PUT route; a keycast without it answers a bare 404,
 * which is a failure the projection cron retries, never notFound.
 */
export async function setVerifiedMinor(
  pubkey: string,
  actor: string | undefined,
  reason: KeycastReason | undefined,
  env: KeycastEnv,
): Promise<KeycastResult> {
  return callVerifiedMinor('PUT', pubkey, actor, reason, env);
}

export interface UserStatusResult {
  success: boolean;
  pubkey?: string;
  status?: string;
  suspended_reason?: string;
  suspended_at?: string;
  verified_minor?: boolean;
  verified_minor_at?: string;
  /** Absent until Keycast ships the field; only an explicit boolean is carried. */
  email_unconfirmed?: boolean;
  /**
   * Counter Keycast bumps on every status write. Absent on Keycast builds without
   * it; only a safe integer is carried, so a malformed value reads as absent.
   */
  status_version?: number;
  notFound?: boolean;
  error?: string;
}

// No timeout by default. ReportWatcher's approved-minor fallback reads any failed
// lookup as "not an approved minor", so a timeout there could open a deadline case
// on a protected minor; it waits for an answer. Its retry path passes its own
// limit and treats running past it as no answer at all (reported-age-review.ts).
// Display callers, which can say "unavailable", pass a timeout.
export async function getUserStatus(
  pubkey: string,
  env: KeycastEnv,
  options: { timeoutMs?: number; requireMinorClassification?: boolean; signal?: AbortSignal } = {},
): Promise<UserStatusResult> {
  if (!env.KEYCAST_URL || !env.KEYCAST_SERVICE_TOKEN) {
    return { success: false, error: 'not configured' };
  }
  if (!HEX_64.test(pubkey)) {
    return { success: false, error: 'invalid pubkey: must be 64 hex chars' };
  }
  const token = await resolveToken(env.KEYCAST_SERVICE_TOKEN);
  if (!token) {
    return { success: false, error: 'not configured' };
  }
  try {
    options.signal?.throwIfAborted();
    const signal = options.timeoutMs !== undefined
      ? AbortSignal.timeout(options.timeoutMs)
      : options.signal;
    const res = await fetch(`${env.KEYCAST_URL}/api/admin/users/${pubkey}/status`, {
      headers: { 'Authorization': `Bearer ${token}` },
      ...(signal ? { signal: options.signal && signal !== options.signal
        ? AbortSignal.any([signal, options.signal]) : signal } : {}),
    });
    if (!res.ok) {
      const text = await res.text();
      // Keycast's user-not-found response is "not a keycast user"
      // (self-custody). Other 404s can be route/config errors and must stay
      // unavailable so the UI keeps the safety label.
      if (res.status === 404 && isKeycastUserNotFound(text)) {
        return { success: false, notFound: true };
      }
      if (res.status === 404) {
        console.warn('Keycast status endpoint returned an unrecognized 404 body', {
          body: text.slice(0, 200),
        });
      }
      return { success: false, error: `${res.status}: ${text}` };
    }
    const data = await res.json() as Record<string, unknown>;
    if (options.requireMinorClassification &&
      (data.pubkey !== pubkey || typeof data.verified_minor !== 'boolean')) {
      return { success: false, error: 'invalid classification response' };
    }
    return {
      success: true,
      pubkey: typeof data.pubkey === 'string' ? data.pubkey : undefined,
      status: typeof data.status === 'string' ? data.status : undefined,
      suspended_reason: typeof data.suspended_reason === 'string' ? data.suspended_reason : undefined,
      suspended_at: typeof data.suspended_at === 'string' ? data.suspended_at : undefined,
      verified_minor: data.verified_minor === true,
      verified_minor_at: typeof data.verified_minor_at === 'string' ? data.verified_minor_at : undefined,
      email_unconfirmed: typeof data.email_unconfirmed === 'boolean' ? data.email_unconfirmed : undefined,
      ...(Number.isSafeInteger(data.status_version) ? { status_version: data.status_version as number } : {}),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      console.warn(options.timeoutMs !== undefined
        ? `[keycast] status lookup timed out after ${options.timeoutMs}ms`
        : '[keycast] status lookup timed out at the caller\'s deadline');
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: msg };
  }
}

export interface CreateMinorAccountResult {
  success: boolean;
  pubkey?: string;
  claim_url?: string | null;
  expires_at?: string;
  account_state?: 'unclaimed' | 'claimed';
  replayed?: boolean;
  /**
   * Keycast created this account just now. Its provisioning-operation path
   * answers 201 with replayed:false only for a fresh create (claim_response
   * derives the status from replayed); a replay, an existing unclaimed
   * username, a claimed or a deleted account all come back 200 with
   * replayed:true. Both signals must agree, so a contradiction or a missing
   * field reads as "already existed": the caller refuses that on a new
   * operation, the safe side when the alternative is handing out another
   * account's claim link. PR #430.
   */
  created?: boolean;
  error?: string;
}

export async function createMinorAccount(
  username: string,
  displayName: string | undefined,
  env: KeycastEnv,
  provisioningOperationId?: string,
): Promise<CreateMinorAccountResult> {
  if (!env.KEYCAST_URL || !env.KEYCAST_SERVICE_TOKEN) {
    return { success: false, error: 'not configured' };
  }
  const token = await resolveToken(env.KEYCAST_SERVICE_TOKEN);
  if (!token) {
    return { success: false, error: 'not configured' };
  }
  try {
    const body: Record<string, string> = { username };
    if (displayName !== undefined) body.display_name = displayName;
    if (provisioningOperationId !== undefined) body.provisioning_operation_id = provisioningOperationId;

    const res = await fetch(`${env.KEYCAST_URL}/api/admin/create-minor-account`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      console.error(`[keycast] create-minor-account failed: ${res.status}`);
      return { success: false, error: `${res.status}: ${text}` };
    }
    const data = await res.json() as Record<string, unknown>;
    return {
      success: true,
      pubkey: typeof data.pubkey === 'string' ? data.pubkey : undefined,
      claim_url: typeof data.claim_url === 'string' ? data.claim_url : data.claim_url === null ? null : undefined,
      expires_at: typeof data.expires_at === 'string' ? data.expires_at : undefined,
      account_state: data.account_state === 'claimed' ? 'claimed' : data.account_state === 'unclaimed' ? 'unclaimed' : undefined,
      replayed: data.replayed === true,
      created: res.status === 201 && data.replayed === false,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[keycast] create-minor-account failed: ${msg}`);
    return { success: false, error: msg };
  }
}
