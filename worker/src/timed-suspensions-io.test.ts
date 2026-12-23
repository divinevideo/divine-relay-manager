// ABOUTME: Unit tests for liveSuspensionIo: how each live read maps to the timer's answers,
// ABOUTME: the Keycast status timeout, the tick's time limits, the fail-closed age-review check, and the Slack alert.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  liveSuspensionIo, tickSuspensionIo, KEYCAST_STATUS_TIMEOUT_MS, TICK_KEYCAST_WRITE_TIMEOUT_MS, TICK_NOTICE_TIMEOUT_MS, MESSAGE_LOG_WRITE_TIMEOUT_MS,
  type SuspensionIoEnv,
} from './timed-suspensions-io';
import { RELAY_NOT_SUSPENDED, RELAY_SUSPENSION_CHANGED } from './nip86';
import { emptyManagementState, managementFake, suspension } from './test-helpers/management-fake';

const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
const PK = 'a7'.repeat(32);
const MOD = 'b8'.repeat(32);
const WEBHOOK = 'https://hooks.example/services/T/B/secret';

// A DB whose age-review case lookup answers `row`.
function caseDb(row: unknown) {
  return {
    prepare: () => ({ bind: () => ({ first: async () => row }) }),
  } as unknown as D1Database;
}

function env(over: Partial<SuspensionIoEnv> = {}): SuspensionIoEnv {
  return {
    RELAY_URL: 'wss://relay.example',
    NOSTR_NSEC: TEST_NSEC,
    KEYCAST_URL: 'https://login.example',
    KEYCAST_SERVICE_TOKEN: 'keycast-token',
    SLACK_WEBHOOK_URL: WEBHOOK,
    DB: caseDb(null),
    ...over,
  } as SuspensionIoEnv;
}

const noNotify = vi.fn(async () => true);

afterEach(() => { vi.restoreAllMocks(); });

describe('liveSuspensionIo.readKeycastStatusVersioned', () => {
  it.each(['active', 'suspended', 'banned'] as const)('maps %s and carries status_version', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ pubkey: PK, status, status_version: 12 })));
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatusVersioned(PK)).toEqual({ status, version: 12 });
  });

  it('a Keycast without status_version answers version null', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ pubkey: PK, status: 'suspended' })));
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatusVersioned(PK)).toEqual({ status: 'suspended', version: null });
  });

  it('a malformed status_version answers version null', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ pubkey: PK, status: 'suspended', status_version: '12' })));
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatusVersioned(PK)).toEqual({ status: 'suspended', version: null });
  });

  it('not found, unreadable, unknown status and a throwing token map as readKeycastStatus does, with version null', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"error":"user not found"}', { status: 404 }));
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatusVersioned(PK)).toEqual({ status: 'none', version: null });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('down', { status: 500 }));
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatusVersioned(PK)).toEqual({ status: 'unknown', version: null });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ pubkey: PK, status: 'deleted', status_version: 3 })));
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatusVersioned(PK)).toEqual({ status: 'unknown', version: null });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = { get: async () => { throw new Error('secrets store down'); } } as never;
    expect(await liveSuspensionIo(env({ KEYCAST_SERVICE_TOKEN: token }), noNotify).readKeycastStatusVersioned(PK))
      .toEqual({ status: 'unknown', version: null });
  });
});

describe('liveSuspensionIo.readKeycastStatus', () => {
  it.each(['active', 'suspended', 'banned'] as const)('answers %s when Keycast says so', async (status) => {
    managementFake({ ...emptyManagementState(), keycast: new Map([[PK, status]]) });
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatus(PK)).toBe(status);
  });

  it('answers none when Keycast has no account', async () => {
    managementFake(emptyManagementState());
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatus(PK)).toBe('none');
  });

  it('answers unknown for a status it does not recognise', async () => {
    managementFake({ ...emptyManagementState(), keycast: new Map([[PK, 'deleted']]) });
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatus(PK)).toBe('unknown');
  });

  it('answers unknown when Keycast fails', async () => {
    managementFake({ ...emptyManagementState(), keycast: new Map([[PK, 'active']]), fail: { keycast_get: true } });
    expect(await liveSuspensionIo(env(), noNotify).readKeycastStatus(PK)).toBe('unknown');
  });

  it('answers unknown, without calling, when Keycast is not configured', async () => {
    const fake = managementFake(emptyManagementState());
    expect(await liveSuspensionIo(env({ KEYCAST_URL: undefined }), noNotify).readKeycastStatus(PK)).toBe('unknown');
    expect(fake.keycastGets).toHaveLength(0);
  });

  it('answers unknown when resolving the token throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    managementFake(emptyManagementState());
    const token = { get: async () => { throw new Error('secrets store down'); } };
    expect(await liveSuspensionIo(env({ KEYCAST_SERVICE_TOKEN: token }), noNotify).readKeycastStatus(PK)).toBe('unknown');
  });

  // F10: the scheduler reads Keycast for many rows, so one hang must not stall it.
  it('reads with a timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fake = managementFake({ ...emptyManagementState(), keycast: new Map([[PK, 'active']]) });
    await liveSuspensionIo(env(), noNotify).readKeycastStatus(PK);
    expect(timeout).toHaveBeenCalledWith(KEYCAST_STATUS_TIMEOUT_MS);
    const init = fake.spy.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('liveSuspensionIo.hasOpenAgeReviewCase', () => {
  it('is true when an open case exists', async () => {
    expect(await liveSuspensionIo(env({ DB: caseDb({ id: 'c1', state: 'open_reported' }) }), noNotify)
      .hasOpenAgeReviewCase(PK)).toBe(true);
  });

  it('is false when there is none', async () => {
    expect(await liveSuspensionIo(env(), noNotify).hasOpenAgeReviewCase(PK)).toBe(false);
  });

  // F11: no DB means "cannot tell", never "no case".
  it('throws when the DB binding is missing', async () => {
    await expect(liveSuspensionIo(env({ DB: undefined }), noNotify).hasOpenAgeReviewCase(PK)).rejects.toThrow();
  });
});

describe('liveSuspensionIo relay and Keycast calls', () => {
  it('reads the ban list and the suspended list fresh', async () => {
    managementFake({ ...emptyManagementState(), banned: new Set([PK]), suspended: new Map([[PK, suspension('age_review', '2026-11-30T12:34:56.789Z')]]) });
    const io = liveSuspensionIo(env(), noNotify);
    expect(await io.readBan(PK)).toBe(true);
    expect(await io.readSuspension(PK)).toEqual({ suspended: true, reason: 'age_review', suspendedAt: '2026-11-30T12:34:56.789Z' });
  });

  it('relayUnsuspend unsuspends on the relay and reports failure without throwing', async () => {
    const fake = managementFake({ ...emptyManagementState(), suspended: new Map([[PK, suspension(null)]]) });
    const io = liveSuspensionIo(env(), noNotify);
    expect(await io.relayUnsuspend(PK)).toEqual({ success: true });
    expect(fake.state.suspended.has(PK)).toBe(false);
    fake.state.fail = { unsuspendpubkey: true };
    expect(await io.relayUnsuspend(PK)).toEqual({ success: false, error: 'unsuspendpubkey refused' });
  });

  it('relayUnsuspend reports a throw as a failure', async () => {
    managementFake(emptyManagementState());
    const io = liveSuspensionIo(env({ NOSTR_NSEC: undefined as never }), noNotify);
    expect((await io.relayUnsuspend(PK)).success).toBe(false);
  });

  describe('relayUnsuspendIf', () => {
    const AT = '2026-11-30T12:00:00.000Z';

    // The fake models the contract funnelcake PR #1662 is to bring (still in review): "Suspension
    // changed" only when the stored suspension is newer than the expected one.
    it('maps success, the exact not-suspended string and the exact changed string', async () => {
      const fake = managementFake({ ...emptyManagementState(), suspended: new Map([[PK, suspension(null, AT)]]) });
      const io = liveSuspensionIo(env(), noNotify);
      expect(await io.relayUnsuspendIf(PK, '2026-11-30T11:00:00.000Z')).toEqual({ outcome: 'changed' });
      expect(fake.state.suspended.has(PK)).toBe(true);
      expect(await io.relayUnsuspendIf(PK, AT)).toEqual({ outcome: 'lifted' });
      expect(fake.state.suspended.has(PK)).toBe(false);
      expect(await io.relayUnsuspendIf(PK, AT)).toEqual({ outcome: 'not_suspended' });
      expect(fake.rpcCalls.map(c => c.method)).toEqual(['unsuspendpubkeyif', 'unsuspendpubkeyif', 'unsuspendpubkeyif']);
    });

    // A stored suspension older than the expected one is a delete still replicating (or a value
    // never suspended at): under that contract a retryable error, never "changed", and nothing lifted.
    it('a stored suspension older than the expected one is a failure, not changed, and lifts nothing', async () => {
      const fake = managementFake({ ...emptyManagementState(), suspended: new Map([[PK, suspension(null, AT)]]) });
      const io = liveSuspensionIo(env(), noNotify);
      const res = await io.relayUnsuspendIf(PK, '2026-11-30T13:00:00.000Z');
      expect(res).toEqual({ outcome: 'failed', error: expect.stringContaining('is older than the expected one') });
      expect(fake.state.suspended.has(PK)).toBe(true);
    });

    // The relay parses the expected value as a time, so another spelling of the stored time lifts.
    it('the stored time in another spelling lifts', async () => {
      const fake = managementFake({ ...emptyManagementState(), suspended: new Map([[PK, suspension(null, AT)]]) });
      const io = liveSuspensionIo(env(), noNotify);
      expect(await io.relayUnsuspendIf(PK, '2026-11-30T12:00:00Z')).toEqual({ outcome: 'lifted' });
      expect(fake.state.suspended.has(PK)).toBe(false);
    });

    // The relay parses the expected value strictly (RFC 3339, at most millisecond precision)
    // before it reads the row, so a bad value is refused whether or not the pubkey is suspended.
    // (Its parse is on PR #1662's pushed head: parse_expected_suspended_at.)
    it.each([
      ['not a time', 'yesterday'],
      ['a date with no time', '2026-11-30'],
      ['finer than a millisecond', '2026-11-30T12:00:00.0001Z'],
      ['a day past the end of the month', '2026-11-31T12:00:00.000Z'],
    ])('an expected value that is %s is refused and lifts nothing', async (_label, expected) => {
      const fake = managementFake({ ...emptyManagementState(), suspended: new Map([[PK, suspension(null, AT)]]) });
      const io = liveSuspensionIo(env(), noNotify);
      const res = await io.relayUnsuspendIf(PK, expected);
      expect(res).toEqual({ outcome: 'failed', error: expect.stringContaining('invalid expected suspended_at') });
      expect(fake.state.suspended.has(PK)).toBe(true);
    });

    it('an invalid expected value is refused even when the pubkey is not suspended', async () => {
      managementFake(emptyManagementState());
      const io = liveSuspensionIo(env(), noNotify);
      expect(await io.relayUnsuspendIf(PK, 'yesterday'))
        .toEqual({ outcome: 'failed', error: expect.stringContaining('invalid expected suspended_at') });
    });

    // A stored value that is not a time can be compared with nothing, so nothing is lifted.
    it('a stored suspended_at that is not a time is a failure and lifts nothing', async () => {
      const fake = managementFake({ ...emptyManagementState(), suspended: new Map([[PK, suspension(null, 'garbage')]]) });
      const io = liveSuspensionIo(env(), noNotify);
      const res = await io.relayUnsuspendIf(PK, AT);
      expect(res).toEqual({ outcome: 'failed', error: expect.stringContaining('stored suspended_at "garbage" is not a time') });
      expect(fake.state.suspended.has(PK)).toBe(true);
    });

    it.each([
      ['not-suspended', RELAY_NOT_SUSPENDED],
      ['changed', RELAY_SUSPENSION_CHANGED],
    ])('near-miss %s strings map to failed', async (_name, exact) => {
      const io = liveSuspensionIo(env(), noNotify);
      for (const near of [`${exact} `, exact.toUpperCase(), `Error: ${exact}`]) {
        vi.spyOn(globalThis, 'fetch').mockImplementation((async () =>
          new Response(JSON.stringify({ error: near }), { headers: { 'Content-Type': 'application/json' } })) as typeof fetch);
        expect(await io.relayUnsuspendIf(PK, AT)).toEqual({ outcome: 'failed', error: near });
        vi.restoreAllMocks();
      }
    });

    it('a refusal, Unknown method, or a throw maps to failed with the error kept', async () => {
      const fake = managementFake({ ...emptyManagementState(), suspended: new Map([[PK, suspension(null, AT)]]), legacyRelay: true });
      const io = liveSuspensionIo(env(), noNotify);
      expect(await io.relayUnsuspendIf(PK, AT)).toEqual({ outcome: 'failed', error: 'Unknown method: unsuspendpubkeyif' });
      fake.state.legacyRelay = false;
      fake.state.fail = { unsuspendpubkeyif: true };
      expect(await io.relayUnsuspendIf(PK, AT)).toEqual({ outcome: 'failed', error: 'unsuspendpubkeyif refused' });
      const broken = liveSuspensionIo(env({ NOSTR_NSEC: undefined as never }), noNotify);
      const thrown = await broken.relayUnsuspendIf(PK, AT);
      expect(thrown.outcome).toBe('failed');
      expect(thrown).toMatchObject({ error: expect.stringMatching(/\S/) });
    });

    it('a timeout maps to failed', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
      const res = await liveSuspensionIo(env(), noNotify).relayUnsuspendIf(PK, AT);
      expect(res.outcome).toBe('failed');
      expect(res).toMatchObject({ error: expect.stringContaining('timed out') });
    });
  });

  it('keycastActivate and keycastSuspend name the actor', async () => {
    const fake = managementFake({ ...emptyManagementState(), keycast: new Map([[PK, 'active']]) });
    const io = liveSuspensionIo(env(), noNotify);
    expect((await io.keycastSuspend(PK, MOD)).success).toBe(true);
    expect((await io.keycastActivate(PK, MOD)).success).toBe(true);
    expect(fake.keycastPuts).toEqual([
      { pubkey: PK, status: 'suspended', actor: MOD },
      { pubkey: PK, status: 'active', actor: MOD },
    ]);
  });

  describe('keycastActivate expected_status', () => {
    it('sends expected_status only when asked, and a mismatch is a conflict that writes nothing', async () => {
      const fake = managementFake({ ...emptyManagementState(), keycast: new Map([[PK, 'banned']]) });
      const io = liveSuspensionIo(env(), noNotify);
      const res = await io.keycastActivate(PK, MOD, { expectedStatus: 'suspended' });
      expect(res).toMatchObject({ success: false, status: 409, conflict: true });
      expect(fake.state.keycast.get(PK)).toBe('banned');
      expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', actor: MOD, expected_status: 'suspended' }]);
      fake.keycastPuts.length = 0;
      expect((await io.keycastActivate(PK, MOD)).success).toBe(true);
      expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', actor: MOD }]);
    });

    it('sends expected_status_version only when given a number', async () => {
      const fake = managementFake({ ...emptyManagementState(), keycast: new Map([[PK, 'suspended']]) });
      const io = liveSuspensionIo(env(), noNotify);
      await io.keycastActivate(PK, undefined, { expectedStatus: 'suspended', expectedVersion: null });
      await tickSuspensionIo(env(), async () => 'sent' as const).keycastActivate(PK, undefined, { expectedStatus: 'suspended', expectedVersion: 4 });
      expect(fake.keycastBodies.map(b => JSON.parse(b))).toEqual([
        { status: 'active', expected_status: 'suspended' },
        { status: 'active', expected_status: 'suspended', expected_status_version: 4 },
      ]);
    });

    it('an old Keycast ignores the field and writes', async () => {
      const fake = managementFake({ ...emptyManagementState(), keycast: new Map([[PK, 'banned']]), legacyKeycast: true });
      const res = await liveSuspensionIo(env(), noNotify).keycastActivate(PK, MOD, { expectedStatus: 'suspended' });
      expect(res.success).toBe(true);
      expect(fake.state.keycast.get(PK)).toBe('active');
    });
  });

  it('notify is the injected notifier', async () => {
    const notify = vi.fn(async () => true);
    await liveSuspensionIo(env(), notify).notify(PK, 'ACCOUNT_SUSPENDED', 'r', '2030-01-01T00:00:00.000Z');
    expect(notify).toHaveBeenCalledWith(PK, 'ACCOUNT_SUSPENDED', 'r', '2030-01-01T00:00:00.000Z');
  });
});

describe('liveSuspensionIo.alert', () => {
  it('posts the text to the Slack webhook and answers true', async () => {
    const fake = managementFake(emptyManagementState());
    expect(await liveSuspensionIo(env(), noNotify).alert('hello')).toBe(true);
    expect(fake.alerts).toEqual(['hello']);
  });

  it('answers false, without calling, when no webhook is set', async () => {
    const fake = managementFake(emptyManagementState());
    expect(await liveSuspensionIo(env({ SLACK_WEBHOOK_URL: undefined }), noNotify).alert('hello')).toBe(false);
    expect(fake.spy).not.toHaveBeenCalled();
  });

  it('answers false when Slack answers non-OK', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 500 }));
    expect(await liveSuspensionIo(env(), noNotify).alert('hello')).toBe(false);
  });

  // The webhook URL is itself a credential, and a fetch error can repeat it.
  it('answers false on a throw and logs only the error name', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError(`Invalid URL: ${WEBHOOK}`));
    expect(await liveSuspensionIo(env(), noNotify).alert('hello')).toBe(false);
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain('TypeError');
    expect(logged).not.toContain('secret');
  });
});

describe('tickSuspensionIo time limits', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); });

  const never = () => new Promise<never>(() => {});
  // Headers arrive, the body never does, and it ignores the abort signal.
  const hungBody = () => new Response(new ReadableStream({ pull: never }), { status: 500 });

  // Where the call stands: 'waiting', or what it settled with.
  function watch<T>(p: Promise<T>) {
    const seen: { now: unknown } = { now: 'waiting' };
    p.then(v => { seen.now = v; }, e => { seen.now = e; });
    return seen;
  }

  async function expectKeycastTimeout(e: SuspensionIoEnv) {
    const seen = watch(tickSuspensionIo(e, async () => 'sent' as const).keycastActivate(PK, undefined, { expectedStatus: 'suspended' }));
    await vi.advanceTimersByTimeAsync(TICK_KEYCAST_WRITE_TIMEOUT_MS - 1);
    expect(seen.now).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.now).toEqual({ success: false, error: expect.stringContaining('timed out after') });
  }

  it('a Keycast write that never answers is a failed result at the limit', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(never);
    await expectKeycastTimeout(env());
  });

  it('a Keycast write whose answer body never ends is a failed result at the limit', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => hungBody());
    await expectKeycastTimeout(env());
  });

  it('the limit aborts the Keycast request', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(never);
    await expectKeycastTimeout(env());
    expect((spy.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
  });

  // A write sent after the timer gave up could land on an account a moderator has changed since.
  it('a Keycast token that resolves after the limit sends no write', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(never);
    let resolveToken!: (v: string) => void;
    await expectKeycastTimeout(env({ KEYCAST_SERVICE_TOKEN: { get: () => new Promise<string>(r => { resolveToken = r; }) } }));
    resolveToken('late-token');
    await vi.advanceTimersByTimeAsync(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('passes the Keycast write and its answer through, still conditional, and leaves no timer behind', async () => {
    const fake = managementFake({ ...emptyManagementState(), keycast: new Map([[PK, 'banned']]) });
    const io = tickSuspensionIo(env(), async () => 'sent' as const);
    expect(await io.keycastActivate(PK, MOD, { expectedStatus: 'suspended' })).toMatchObject({ conflict: true });
    expect(fake.keycastPuts).toEqual([{ pubkey: PK, status: 'active', actor: MOD, expected_status: 'suspended' }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a notice that never answers is timed out at the limit and is told to stop', async () => {
    let signal: AbortSignal | undefined;
    const io = tickSuspensionIo(env(), (s) => { signal = s; return never(); });
    const seen = watch(io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r'));
    await vi.advanceTimersByTimeAsync(TICK_NOTICE_TIMEOUT_MS - 1);
    expect(seen.now).toBe('waiting');
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.now).toBe('timed_out');
    expect(signal?.aborted).toBe(true);
  });

  it('a notice sender that throws is unknown, never a rejection', async () => {
    const io = tickSuspensionIo(env(), async () => { throw new Error('boom'); });
    expect(await io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r')).toBe('unknown');
  });

  it.each(['sent', 'not_sent', 'unknown'] as const)('passes the outcome %s through, and leaves no timer behind', async (answer) => {
    const notify = vi.fn(async () => answer);
    const io = tickSuspensionIo(env(), notify);
    expect(await io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r')).toBe(answer);
    expect(notify).toHaveBeenCalledWith(expect.any(AbortSignal), PK, 'ACCOUNT_RESTORED', 'r');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([['sent', true], ['not_sent', false], ['unknown', false]] as const)(
    'the boolean notify reads %s as %s', async (answer, expected) => {
      const notify = vi.fn(async () => answer);
      const io = tickSuspensionIo(env(), notify);
      expect(await io.notify(PK, 'ACCOUNT_SUSPENDED', 'r', '2030-01-01T00:00:00.000Z')).toBe(expected);
      expect(notify).toHaveBeenCalledWith(expect.any(AbortSignal), PK, 'ACCOUNT_SUSPENDED', 'r', '2030-01-01T00:00:00.000Z');
    });

  it.each([[true, 'sent'], [false, 'unknown']] as const)(
    'liveSuspensionIo (moderator paths) reads a notify of %s as %s by default', async (answer, expected) => {
      const io = liveSuspensionIo(env(), async () => answer);
      expect(await io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r')).toBe(expected);
    });

  // Moderator paths keep waiting for the answer: a notice that timed out but was delivered
  // would lose the "person was told a date" flag there.
  it('liveSuspensionIo, the moderator io, has no such limits', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(never);
    const io = liveSuspensionIo(env(), never);
    const keycast = watch(io.keycastActivate(PK, MOD));
    const notice = watch(io.notify(PK, 'ACCOUNT_RESTORED', 'r'));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([keycast.now, notice.now]).toEqual(['waiting', 'waiting']);
    expect((spy.mock.calls[0][1] as RequestInit).signal).toBeUndefined();
  });
});

describe('tickSuspensionIo records each message outcome', () => {
  afterEach(() => { vi.useRealTimers(); });
  const record = () => vi.fn(async (..._a: unknown[]) => {});

  it('passes the pubkey, action, outcome and a start time taken before the send', async () => {
    const rec = record();
    const order: string[] = [];
    const io = tickSuspensionIo(env(), async () => { order.push('send'); return 'sent' as const; }, undefined, async (...a) => {
      order.push('record'); await rec(...a);
    });
    const before = Date.now();
    expect(await io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r')).toBe('sent');
    expect(order).toEqual(['send', 'record']);
    expect(rec).toHaveBeenCalledWith(PK, 'ACCOUNT_RESTORED', 'sent', expect.any(String));
    const startedAt = Date.parse(String(rec.mock.calls[0][3]));
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(Date.now());
  });

  it('records timed_out once, with the start time taken before the send, even if the send answers late', async () => {
    vi.useFakeTimers();
    const rec = record();
    const io = tickSuspensionIo(
      env(),
      () => new Promise<'sent'>(resolve => setTimeout(() => resolve('sent'), TICK_NOTICE_TIMEOUT_MS + 1000)),
      undefined,
      rec,
    );
    const startedBefore = new Date().toISOString();
    const pending = io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r');
    await vi.advanceTimersByTimeAsync(TICK_NOTICE_TIMEOUT_MS);
    expect(await pending).toBe('timed_out');
    await vi.advanceTimersByTimeAsync(5000);
    expect(rec).toHaveBeenCalledTimes(1);
    expect(rec).toHaveBeenCalledWith(PK, 'ACCOUNT_RESTORED', 'timed_out', startedBefore);
  });

  it('waits for the recorder before answering', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const io = tickSuspensionIo(env(), async () => 'sent' as const, undefined, () => gate);
    let done = false;
    const pending = io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r').then(v => { done = true; return v; });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(done).toBe(false);
    release();
    expect(await pending).toBe('sent');
  });

  // The log write is a side effect: a stalled D1 insert must not hold the tick past its budget
  // for the other accounts. Past the limit the tick answers and the write is kept alive instead.
  it('stops waiting for a recorder that never settles, answers, and keeps the write alive', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stalled = new Promise<void>(() => {});
    const keepAlive = vi.fn();
    const io = tickSuspensionIo(env(), async () => 'sent' as const, undefined, () => stalled, keepAlive);
    let answer: string | undefined;
    const pending = io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r').then(v => { answer = v; return v; });
    await vi.advanceTimersByTimeAsync(MESSAGE_LOG_WRITE_TIMEOUT_MS - 1);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe('sent');
    expect(keepAlive).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('message log write'), 'TimeoutError');
  });

  it('does not keep alive a recorder that settled in time', async () => {
    const keepAlive = vi.fn();
    const io = tickSuspensionIo(env(), async () => 'sent' as const, undefined, async () => {}, keepAlive);
    expect(await io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r')).toBe('sent');
    expect(keepAlive).not.toHaveBeenCalled();
  });

  it.each([['rejects', async () => { throw new Error('boom'); }], ['throws', () => { throw new Error('boom'); }]] as const)(
    'a recorder that %s does not change the outcome', async (_n, recorder) => {
      const io = tickSuspensionIo(env(), async () => 'not_sent' as const, undefined, recorder as never);
      expect(await io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r')).toBe('not_sent');
    });

  it('works without a recorder', async () => {
    const io = tickSuspensionIo(env(), async () => 'unknown' as const);
    expect(await io.notifyOutcome(PK, 'ACCOUNT_RESTORED', 'r')).toBe('unknown');
  });
});
