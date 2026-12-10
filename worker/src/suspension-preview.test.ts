import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleSuspensionMessagePreview, type PreviewUpstream } from './suspension-preview';
import { DURATION_ERROR } from '../../shared/suspension';

const PK = 'ab'.repeat(32);
// Invented, and distinctive enough to find in any log line.
const NOTE = 'Invented note ZEBRA-7731.\nSecond line.';
const MESSAGE = { reason: 'harassment_comments', note: NOTE };
const BASE = 'https://moderation.test';
const CORS = { 'Access-Control-Allow-Origin': 'https://admin.test' };

function fakeDb(row: { end_told: number } | null | 'throw') {
  const binds: unknown[][] = [];
  const db = {
    prepare: vi.fn((_sql: string) => ({
      bind: (...args: unknown[]) => {
        binds.push(args);
        return {
          first: async () => {
            if (row === 'throw') throw new Error('D1_ERROR: no such table');
            return row;
          },
        };
      },
    })),
  };
  return { db: db as unknown as D1Database, binds };
}

function upstream(headers: Record<string, string> | null = { 'Content-Type': 'application/json', Authorization: 'Bearer t' }): PreviewUpstream {
  return { headers: async () => headers, baseUrl: () => BASE };
}

function binding(answer: (req: Request) => Promise<Response> | Response) {
  const requests: Request[] = [];
  const bodies: unknown[] = [];
  const fetcher = {
    fetch: vi.fn(async (req: Request) => {
      requests.push(req);
      bodies.push(await req.clone().json());
      return answer(req);
    }),
  };
  return { fetcher: fetcher as unknown as Fetcher, requests, bodies };
}

function req(body: unknown): Request {
  return new Request('https://worker.test/api/suspensions/message-preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

function env(over: Record<string, unknown> = {}) {
  return { DB: fakeDb(null).db, TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'true', ...over } as never;
}

async function call(body: unknown, e: unknown, up: PreviewUpstream = upstream(), limitMs?: number) {
  const res = await handleSuspensionMessagePreview(req(body), e as never, CORS, up, limitMs);
  return { status: res.status, body: await res.json() as Record<string, unknown>, res };
}

const VALID = { pubkey: PK, suspension: { duration: { value: 3, unit: 'days' }, message: MESSAGE } };

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('handleSuspensionMessagePreview refusals', () => {
  it.each([
    ['bad JSON', '{not json', 'invalid_body'],
    ['a non-object body', '[1]', 'invalid_body'],
    ['a short pubkey', { ...VALID, pubkey: 'ab' }, 'invalid_pubkey'],
    ['an uppercase pubkey', { ...VALID, pubkey: 'AB'.repeat(32) }, 'invalid_pubkey'],
    ['no suspension', { pubkey: PK }, 'invalid_duration'],
    ['a bad duration', { pubkey: PK, suspension: { duration: { value: 0, unit: 'days' }, message: MESSAGE } }, 'invalid_duration'],
    ['no message', { pubkey: PK, suspension: { duration: null } }, 'invalid_suspension_message'],
    ['a bad reason', { pubkey: PK, suspension: { duration: null, message: { reason: 'nope' } } }, 'invalid_suspension_message'],
  ])('refuses %s with 400 %s and calls nothing', async (_name, body, code) => {
    const b = binding(() => json({ text: 'x' }));
    const { status, body: out } = await call(body, env({ MODERATION_API: b.fetcher }));
    expect(status).toBe(400);
    expect(out).toMatchObject({ success: false, code });
    expect(b.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('uses the suspend path duration error text', async () => {
    const { body } = await call({ pubkey: PK, suspension: { duration: { value: 999, unit: 'days' }, message: MESSAGE } }, env());
    expect(body.error).toBe(DURATION_ERROR);
  });

  it('keeps the CORS headers on a refusal', async () => {
    const { res } = await call('{', env());
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://admin.test');
  });
});

describe('handleSuspensionMessagePreview upstream call', () => {
  it('posts the notice body to /api/v1/notify/preview with the moderation-service headers', async () => {
    const b = binding(() => json({ text: 'Hi' }));
    const { status, body } = await call(VALID, env({ MODERATION_API: b.fetcher }));
    expect(status).toBe(200);
    expect(body).toEqual({ text: 'Hi' });
    expect(b.requests[0].url).toBe(`${BASE}/api/v1/notify/preview`);
    expect(b.requests[0].method).toBe('POST');
    expect(b.requests[0].headers.get('Authorization')).toBe('Bearer t');
    const sent = b.bodies[0] as Record<string, unknown>;
    expect(sent).toMatchObject({
      action: 'ACCOUNT_SUSPENDED', suspension: { ...MESSAGE, length: { value: 3, unit: 'days' } },
    });
    expect(typeof sent.endsAt).toBe('string');
    expect(sent).not.toHaveProperty('recipientPubkey');
  });

  it('uses global fetch when there is no binding', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ text: 'Hi' }));
    const { body } = await call(VALID, env());
    expect(body).toEqual({ text: 'Hi' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('reads end_told for the account', async () => {
    const d = fakeDb({ end_told: 1 });
    const b = binding(() => json({ text: 'Hi' }));
    await call({ pubkey: PK, suspension: { duration: null, message: MESSAGE } }, env({ DB: d.db, MODERATION_API: b.fetcher }));
    expect(d.binds).toEqual([[PK]]);
    expect(b.bodies[0]).toEqual({ action: 'ACCOUNT_SUSPENDED', reason: 'Account suspended by moderator', endDateWithdrawn: true, suspension: MESSAGE });
  });

  it('with lifting off and never told, sends no end and no length', async () => {
    const b = binding(() => json({ text: 'Hi' }));
    await call(VALID, env({ MODERATION_API: b.fetcher, TIMED_SUSPENSION_AUTO_LIFT_ENABLED: undefined }));
    expect(b.bodies[0]).toEqual({ action: 'ACCOUNT_SUSPENDED', reason: 'Account suspended by moderator', suspension: MESSAGE });
  });

  it('with lifting off and told before, sends the withdrawal', async () => {
    const b = binding(() => json({ text: 'Hi' }));
    await call(VALID, env({ DB: fakeDb({ end_told: 1 }).db, MODERATION_API: b.fetcher, TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'false' }));
    expect(b.bodies[0]).toEqual({ action: 'ACCOUNT_SUSPENDED', reason: 'Account suspended by moderator', endDateWithdrawn: true, suspension: MESSAGE });
  });
});

describe('handleSuspensionMessagePreview answers', () => {
  it.each([
    ['an older moderation-service: 200 plain-text banner', () => new Response('Divine moderation service', { status: 200, headers: { 'Content-Type': 'text/plain' } }), 'not_supported'],
    ['200 JSON without text', () => json({ ok: true }), 'not_supported'],
    ['200 JSON with a non-string text', () => json({ text: 5 }), 'not_supported'],
    ['200 JSON null', () => json(null), 'not_supported'],
    ['404', () => new Response('not found', { status: 404 }), 'not_supported'],
    ['405', () => new Response('method not allowed', { status: 405 }), 'not_supported'],
    ['400', () => json({ error: 'drifted' }, 400), 'error'],
    ['401', () => json({ error: 'unauthorized' }, 401), 'error'],
    ['403', () => json({ error: 'forbidden' }, 403), 'error'],
    ['500', () => json({ error: 'preview failed' }, 500), 'error'],
    ['503', () => new Response('unavailable', { status: 503 }), 'error'],
    ['a thrown fetch', () => { throw new TypeError('network down'); }, 'error'],
  ])('answers %s as %s, with 200', async (_name, answer, unavailable) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const b = binding(answer as () => Response);
    const { status, body } = await call(VALID, env({ MODERATION_API: b.fetcher }));
    expect(status).toBe(200);
    expect(body).toEqual({ unavailable });
  });

  it('answers error when moderation-service never answers, within the limit', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = binding(() => new Promise<Response>(() => {}));
    const started = Date.now();
    const { body } = await call(VALID, env({ MODERATION_API: b.fetcher }), upstream(), 50);
    expect(body).toEqual({ unavailable: 'error' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('answers error within the limit when the credential lookup never resolves', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = binding(() => json({ text: 'Hi' }));
    const up = { headers: () => new Promise<Record<string, string> | null>(() => {}), baseUrl: () => BASE };
    const { body } = await call(VALID, env({ MODERATION_API: b.fetcher }), up, 50);
    expect(body).toEqual({ unavailable: 'error' });
  });

  it('answers error when the D1 read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = binding(() => json({ text: 'Hi' }));
    const { body } = await call(VALID, env({ DB: fakeDb('throw').db, MODERATION_API: b.fetcher }));
    expect(body).toEqual({ unavailable: 'error' });
    expect(b.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('answers error with no database', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = binding(() => json({ text: 'Hi' }));
    const { body } = await call(VALID, env({ DB: undefined, MODERATION_API: b.fetcher }));
    expect(body).toEqual({ unavailable: 'error' });
  });

  it('answers error with no credentials', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = binding(() => json({ text: 'Hi' }));
    const { body } = await call(VALID, env({ MODERATION_API: b.fetcher }), upstream(null));
    expect(body).toEqual({ unavailable: 'error' });
    expect(b.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('answers error when the header lookup throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = binding(() => json({ text: 'Hi' }));
    const up = { headers: async () => { throw new Error('SERVICE_API_TOKEN binding exists but resolved to empty'); }, baseUrl: () => BASE };
    const { body } = await call(VALID, env({ MODERATION_API: b.fetcher }), up);
    expect(body).toEqual({ unavailable: 'error' });
  });

  it('keeps the answer out of caches', async () => {
    const b = binding(() => json({ text: 'Hi' }));
    const { res } = await call(VALID, env({ MODERATION_API: b.fetcher }));
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('handleSuspensionMessagePreview logging', () => {
  function spies() {
    return [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
    ];
  }
  const logged = (all: ReturnType<typeof spies>) => all.flatMap(s => s.mock.calls).map(args => args.map(a => {
    if (a instanceof Error) return `${a.name} ${a.message} ${a.stack ?? ''}`;
    return typeof a === 'string' ? a : JSON.stringify(a);
  }).join(' ')).join('\n');

  it.each([
    ['success', () => json({ text: `Hi\n${NOTE}` })],
    ['an upstream 400', () => json({ error: `bad ${NOTE}` }, 400)],
    ['an upstream throw', () => { throw new Error(`boom ${NOTE}`); }],
  ])('never logs the note on %s', async (_name, answer) => {
    const all = spies();
    const b = binding(answer as () => Response);
    await call(VALID, env({ MODERATION_API: b.fetcher }));
    expect(logged(all)).not.toContain('ZEBRA-7731');
  });

  it('never logs the note on a timeout', async () => {
    const all = spies();
    const b = binding(() => new Promise<Response>(() => {}));
    await call(VALID, env({ MODERATION_API: b.fetcher }), upstream(), 20);
    expect(logged(all)).not.toContain('ZEBRA-7731');
  });
});

describe('handleSuspensionMessagePreview status logging', () => {
  it('logs the upstream status of a refusal', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = binding(() => json({ error: 'drifted' }, 400));
    await call(VALID, env({ MODERATION_API: b.fetcher }));
    expect(error.mock.calls.flat().join(' ')).toContain('400');
  });
});
