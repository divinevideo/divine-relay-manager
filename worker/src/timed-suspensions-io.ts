// ABOUTME: The live SuspensionIo: fresh relay ban/suspension reads, Keycast status and status
// ABOUTME: changes, the age-review case check, and the Slack alert, over the worker's real env; plus the
// ABOUTME: tick's version of it, with time limits on the restored message and the Keycast write.
import type { AgeReviewEnv } from './age-review';
import { getActiveAgeReviewCase } from './age-review-lookup';
import { errorNameOnly } from './error-name';
import { getUserStatus, suspendUser, unsuspendUser } from './keycast-client';
import { RELAY_NOT_SUSPENDED, RELAY_SUSPENSION_CHANGED, readPubkeyBan, unsuspendPubkey, unsuspendPubkeyIf } from './nip86';
import { readSuspensionEntry } from './suspended-content';
import type { AccountNoticeAction, ConditionalLift, KeycastStatusRead, KeycastStatusVersioned, NoticeOutcome, SuspensionIo } from './timed-suspensions';

// getUserStatus has no default timeout (see keycast-client.ts), and the scheduler reads
// Keycast for every due row, so one hung call must not stall the whole tick. A timeout
// reads as 'unknown', which the timer counts as a failed attempt and retries.
export const KEYCAST_STATUS_TIMEOUT_MS = 5_000;
// Same reasoning for the alert: it runs at the end of a tick.
const ALERT_TIMEOUT_MS = 5_000;

// The tick handles one account at a time, so a hung message or Keycast write would hold up the
// rest. After a relay lift the two run together, so the pair costs the longer limit. Not every wait
// in the tick is limited: D1 calls, and the secret lookups before the relay calls and the Keycast
// read, are not.
// Message service: it allows itself two 5s relay steps in turn (look up the person's relays, then
// publish) plus its own storage. A shorter limit would cut off sends that were about to finish,
// and each of those is sent a second time: a message that timed out is resent once (Phase 2b).
export const TICK_NOTICE_TIMEOUT_MS = 15_000;
// Keycast write: longer than the 5s read, because giving up on a write leaves it unknown whether
// it landed and puts the account's login off to the next tick.
export const TICK_KEYCAST_WRITE_TIMEOUT_MS = 10_000;
// The message log is a best-effort D1 insert that normally takes milliseconds. Its caller waits at
// most this long, so a stalled write cannot hold up the tick or a moderator's follow-up bookkeeping.
export const MESSAGE_LOG_WRITE_TIMEOUT_MS = 2_000;

export type SuspensionIoEnv = AgeReviewEnv & { ENVIRONMENT?: string };

// notifyOutcome defaults to the boolean notify read as 'sent' or 'unknown' (a false answer is not
// proof that nothing went out). Only the tick passes its own (tickSuspensionIo).
export function liveSuspensionIo(
  env: SuspensionIoEnv,
  notify: SuspensionIo['notify'],
  notifyOutcome: SuspensionIo['notifyOutcome'] = async (pubkey, action, reason) =>
    ((await notify(pubkey, action, reason)) ? 'sent' : 'unknown'),
): SuspensionIo {
  async function readKeycastStatusVersioned(pubkey: string): Promise<KeycastStatusVersioned> {
    try {
      const res = await getUserStatus(pubkey, env, { timeoutMs: KEYCAST_STATUS_TIMEOUT_MS });
      if (res.success) {
        return res.status === 'active' || res.status === 'suspended' || res.status === 'banned'
          ? { status: res.status, version: res.status_version ?? null }
          : { status: 'unknown', version: null };
      }
      // Anything but Keycast's own "no such user", "not configured" included, is unknown.
      return { status: res.notFound ? 'none' : 'unknown', version: null };
    } catch (error) {
      // Token resolution (a Secrets Store get) sits outside getUserStatus's own catch.
      console.error('[liveSuspensionIo] Keycast status read threw:', errorNameOnly(error));
      return { status: 'unknown', version: null };
    }
  }

  return {
    readBan: (pubkey) => readPubkeyBan(pubkey, env),
    readSuspension: (pubkey) => readSuspensionEntry(pubkey, env),

    async readKeycastStatus(pubkey): Promise<KeycastStatusRead> {
      return (await readKeycastStatusVersioned(pubkey)).status;
    },

    readKeycastStatusVersioned,

    async hasOpenAgeReviewCase(pubkey) {
      // getActiveAgeReviewCase answers null without a DB, which would read as "no case"
      // and let a lift go ahead. Without the binding the answer is unknown: fail closed.
      if (!env.DB) throw new Error('DB not configured: cannot check for an open age-review case');
      return (await getActiveAgeReviewCase(pubkey, env)) !== null;
    },

    async relayUnsuspend(pubkey) {
      try {
        const res = await unsuspendPubkey(pubkey, env);
        return res.success ? { success: true } : { success: false, error: res.error ?? 'relay refused' };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },

    async relayUnsuspendIf(pubkey, expectedSuspendedAt): Promise<ConditionalLift> {
      try {
        const res = await unsuspendPubkeyIf(pubkey, expectedSuspendedAt, env);
        if (res.success) return { outcome: 'lifted' };
        // Exact matches only: a near-miss string is an unknown refusal, not an answer.
        if (res.error === RELAY_NOT_SUSPENDED) return { outcome: 'not_suspended' };
        if (res.error === RELAY_SUSPENSION_CHANGED) return { outcome: 'changed' };
        return { outcome: 'failed', error: res.error ?? 'relay refused' };
      } catch (error) {
        return { outcome: 'failed', error: error instanceof Error ? error.message : String(error) };
      }
    },

    keycastActivate: (pubkey, actor, opts) => unsuspendUser(pubkey, env, actor, opts),
    keycastSuspend: (pubkey, actor) => suspendUser(pubkey, 'moderation', env, actor),
    notify,
    notifyOutcome,

    async alert(text) {
      if (!env.SLACK_WEBHOOK_URL) return false;
      try {
        const res = await fetch(env.SLACK_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
        });
        if (!res.ok) {
          console.error(`[liveSuspensionIo] Slack alert returned ${res.status}`);
          return false;
        }
        return true;
      } catch (error) {
        // The webhook URL is a credential, and a fetch error can repeat it.
        console.error('[liveSuspensionIo] Slack alert failed:', errorNameOnly(error));
        return false;
      }
    },
  };
}

// Stops waiting for `work` after `ms` and rejects with a TimeoutError. A race as well as an abort,
// so it holds for every part of the work: a secret lookup, a service binding that ignores the
// signal, a response body that never ends.
export async function withTimeLimit<T>(what: string, ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer!: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new DOMException(`${what} timed out after ${ms}ms`, 'TimeoutError');
      reject(error);
      controller.abort(error);
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Waits at most `ms` for a best-effort write, such as the message log. Never throws: a failed
 * write is logged by its error name. A write still pending after `ms` is handed to `keepAlive`
 * (the Worker's waitUntil) so it can finish on its own, and the caller carries on without it.
 */
export async function awaitBestEffortWrite(
  what: string,
  ms: number,
  write: () => Promise<unknown>,
  keepAlive?: (pending: Promise<unknown>) => void,
): Promise<void> {
  let settled: Promise<unknown>;
  try {
    settled = write().catch(error => console.error(`${what} failed:`, errorNameOnly(error)));
  } catch (error) {
    console.error(`${what} failed:`, errorNameOnly(error));
    return;
  }
  try {
    await withTimeLimit(what, ms, () => settled);
  } catch (error) {
    console.error(`${what} still pending, continuing without it:`, errorNameOnly(error));
    keepAlive?.(settled);
  }
}

/**
 * liveSuspensionIo for the scheduler tick: the same calls, with time limits on the message and the
 * Keycast write, so one that hangs does not hold up the other accounts. Moderator actions keep
 * liveSuspensionIo: there a message that timed out but was delivered would not be recorded as sent.
 *
 * A timed-out call may still have landed. The message: notifyOutcome answers 'timed_out', which the
 * timer records as unconfirmed and resends at most once on a later tick (an accepted chance of a
 * second message). The Keycast write: a failed result, so the record stays keycast_pending; the
 * next tick reads Keycast first and settles if the write landed, or writes again only if still
 * suspended at the version it reads.
 */
export function tickSuspensionIo(
  env: SuspensionIoEnv,
  notify: (signal: AbortSignal, ...args: Parameters<SuspensionIo['notify']>) => Promise<NoticeOutcome>,
  limits = { noticeMs: TICK_NOTICE_TIMEOUT_MS, keycastWriteMs: TICK_KEYCAST_WRITE_TIMEOUT_MS },
  record?: (pubkey: string, action: AccountNoticeAction, outcome: NoticeOutcome, startedAt: string) => Promise<void>,
  keepAlive?: (pending: Promise<unknown>) => void,
): SuspensionIo {
  // Never rejects: a timeout or a throw may have sent the message, so neither is 'not_sent'.
  const send = async (...args: Parameters<SuspensionIo['notify']>): Promise<NoticeOutcome> => {
    try {
      return await withTimeLimit('restored message', limits.noticeMs, signal => notify(signal, ...args));
    } catch (error) {
      console.error('[tickSuspensionIo] message outcome unknown:', errorNameOnly(error));
      return errorNameOnly(error) === 'TimeoutError' ? 'timed_out' : 'unknown';
    }
  };
  // The message log is written here, not inside `notify`: withTimeLimit walks away from a send that
  // timed out, so a write chained onto it would run unawaited after the tick moved on. Here it is
  // awaited in the tick's own chain, with the outcome the tick itself acts on (timed_out included),
  // for at most MESSAGE_LOG_WRITE_TIMEOUT_MS; a write still pending then is kept alive instead.
  // A non-critical side effect: it never changes the outcome and never throws into the tick.
  const outcome = async (...args: Parameters<SuspensionIo['notify']>): Promise<NoticeOutcome> => {
    const startedAt = new Date().toISOString();
    const result = await send(...args);
    if (record) {
      await awaitBestEffortWrite('[tickSuspensionIo] message log write', MESSAGE_LOG_WRITE_TIMEOUT_MS,
        () => record(args[0], args[1], result, startedAt), keepAlive);
    }
    return result;
  };
  return {
    ...liveSuspensionIo(env, async (...args) => (await outcome(...args)) === 'sent', outcome),
    async keycastActivate(pubkey, actor, opts) {
      try {
        return await withTimeLimit('Keycast write', limits.keycastWriteMs, signal =>
          unsuspendUser(pubkey, env, actor, { ...opts, signal }));
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
