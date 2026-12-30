import { afterEach, describe, expect, it, vi } from 'vitest';
import { noticeStateOf, recordAccountNotice } from './account-notices';
import { attemptAccountNotice, notifyAndRecord } from './index';
import { MESSAGE_LOG_WRITE_TIMEOUT_MS } from './timed-suspensions-io';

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
    // Column order of the INSERT: pubkey, kind, source, decision_id, state, created_at, state_at.
    expect(binds[0]).toEqual(['a'.repeat(64), 'ACCOUNT_SUSPENDED', 'moderator', 7, 'sent', '2026-01-01T00:00:00.000Z', expect.any(String)]);
  });

  it('stores a null decision id when none is given', async () => {
    const { db, binds } = fakeDb();
    await recordAccountNotice(db, {
      pubkey: PK, kind: 'ACCOUNT_RESTORED', source: 'timer', state: 'failed', startedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(binds[0]).toEqual([PK, 'ACCOUNT_RESTORED', 'timer', null, 'failed', '2026-01-01T00:00:00.000Z', expect.any(String)]);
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

describe('attemptAccountNotice outcomes', () => {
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
    expect(await attemptAccountNotice(env, PK, 'ACCOUNT_RESTORED', 'r')).toEqual({ state: 'failed', action: 'ACCOUNT_RESTORED' });
    expect(f).not.toHaveBeenCalled();
  });

  it('is failed when building the request throws', async () => {
    quiet();
    const f = vi.fn();
    const env = { SERVICE_API_TOKEN: 'tok', MODERATION_API: { fetch: f } } as never; // no MODERATION_ADMIN_URL
    expect(await attemptAccountNotice(env, PK, 'ACCOUNT_RESTORED', 'r'))
      .toEqual({ state: 'failed', action: 'ACCOUNT_RESTORED', error: expect.any(Error) });
    expect(f).not.toHaveBeenCalled();
  });

  it('is unconfirmed when the fetch throws', async () => {
    quiet();
    const boom = new TypeError('boom');
    const f = vi.fn().mockRejectedValue(boom);
    expect(await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_RESTORED', 'r'))
      .toEqual({ state: 'unconfirmed', action: 'ACCOUNT_RESTORED', error: boom });
  });

  it('is failed on a 400 without a suspension', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({}, 400));
    expect(await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_RESTORED', 'r')).toEqual({ state: 'failed', action: 'ACCOUNT_RESTORED' });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('retries a 400 on a changed-end notice with a suspension, reporting the retry result', async () => {
    quiet();
    const f = vi.fn()
      .mockResolvedValueOnce(json({}, 400))
      .mockResolvedValueOnce(json({ dm_sent: true }));
    const out = await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_SUSPENSION_CHANGED', 'r', {
      end: { withdrawn: true }, suspension: { reason: 'x' } as never,
    });
    expect(out).toEqual({ state: 'sent', action: 'ACCOUNT_SUSPENSION_CHANGED', noteConfirmed: false });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('reports the changed action when a withdrawn-end suspended notice is retried', async () => {
    quiet();
    const f = vi.fn()
      .mockResolvedValueOnce(json({}, 400))
      .mockResolvedValueOnce(json({ dm_sent: true }));
    const out = await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_SUSPENDED', 'r', {
      end: { withdrawn: true }, suspension: { reason: 'x' } as never,
    });
    expect(out).toEqual({ state: 'sent', action: 'ACCOUNT_SUSPENSION_CHANGED', noteConfirmed: false });
  });

  it('reports the retry action when a non-withdrawn suspension retry keeps the action', async () => {
    quiet();
    const f = vi.fn()
      .mockResolvedValueOnce(json({}, 400))
      .mockResolvedValueOnce(json({ dm_sent: false, reason: 'Rate limited' }));
    const out = await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_SUSPENDED', 'r', { suspension: { reason: 'x' } as never });
    expect(out).toEqual({ state: 'failed', action: 'ACCOUNT_SUSPENDED', noteConfirmed: false });
  });

  it('is unconfirmed on another non-2xx', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({}, 502));
    expect(await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
  });

  it('is unconfirmed on an unreadable body', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(new Response('not json', { status: 200 }));
    expect(await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
  });

  it('is unconfirmed on a non-object body', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(new Response('null', { status: 200 }));
    expect(await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
  });

  it('is sent when dm_sent is true', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({ dm_sent: true }));
    expect(await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'sent', action: 'ACCOUNT_BANNED' });
  });

  it('is failed when dm_sent is false for a definite reason', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({ dm_sent: false, reason: 'DM sending not configured' }));
    expect(await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'failed', action: 'ACCOUNT_BANNED' });
  });

  it('is unconfirmed when dm_sent is false for any other reason', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({ dm_sent: false, reason: 'All relay publishes failed' }));
    expect(await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
  });

  it('is unconfirmed when dm_sent is false with no reason', async () => {
    quiet();
    const f = vi.fn().mockResolvedValue(json({ dm_sent: false }));
    expect(await attemptAccountNotice(envWith(f), PK, 'ACCOUNT_BANNED', 'r')).toEqual({ state: 'unconfirmed', action: 'ACCOUNT_BANNED' });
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

describe('notifyAndRecord', () => {
  afterEach(() => vi.restoreAllMocks());
  const quiet = () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  };
  const withDb = (f: ReturnType<typeof vi.fn>) => {
    const { db, binds } = fakeDb();
    return { env: envWith(f, { DB: db }), binds };
  };

  it('records the action that was actually sent, not the one requested', async () => {
    quiet();
    const f = vi.fn()
      .mockResolvedValueOnce(json({}, 400))
      .mockResolvedValueOnce(json({ dm_sent: true }));
    const { env, binds } = withDb(f);
    const sent = await notifyAndRecord(env, PK, 'ACCOUNT_SUSPENDED', 'r', {
      source: 'moderator', end: { withdrawn: true }, suspension: { reason: 'x' } as never,
    });
    expect(sent).toBe(true);
    expect(binds).toHaveLength(1);
    expect(binds[0]).toEqual([PK, 'ACCOUNT_SUSPENSION_CHANGED', 'moderator', null, 'sent', expect.any(String), expect.any(String)]);
  });

  // The age-review restriction message is only useful with its note: without it the
  // person is told they are suspended and not what to do.
  describe('requireNote', () => {
    const note = { reason: 'other', note: 'Confirm your age with support.' } as never;

    it('counts a send as sent only when moderation-service confirmed the note', async () => {
      quiet();
      const { env } = withDb(vi.fn().mockResolvedValue(json({ dm_sent: true, suspension_message: true })));
      expect(await notifyAndRecord(env, PK, 'ACCOUNT_SUSPENDED', 'r', { source: 'moderator', suspension: note, requireNote: true })).toBe(true);
    });

    it('returns false when the note was not confirmed, though a message went out', async () => {
      quiet();
      const { env, binds } = withDb(vi.fn().mockResolvedValue(json({ dm_sent: true })));
      expect(await notifyAndRecord(env, PK, 'ACCOUNT_SUSPENDED', 'r', { source: 'moderator', suspension: note, requireNote: true })).toBe(false);
      // The account history must not imply the required instructions arrived.
      expect(binds[0][4]).toBe('unconfirmed');
    });

    it('returns false when a 400 made it resend the plain notice without the note', async () => {
      quiet();
      const f = vi.fn().mockResolvedValueOnce(json({}, 400)).mockResolvedValueOnce(json({ dm_sent: true }));
      const { env } = withDb(f);
      expect(await notifyAndRecord(env, PK, 'ACCOUNT_SUSPENDED', 'r', { source: 'moderator', suspension: note, requireNote: true })).toBe(false);
    });

    it('leaves callers that do not ask for it as they were', async () => {
      quiet();
      const { env } = withDb(vi.fn().mockResolvedValue(json({ dm_sent: true })));
      expect(await notifyAndRecord(env, PK, 'ACCOUNT_SUSPENDED', 'r', { source: 'moderator', suspension: note })).toBe(true);
    });
  });

  it('records the row and still rethrows when the send threw', async () => {
    quiet();
    const boom = new TypeError('boom');
    const { env, binds } = withDb(vi.fn().mockRejectedValue(boom));
    await expect(notifyAndRecord(env, PK, 'ACCOUNT_BANNED', 'r', { source: 'moderator' })).rejects.toBe(boom);
    expect(binds).toHaveLength(1);
    expect(binds[0]).toEqual([PK, 'ACCOUNT_BANNED', 'moderator', null, 'unconfirmed', expect.any(String), expect.any(String)]);
  });

  it('returns false for a send that was not accepted, recording it failed', async () => {
    quiet();
    const { env, binds } = withDb(vi.fn().mockResolvedValue(json({ dm_sent: false, reason: 'Rate limited' })));
    expect(await notifyAndRecord(env, PK, 'ACCOUNT_BANNED', 'r', { source: 'moderator' })).toBe(false);
    expect(binds[0][4]).toBe('failed');
  });

  it('waits for the insert before it settles, so the caller\'s waitUntil holds it', async () => {
    quiet();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const { db } = fakeDb(async () => { await gate; return {}; });
    const env = envWith(vi.fn().mockResolvedValue(json({ dm_sent: true })), { DB: db });
    let settled = false;
    const p = notifyAndRecord(env, PK, 'ACCOUNT_BANNED', 'r', { source: 'moderator' }).then(() => { settled = true; });
    await new Promise(r => setTimeout(r, 20));
    expect(settled).toBe(false);
    release();
    await p;
    expect(settled).toBe(true);
  });

  // The confirmed-send bookkeeping (end_told) runs after this settles, so a stalled insert must not
  // hold it: past the limit the send's answer comes back and the insert is kept alive on its own.
  it('answers after MESSAGE_LOG_WRITE_TIMEOUT_MS when the insert never settles, keeping the insert alive', async () => {
    quiet();
    vi.useFakeTimers();
    try {
      const { db } = fakeDb(() => new Promise(() => {}));
      const env = envWith(vi.fn().mockResolvedValue(json({ dm_sent: true })), { DB: db });
      const keepAlive = vi.fn();
      let sent: boolean | undefined;
      const p = notifyAndRecord(env, PK, 'ACCOUNT_BANNED', 'r', { source: 'moderator', keepAlive })
        .then(v => { sent = v; return v; });
      await vi.advanceTimersByTimeAsync(MESSAGE_LOG_WRITE_TIMEOUT_MS - 1);
      expect(sent).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(await p).toBe(true);
      expect(keepAlive).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
