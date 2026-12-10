// ABOUTME: Test-only fake for the services an account-state change talks to: the relay's
// ABOUTME: NIP-86 management API, Keycast's user-status route, and moderation-service notify and preview.
import { vi } from 'vitest';
import { RELAY_NOT_SUSPENDED, RELAY_SUSPENSION_CHANGED } from '../nip86';
import { parseRelayTime } from '../timed-suspensions';

export interface ManagementState {
  // Relay ban list, by pubkey exactly as sent.
  banned: Set<string>;
  // Relay suspended list: pubkey -> reason (null when none was given) and the
  // `suspended_at` string the relay lists for the entry.
  suspended: Map<string, SuspendedRow>;
  // Keycast account status by pubkey. A pubkey not in the map has no Keycast
  // account (self-custody), and Keycast answers user_not_found for it.
  keycast: Map<string, string>;
  // Make one service fail. Keys are NIP-86 method names (answered with an RPC
  // error), or 'keycast_get', 'keycast_put', 'notify' (answered with a 500).
  fail?: Partial<Record<string, true>>;
  // Runs before the relay answers this NIP-86 method: a concurrent change
  // (a timer claim) landing while the relay call is in flight.
  before?: Partial<Record<string, () => Promise<void>>>;
  // The pubkey the moderator login check (`/api/nostr`) answers with.
  moderator?: string;
  // An older relay that does not know the conditional lift: it answers
  // `Unknown method: unsuspendpubkeyif`.
  legacyRelay?: boolean;
  // An older Keycast that ignores `expected_status` on the status write.
  legacyKeycast?: boolean;
  // Keycast's status_version by pubkey. When set, the status read returns it, every applied
  // status write bumps it (a same-status write included), and a write whose
  // `expected_status_version` differs answers 409. Unset: a Keycast build without the field.
  keycastVersions?: Map<string, number>;
  // Awaited after a status write is recorded and before its preconditions are checked, so a held
  // write is judged against the state when it is released (a slow write landing late).
  holdKeycastPut?: (body: { status: string; expected_status?: string; expected_status_version?: number }) => Promise<void>;
  // What moderation-service answers to a notify. Defaults to a sent DM.
  notifyAnswer?: { dm_sent: boolean };
  // A moderation-service that predates the suspension reason and note: it ignores `suspension`,
  // so it refuses a withdrawn end on ACCOUNT_SUSPENDED.
  legacyNotify?: boolean;
  // What moderation-service answers to a message preview. Defaults to { text: 'PREVIEW' }.
  previewAnswer?: unknown;
  // A moderation-service that predates the preview route: like any unknown path there, it
  // answers 200 with a plain-text banner.
  legacyPreview?: boolean;
}

export interface SuspendedRow { reason: string | null; suspendedAt: string }

const DEFAULT_SUSPENDED_AT = '2026-11-30T12:00:00.000Z';

/** A suspended-list row for a literal `suspended: new Map([[pk, suspension(...)]])`. */
export function suspension(reason: string | null, suspendedAt: string = DEFAULT_SUSPENDED_AT): SuspendedRow {
  return { reason, suspendedAt };
}

/** Put a pubkey on the fake relay's suspended list. */
export function suspendIn(state: ManagementState, pubkey: string, reason: string | null, suspendedAt?: string): void {
  state.suspended.set(pubkey, suspension(reason, suspendedAt));
}

export interface RpcCall { method: string; params: unknown[] }
export interface KeycastPut { pubkey: string; status: string; actor?: string; expected_status?: string }
export type NotifyBody = { recipientPubkey: string; action: string; reason: string; endsAt?: string } & Record<string, unknown>;

export function emptyManagementState(): ManagementState {
  return { banned: new Set(), suspended: new Map(), keycast: new Map() };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

// Spies on global fetch and answers by URL. Anything it does not recognise gets a
// 404, so no request can leave the test.
export function managementFake(state: ManagementState) {
  const rpcCalls: RpcCall[] = [];
  const keycastPuts: KeycastPut[] = [];
  // Each status write's body as sent, for what keycastPuts leaves out.
  const keycastBodies: string[] = [];
  const keycastGets: string[] = [];
  const notifies: NotifyBody[] = [];
  const previews: Record<string, unknown>[] = [];
  const alerts: string[] = [];

  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);

    if (url.pathname === '/api/v1/notify/preview') {
      previews.push(await req.json() as Record<string, unknown>);
      if (state.legacyPreview) return new Response('Divine moderation service', { status: 200, headers: { 'Content-Type': 'text/plain' } });
      return json(state.previewAnswer ?? { text: 'PREVIEW' });
    }

    if (url.pathname === '/api/v1/notify') {
      const body = await req.json() as NotifyBody;
      notifies.push(body);
      if (state.fail?.notify) return new Response('notify failed', { status: 500 });
      const suspension = state.legacyNotify ? undefined : body.suspension as Record<string, unknown> | null | undefined;
      // moderation-service's own refusals, so a request it would not accept does not pass here.
      if (suspension !== undefined && (suspension === null || body.action !== 'ACCOUNT_SUSPENDED'
        || ('length' in suspension) !== ('endsAt' in body))) {
        return json({ error: 'bad suspension' }, 400);
      }
      if (body.endDateWithdrawn && body.action !== 'ACCOUNT_SUSPENSION_CHANGED' && !suspension) {
        return json({ error: 'endDateWithdrawn is only valid for ACCOUNT_SUSPENSION_CHANGED' }, 400);
      }
      return json({ success: true, ...(suspension && { suspension_message: true }), ...(state.notifyAnswer ?? { dm_sent: true }) });
    }

    if (url.pathname === '/api/nostr') {
      return state.moderator ? json({ result: state.moderator }) : new Response('unauthorized', { status: 401 });
    }

    // Slack incoming-webhook path.
    if (url.pathname.startsWith('/services/')) {
      alerts.push((await req.json() as { text: string }).text);
      return new Response('ok', { status: 200 });
    }

    const status = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/status$/);
    if (status) {
      const pubkey = status[1];
      if (req.method === 'GET') {
        keycastGets.push(pubkey);
        if (state.fail?.keycast_get) return new Response('keycast down', { status: 500 });
        const current = state.keycast.get(pubkey);
        if (current === undefined) return json({ error: 'user not found' }, 404);
        const version = state.keycastVersions?.get(pubkey);
        return json({ pubkey, status: current, ...(version !== undefined && { status_version: version }) });
      }
      const raw = await req.text();
      keycastBodies.push(raw);
      const body = JSON.parse(raw) as { status: string; actor?: string; expected_status?: string; expected_status_version?: number };
      keycastPuts.push({
        pubkey, status: body.status,
        ...(body.actor && { actor: body.actor }),
        ...(body.expected_status && { expected_status: body.expected_status }),
      });
      await state.holdKeycastPut?.(body);
      if (state.fail?.keycast_put) return new Response('keycast down', { status: 500 });
      if (!state.keycast.has(pubkey)) return json({ error: 'user not found' }, 404);
      if (body.expected_status && !state.legacyKeycast && state.keycast.get(pubkey) !== body.expected_status) {
        return json({ error: 'status_mismatch: account status is not the expected_status' }, 409);
      }
      const versions = state.keycastVersions;
      if (versions && body.expected_status_version !== undefined && versions.get(pubkey) !== body.expected_status_version) {
        return json({ error: 'status_mismatch: expected_status or expected_status_version does not match the account' }, 409);
      }
      state.keycast.set(pubkey, body.status);
      if (versions) versions.set(pubkey, (versions.get(pubkey) ?? 0) + 1);
      return new Response('', { status: 200 });
    }

    if (req.headers.get('Content-Type') === 'application/nostr+json+rpc') {
      const { method, params = [] } = await req.json() as { method: string; params?: unknown[] };
      rpcCalls.push({ method, params });
      await state.before?.[method]?.();
      if (state.fail?.[method]) return json({ error: `${method} refused` });
      const pubkey = String(params[0] ?? '');
      switch (method) {
        case 'banpubkey': state.banned.add(pubkey); return json({ result: true });
        case 'unbanpubkey': state.banned.delete(pubkey); return json({ result: true });
        case 'suspendpubkey':
          state.suspended.set(pubkey, {
            reason: params[1] === undefined ? null : String(params[1]),
            suspendedAt: new Date().toISOString(),
          });
          return json({ result: true });
        case 'unsuspendpubkey': state.suspended.delete(pubkey); return json({ result: true });
        case 'unsuspendpubkeyif': {
          if (state.legacyRelay) return json({ error: 'Unknown method: unsuspendpubkeyif' });
          // The newer-only contract funnelcake PR #1662 is to bring (still in review: until it
          // lands the real relay answers "changed" for any difference). The expected value is
          // parsed strictly before the row is read, as the relay's parse_expected_suspended_at
          // does (parseRelayTime: RFC 3339, real fields, nothing finer than a millisecond). Then,
          // as times: a stored suspension newer than it is "Suspension changed", an older one a
          // retryable error that writes nothing (a delete still replicating, or a value never
          // suspended at), the same time lifts, and a stored value that is not a time is an
          // error. Only the "changed" and "not suspended" texts are matched by Relay Manager; the
          // others follow the relay's wording closely. The fake shares parseRelayTime with the code
          // under test, so it cannot catch a regression in that parser on its own: the explicit
          // refusal cases in timed-suspensions-io.test.ts and the parser's unit tests do.
          const expected = parseRelayTime(String(params[1]));
          if (expected === null) return json({ error: `invalid expected suspended_at ${JSON.stringify(params[1])}` });
          const row = state.suspended.get(pubkey);
          if (!row) return json({ error: RELAY_NOT_SUSPENDED });
          const stored = parseRelayTime(row.suspendedAt);
          if (stored === null) {
            return json({ error: `Failed to unsuspend pubkey: stored suspended_at ${JSON.stringify(row.suspendedAt)} is not a time` });
          }
          if (stored > expected) return json({ error: RELAY_SUSPENSION_CHANGED });
          if (stored < expected) {
            return json({ error: `Failed to unsuspend pubkey: the newest stored suspension (${row.suspendedAt}) `
              + 'is older than the expected one; nothing was written, retry' });
          }
          state.suspended.delete(pubkey);
          return json({ result: true });
        }
        case 'listbannedpubkeys': return json({ result: [...state.banned].map(pk => ({ pubkey: pk })) });
        case 'listsuspendedpubkeys':
          return json({ result: [...state.suspended].map(([pk, row]) => ({
            pubkey: pk,
            ...(row.reason !== null && { reason: row.reason }),
            suspended_at: row.suspendedAt,
          })) });
        default: return json({ result: true });
      }
    }

    return new Response('not found', { status: 404 });
  }) as typeof fetch);

  // Calls that change account state on the relay (reads excluded).
  const relayWrites = () => rpcCalls.filter(c => !c.method.startsWith('list'));

  return { spy, state, rpcCalls, relayWrites, keycastPuts, keycastBodies, keycastGets, notifies, previews, alerts };
}
