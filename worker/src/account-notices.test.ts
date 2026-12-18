import { afterEach, describe, expect, it, vi } from 'vitest';
import { noticeStateOf, recordAccountNotice } from './account-notices';
import { attemptAccountNotice, sendAccountNotice } from './index';

const PK = 'a'.repeat(64);

describe('noticeStateOf', () => {
  it.each([
    ['sent', 'sent'],
    ['not_sent', 'failed'],
    ['unknown', 'unconfirmed'],
    ['timed_out', 'unconfirmed'],
  ] as const)('maps %s to %s', (outcome, state) => {
    expect(noticeStateOf(outcome)).toBe(state);
  });
});

function fakeDb(run: () => Promise<unknown> = async () => ({})) {
  const binds: unknown[][] = [];
  const prepare = vi.fn((_sql: string) => ({
    bind: (...args: unknown[]) => {
      binds.push(args);
      return { run };
    },
  }));
  return { db: { prepare } as unknown as D1Database, binds, prepare };
}

describe('recordAccountNotice', () => {
  afterEach(() => vi.restoreAllMocks());

  it('stores the lowercase pubkey', async () => {
    const { db, binds } = fakeDb();
    await recordAccountNotice(db, {
      pubkey: 'A'.repeat(64), kind: 'ACCOUNT_SUSPENDED', source: 'moderator', state: 'sent',
      startedAt: '2026-01-01T00:00:00.000Z', decisionId: 7,
    });
    expect(binds).toHaveLength(1);
    expect(binds[0]).toContain('a'.repeat(64));
    expect(binds[0]).not.toContain('A'.repeat(64));
    expect(binds[0]).toContain('2026-01-01T00:00:00.000Z');
    expect(binds[0]).toContain(7);
  });

  it('stores a null decision id when none is given', async () => {
    const { db, binds } = fakeDb();
    await recordAccountNotice(db, {
      pubkey: PK, kind: 'ACCOUNT_RESTORED', source: 'timer', state: 'failed', startedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(binds[0]).toContain(null);
  });

  it('never throws, and logs only the error name', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db } = fakeDb(async () => { throw new TypeError('secret reason text'); });
    await expect(recordAccountNotice(db, {
      pubkey: PK, kind: 'ACCOUNT_BANNED', source: 'moderator', state: 'sent', startedAt: '2026-01-01T00:00:00.000Z',
    })).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledWith('[recordAccountNotice] insert failed:', 'TypeError');
    expect(JSON.stringify(err.mock.calls)).not.toContain('secret reason text');
  });

  it('does nothing without a database', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(recordAccountNotice(undefined, {
      pubkey: PK, kind: 'ACCOUNT_BANNED', source: 'moderator', state: 'sent', startedAt: '2026-01-01T00:00:00.000Z',
    })).resolves.toBeUndefined();
    expect(err).not.toHaveBeenCalled();
  });
});

function envWith(fetchImpl: ReturnType<typeof vi.fn>, extra: Record<string, unknown> = {}) {
  return {
    MODERATION_ADMIN_URL: 'https://moderation.test',
    SERVICE_API_TOKEN: 'tok',
    MODERATION_API: { fetch: fetchImpl },
    ...extra,
  } as never;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('sendAccountNotice', () => {
  afterEach(() => vi.restoreAllMocks());
  const quiet = () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  };

  it('is failed when no credentials are configured (request not built)', async () => {
    quiet();
    const f = vi.fn();
    const env = { MODERATION_ADMIN_URL: 'https://moderation.test', MODERATION_API: { fetch: f } } as never;
    expect(await sendAccountNotice(env, PK, 'ACCOUNT_RESTORED', 'r')).toEqual({ state: 'failed', action: 'ACCOUNT_RESTORED' });
    expect(f).not.toHaveBeenCalled();
  });

  it('is failed when building the request throws', async () => {
    quiet();
    const f = vi.fn();
    const env = { SERVICE_API_TOKEN: 'tok', MODERATION_API: { fetch: f } } as never; // no MODERATION_ADMIN_URL
    expect(await sendAccountNotice(env, PK, 'ACCOUNT_RESTORED', 'r')).toEqual({ state: 'failed', action: 'ACCOUNT_RESTORED' });
    expect(f).not.toHaveBeenCalled();
  });

  it('is unconfirmed when the fetch throws', async () => {
    quiet();
    const f = vi.fn().mockRejectedValue(new TypeError('boom'));
    expect(await sendAccountNotice(envWith(f), PK, 'ACCOUNT_RESTORED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_RESTORED' });
  });

  it('is failed on a 400 without a suspension', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({}, 400));
    expect(await sendAccountNotice(envWith(f), PK, 'ACCOUNT_RESTORED', 'r')).toEqual({ state: 'failed', action: 'ACCOUNT_RESTORED' });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('retries a 400 with a suspension, reporting the retry result and action', async () => {
    quiet();
    const f = vi.fn()
      .mockResolvedValueOnce(json({}, 400))
      .mockResolvedValueOnce(json({ dm_sent: true }));
    const out = await sendAccountNotice(envWith(f), PK, 'ACCOUNT_SUSPENSION_CHANGED', 'r', {
      end: { withdrawn: true }, suspension: { reason: 'x' } as never,
    });
    expect(out).toEqual({ state: 'sent', action: 'ACCOUNT_SUSPENSION_CHANGED' });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('reports the changed action when a withdrawn-end suspended notice is retried', async () => {
    quiet();
    const f = vi.fn()
      .mockResolvedValueOnce(json({}, 400))
      .mockResolvedValueOnce(json({ dm_sent: true }));
    const out = await sendAccountNotice(envWith(f), PK, 'ACCOUNT_SUSPENDED', 'r', {
      end: { withdrawn: true }, suspension: { reason: 'x' } as never,
    });
    expect(out).toEqual({ state: 'sent', action: 'ACCOUNT_SUSPENSION_CHANGED' });
  });

  it('reports the retry action when a non-withdrawn suspension retry keeps the action', async () => {
    quiet();
    const f = vi.fn()
      .mockResolvedValueOnce(json({}, 400))
      .mockResolvedValueOnce(json({ dm_sent: false, reason: 'Rate limited' }));
    const out = await sendAccountNotice(envWith(f), PK, 'ACCOUNT_SUSPENDED', 'r', { suspension: { reason: 'x' } as never });
    expect(out).toEqual({ state: 'failed', action: 'ACCOUNT_SUSPENDED' });
  });

  it('is unconfirmed on another non-2xx', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({}, 502));
    expect(await sendAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
  });

  it('is unconfirmed on an unreadable body', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(new Response('not json', { status: 200 }));
    expect(await sendAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
  });

  it('is unconfirmed on a non-object body', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(new Response('null', { status: 200 }));
    expect(await sendAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
  });

  it('is sent when dm_sent is true', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({ dm_sent: true }));
    expect(await sendAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'sent', action: 'ACCOUNT_BANNED' });
  });

  it('is failed when dm_sent is false for a definite reason', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({ dm_sent: false, reason: 'DM sending not configured' }));
    expect(await sendAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'failed', action: 'ACCOUNT_BANNED' });
  });

  it('is unconfirmed when dm_sent is false for any other reason', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({ dm_sent: false, reason: 'All relay publishes failed' }));
    expect(await sendAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
  });

  it('is unconfirmed when dm_sent is false with no reason', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({ dm_sent: false }));
    expect(await sendAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
  });
});

describe('attemptAccountNotice', () => {
  afterEach(() => vi.restoreAllMocks());

  it('hands back the original error for a fetch throw, logging nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const boom = new TypeError('boom');
    const f = vi.fn().mockRejectedValue(boom);
    const r = await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_RESTORED', 'r');
    expect(r.state).toBe('unconfirmed');
    expect(r.error).toBe(boom);
    expect(err).not.toHaveBeenCalled();
  });

  it('hands back the abort reason when the caller gave up first, sending nothing', async () => {
    const f = vi.fn();
    const controller = new AbortController();
    controller.abort();
    const r = await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_RESTORED', 'r', { signal: controller.signal });
    expect(r.state).toBe('failed');
    expect(r.error).toBe(controller.signal.reason);
    expect(f).not.toHaveBeenCalled();
  });

  it('hands back a request-build error', async () => {
    const r = await attemptAccountNotice({ SERVICE_API_TOKEN: 'tok', MODERATION_API: { fetch: vi.fn() } } as never, PK, 'ACCOUNT_RESTORED', 'r');
    expect(r.state).toBe('failed');
    expect(r.error).toBeInstanceOf(Error);
  });

  it('carries no error key when nothing threw', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const r = await attemptAccountNotice(envWith(vi.fn().mockResolvedValue(json({ dm_sent: true }))), PK, 'ACCOUNT_BANNED', 'r');
    expect('error' in r).toBe(false);
  });
});
