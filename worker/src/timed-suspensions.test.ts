// ABOUTME: Unit tests for restoreAfterLift, the shared "restored" notice plus Keycast
// ABOUTME: reactivation that both the manual unsuspend and the timer run after a relay lift, and
// ABOUTME: compareListedSuspension, which decides whether a listed suspension replaced a lift target.
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  restoreAfterLift, restoreAfterTimedLift, restoreAfterManualUnsuspend, applyUnbanChoice, compareListedSuspension, parseRelayTime, type SuspensionIo,
} from './timed-suspensions';
import type { KeycastResult } from './keycast-client';

const PK = 'e5'.repeat(32);
const MOD = 'f6'.repeat(32);

function fakeIo(keycast: () => Promise<KeycastResult>, notify: SuspensionIo['notify'] = vi.fn(async () => true)) {
  const order: string[] = [];
  const io = {
    readBan: vi.fn(async () => false), readSuspension: vi.fn<SuspensionIo['readSuspension']>(),
    readKeycastStatus: vi.fn(), readKeycastStatusVersioned: vi.fn(), hasOpenAgeReviewCase: vi.fn(),
    relayUnsuspend: vi.fn(async () => ({ success: true })), keycastSuspend: vi.fn(), alert: vi.fn(),
    relayUnsuspendIf: vi.fn<SuspensionIo['relayUnsuspendIf']>(),
    notify: vi.fn(async (...args: Parameters<SuspensionIo['notify']>) => { order.push('notify'); return notify(...args); }),
    notifyOutcome: vi.fn(async (...args: Parameters<SuspensionIo['notifyOutcome']>) => {
      order.push('notify');
      return (await notify(...args)) ? 'sent' as const : 'unknown' as const;
    }),
    keycastActivate: vi.fn<SuspensionIo['keycastActivate']>(async () => { order.push('keycast'); return keycast(); }),
  } satisfies SuspensionIo;
  return { io, order };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('restoreAfterLift', () => {
  it('starts the restored notice and Keycast activation with the moderator, and answers ok', async () => {
    const { io, order } = fakeIo(async () => ({ success: true }));
    expect(await restoreAfterLift(io, PK, { reason: 'Account restored by moderator', moderator: MOD })).toBe('ok');
    expect(order).toEqual(['notify', 'keycast']);
    expect(io.notify).toHaveBeenCalledWith(PK, 'ACCOUNT_RESTORED', 'Account restored by moderator');
    expect(io.keycastActivate).toHaveBeenCalledWith(PK, MOD);
  });

  it('answers not_applicable when Keycast has no account (self-custody)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { io } = fakeIo(async () => ({ success: false, notFound: true, error: '404' }));
    expect(await restoreAfterLift(io, PK, { reason: 'r' })).toBe('not_applicable');
  });

  it('answers failed when Keycast refuses', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { io } = fakeIo(async () => ({ success: false, error: '500: down' }));
    expect(await restoreAfterLift(io, PK, { reason: 'r' })).toBe('failed');
  });

  it('answers failed, without throwing, when the Keycast call throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { io } = fakeIo(async () => { throw new Error('boom'); });
    await expect(restoreAfterLift(io, PK, { reason: 'r' })).resolves.toBe('failed');
  });

  // The notice has no timeout and waitUntil work is cut off ~30s after the
  // response, so a slow moderation-service must not hold the Keycast step back.
  it('starts Keycast without waiting for the notice to finish', async () => {
    let releaseNotify!: () => void;
    const notifyHeld = new Promise<boolean>(resolve => { releaseNotify = () => resolve(true); });
    const { io } = fakeIo(async () => ({ success: true }), () => notifyHeld);
    const done = restoreAfterLift(io, PK, { reason: 'r', moderator: MOD });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(io.keycastActivate).toHaveBeenCalledWith(PK, MOD);
    releaseNotify();
    expect(await done).toBe('ok');
  });

  it('still activates Keycast when the notice throws', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { io, order } = fakeIo(async () => ({ success: true }), async () => { throw new Error('notify down'); });
    expect(await restoreAfterLift(io, PK, { reason: 'r' })).toBe('ok');
    expect(order).toEqual(['notify', 'keycast']);
    expect(errors.mock.calls.some(c => String(c[0]).includes('restored notice'))).toBe(true);
  });

  describe('restoreAfterTimedLift (the timer only)', () => {
    it('activates against the status and version the timer read, and answers ok with the notice sent', async () => {
      const { io, order } = fakeIo(async () => ({ success: true }));
      expect(await restoreAfterTimedLift(io, PK, { reason: 'r', expectedVersion: 41 })).toEqual({ keycast: 'ok', notice: 'sent' });
      expect(order).toEqual(['notify', 'keycast']);
      expect(io.keycastActivate).toHaveBeenCalledWith(PK, undefined, { expectedStatus: 'suspended', expectedVersion: 41 });
    });

    it('passes a null version through, for a Keycast without status_version', async () => {
      const { io } = fakeIo(async () => ({ success: true }));
      await restoreAfterTimedLift(io, PK, { reason: 'r', expectedVersion: null });
      expect(io.keycastActivate).toHaveBeenCalledWith(PK, undefined, { expectedStatus: 'suspended', expectedVersion: null });
    });

    // A handled, expected outcome: the timer's caller logs or alerts on it, so this writes nothing.
    it('maps a Keycast status_mismatch to conflict and leaves the logging to the caller', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { io } = fakeIo(async () => ({ success: false, conflict: true, error: '409: status_mismatch: active' }));
      expect((await restoreAfterTimedLift(io, PK, { reason: 'r', expectedVersion: 3 })).keycast).toBe('conflict');
      expect(errors).not.toHaveBeenCalled();
      expect(logs).not.toHaveBeenCalled();
    });

    it.each([
      ['not accepted', async () => false],
      ['throws', async () => { throw new Error('notify down'); }],
    ])('a notice that is %s reads as unknown, and Keycast still activates', async (_label, notify) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { io } = fakeIo(async () => ({ success: true }), notify as SuspensionIo['notify']);
      expect(await restoreAfterTimedLift(io, PK, { reason: 'r', expectedVersion: 1 })).toEqual({ keycast: 'ok', notice: 'unknown' });
    });

    it('answers failed when the Keycast call throws', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { io } = fakeIo(async () => { throw new Error('boom'); });
      expect((await restoreAfterTimedLift(io, PK, { reason: 'r', expectedVersion: 1 })).keycast).toBe('failed');
    });
  });

  it('restoreAfterLift (moderator paths) never sends a precondition', async () => {
    const { io } = fakeIo(async () => ({ success: true }));
    await restoreAfterLift(io, PK, { reason: 'r', moderator: MOD });
    expect(vi.mocked(io.keycastActivate).mock.calls[0]).toEqual([PK, MOD]);
  });

  it('restoreAfterManualUnsuspend never sends expectedStatus', async () => {
    const { io } = fakeIo(async () => ({ success: true }));
    await restoreAfterManualUnsuspend(io, PK, { reason: 'r', moderator: MOD });
    expect(io.keycastActivate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(io.keycastActivate).mock.calls[0]).toEqual([PK, MOD]);
    // Never the timer's conditional relay command either.
    expect(io.relayUnsuspendIf).not.toHaveBeenCalled();
  });

  it('unban and End now never send expectedStatus', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // Unban of an account the relay no longer lists as suspended.
    const unban = fakeIo(async () => ({ success: true }));
    vi.mocked(unban.io.readSuspension).mockResolvedValue({ suspended: false });
    const res = await applyUnbanChoice(undefined, unban.io, PK, undefined, { moderator: MOD, now: new Date(), autoLift: false });
    await Promise.all(res.waitUntil);
    expect(unban.io.keycastActivate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(unban.io.keycastActivate).mock.calls[0]).toEqual([PK, MOD]);
    // Nothing to lift on the relay, and never the timer's conditional command.
    expect(unban.io.relayUnsuspend).not.toHaveBeenCalled();
    expect(unban.io.relayUnsuspendIf).not.toHaveBeenCalled();

    // End now on a suspended account.
    const endNow = fakeIo(async () => ({ success: true }));
    vi.mocked(endNow.io.readSuspension).mockResolvedValue({ suspended: true, reason: 'policy', suspendedAt: '2026-11-30T12:00:00.000Z' });
    const res2 = await applyUnbanChoice(undefined, endNow.io, PK, 'end_now', { moderator: MOD, now: new Date(), autoLift: false });
    await Promise.all(res2.waitUntil);
    expect(endNow.io.keycastActivate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(endNow.io.keycastActivate).mock.calls[0]).toEqual([PK, MOD]);
    // The moderator's relay call stays unconditional: the plain unsuspend, with the pubkey alone.
    expect(vi.mocked(endNow.io.relayUnsuspend).mock.calls).toEqual([[PK]]);
    expect(endNow.io.relayUnsuspendIf).not.toHaveBeenCalled();
  });
});

// Only a later time is a replacement; the timer acts on 'newer' alone.
describe('compareListedSuspension', () => {
  const T = '2026-11-30T12:00:00.000Z';
  it.each([
    ['identical text', T, 'same'],
    ['the same time without milliseconds', '2026-11-30T12:00:00Z', 'same'],
    ['the same time at an offset', '2026-11-30T13:00:00.000+01:00', 'same'],
    ['the same time with trailing zero digits', '2026-11-30T12:00:00.000000Z', 'same'],
    ['a later time', '2026-11-30T12:00:00.001Z', 'newer'],
    ['an earlier time', '2026-11-30T11:59:59.999Z', 'earlier'],
    ['an earlier time at an offset', '2026-11-30T12:30:00.000+01:00', 'earlier'],
    ['not a time', 'yesterday', 'unreadable'],
    ['a date with no time', '2026-11-30', 'unreadable'],
    ['a time with no offset', '2026-11-30T13:00:00.000', 'unreadable'],
    ['digits finer than a millisecond', '2026-11-30T13:00:00.0001Z', 'unreadable'],
    // The right shape but no real time: it must not compare as equal to anything. Date.parse
    // rolls some of these forward (Nov 31 to Dec 1, hour 24 to the next day), so each calendar
    // and clock field must round-trip.
    ['an impossible month and day', '2026-13-40T12:00:00.000Z', 'unreadable'],
    ['a day past the end of the month', '2026-11-31T12:00:00.000Z', 'unreadable'],
    ['February 29 outside a leap year', '2026-02-29T12:00:00.000Z', 'unreadable'],
    ['hour 24', '2026-11-30T24:00:00.000Z', 'unreadable'],
    ['minute 60', '2026-11-30T12:60:00.000Z', 'unreadable'],
    ['second 60', '2026-11-30T12:00:60.000Z', 'unreadable'],
    ['an offset past 23 hours', '2026-11-30T12:00:00.000+24:00', 'unreadable'],
    ['an offset past 59 minutes', '2026-11-30T12:00:00.000+01:60', 'unreadable'],
    ['more than nine fraction digits', '2026-11-30T12:00:00.0000000000Z', 'unreadable'],
    ['a two-digit year', '0026-11-30T12:00:00.000Z', 'unreadable'],
  ])('%s', (_label, listed, order) => {
    expect(compareListedSuspension(listed, T)).toBe(order);
  });

  it('February 29 in a leap year is a real time', () => {
    expect(compareListedSuspension('2028-02-29T12:00:00.000Z', T)).toBe('newer');
  });

  // Identical text is no proof: a value that is not a valid time never compares as the same.
  it('a target that is not a time is unreadable against anything, itself included', () => {
    expect(compareListedSuspension(T, 'yesterday')).toBe('unreadable');
    expect(compareListedSuspension('yesterday', 'yesterday')).toBe('unreadable');
    expect(compareListedSuspension('2026-11-31T12:00:00.000Z', '2026-11-31T12:00:00.000Z')).toBe('unreadable');
  });
});

describe('parseRelayTime', () => {
  it('reads the relay\'s forms to the millisecond', () => {
    expect(parseRelayTime('2026-11-30T12:00:00Z')).toBe(Date.UTC(2026, 10, 30, 12));
    expect(parseRelayTime('2026-11-30T12:00:00.789Z')).toBe(Date.UTC(2026, 10, 30, 12, 0, 0, 789));
    expect(parseRelayTime('2026-11-30T12:00:00.789000Z')).toBe(Date.UTC(2026, 10, 30, 12, 0, 0, 789));
    expect(parseRelayTime('2026-11-30T13:30:00.000+01:30')).toBe(Date.UTC(2026, 10, 30, 12));
    expect(parseRelayTime('2026-11-30T10:00:00.000-02:00')).toBe(Date.UTC(2026, 10, 30, 12));
  });

  it.each(['', 'yesterday', '2026-11-30', '2026-11-31T12:00:00Z', '2026-11-30T12:00:00.0001Z'])('refuses %j', (value) => {
    expect(parseRelayTime(value)).toBeNull();
  });
});
