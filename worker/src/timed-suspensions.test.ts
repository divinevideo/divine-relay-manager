// ABOUTME: Unit tests for restoreAfterLift, the shared "restored" notice plus Keycast
// ABOUTME: reactivation that both the manual unsuspend and the timer run after a relay lift.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { restoreAfterLift, restoreAfterManualUnsuspend, applyUnbanChoice, type SuspensionIo } from './timed-suspensions';
import type { KeycastResult } from './keycast-client';

const PK = 'e5'.repeat(32);
const MOD = 'f6'.repeat(32);

function fakeIo(keycast: () => Promise<KeycastResult>, notify: SuspensionIo['notify'] = vi.fn(async () => true)) {
  const order: string[] = [];
  const io = {
    readBan: vi.fn(async () => false), readSuspension: vi.fn<SuspensionIo['readSuspension']>(),
    readKeycastStatus: vi.fn(), hasOpenAgeReviewCase: vi.fn(),
    relayUnsuspend: vi.fn(async () => ({ success: true })), keycastSuspend: vi.fn(), alert: vi.fn(),
    relayUnsuspendIf: vi.fn<SuspensionIo['relayUnsuspendIf']>(),
    notify: vi.fn(async (...args: Parameters<SuspensionIo['notify']>) => { order.push('notify'); return notify(...args); }),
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

  describe('expectedStatus (the timer only)', () => {
    it('passes expectedStatus to Keycast when the caller sets it, and answers ok', async () => {
      const { io } = fakeIo(async () => ({ success: true }));
      expect(await restoreAfterLift(io, PK, { reason: 'r', expectedStatus: 'suspended' })).toBe('ok');
      expect(io.keycastActivate).toHaveBeenCalledWith(PK, undefined, { expectedStatus: 'suspended' });
    });

    // A handled, expected outcome (the change Keycast holds stands, and nobody needs to act): the
    // timer's caller logs it once, at log level, so restoreAfterLift itself writes nothing for it.
    it('maps a Keycast status_mismatch to conflict and leaves the logging to the caller', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { io } = fakeIo(async () => ({ success: false, conflict: true, error: '409: status_mismatch: active' }));
      expect(await restoreAfterLift(io, PK, { reason: 'r', expectedStatus: 'suspended' })).toBe('conflict');
      expect(errors).not.toHaveBeenCalled();
      expect(logs).not.toHaveBeenCalled();
    });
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
