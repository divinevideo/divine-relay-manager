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
  const limits = limitMs === undefined ? undefined : { credentialsMs: limitMs, answerMs: limitMs };
  const res = await handleSuspensionMessagePreview(req(body), e as never, CORS, up, limits);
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

// Every console call, with each error spelled out in full, as one text.
function captureLogs() {
  const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
  return () => spies.flatMap(s => s.mock.calls).map(args => args.map(a => {
    if (a instanceof Error) return `${a.name} ${a.message} ${a.stack ?? ''}`;
    return typeof a === 'string' ? a : JSON.stringify(a);
  }).join(' ')).join('\n');
}
const never = () => new Promise<never>(() => {});

describe('handleSuspensionMessagePreview when there is no message to show', () => {
  // Each cause's answer and its words in the log, which are the words the moderator is given to send.
  type Case = [name: string, answer: () => Response | Promise<Response>, unavailable: unknown, logged: string];
  it.each<Case>([
    ['an older moderation-service: 200 plain-text banner', () => new Response('Divine moderation service', { status: 200, headers: { 'Content-Type': 'text/plain' } }), { cause: 'no_route' }, 'moderation-service has no preview route'],
    ['200 JSON without text', () => json({ ok: true }), { cause: 'no_route' }, 'moderation-service has no preview route'],
    ['200 JSON with a non-string text', () => json({ text: 5 }), { cause: 'no_route' }, 'moderation-service has no preview route'],
    ['200 JSON null', () => json(null), { cause: 'no_route' }, 'moderation-service has no preview route'],
    ['201, though it carries a text', () => json({ text: 'Hi' }, 201), { cause: 'status', status: 201 }, 'moderation-service answered 201'],
    ['404', () => new Response('not found', { status: 404 }), { cause: 'status', status: 404 }, 'moderation-service answered 404'],
    ['400', () => json({ error: 'drifted' }, 400), { cause: 'status', status: 400 }, 'moderation-service answered 400'],
    ['401', () => json({ error: 'unauthorized' }, 401), { cause: 'status', status: 401 }, 'moderation-service answered 401'],
    ['503', () => new Response('unavailable', { status: 503 }), { cause: 'status', status: 503 }, 'moderation-service answered 503'],
    ['503 with a body that never ends', () => new Response(new ReadableStream({ start() {} }), { status: 503 }), { cause: 'status', status: 503 }, 'moderation-service answered 503'],
    ['a failed call', () => { throw new TypeError('network down'); }, { cause: 'no_answer' }, 'no answer from moderation-service'],
    ['a failed call that names itself a timeout', () => { throw new DOMException('x', 'TimeoutError'); }, { cause: 'no_answer' }, 'no answer from moderation-service'],
    ['a 200 cut off part way', () => new Response(new ReadableStream({ start(c) { c.error(new TypeError('cut off')); } })), { cause: 'no_answer' }, 'no answer from moderation-service'],
    ['no answer in time', never, { cause: 'timeout', seconds: 0.05 }, 'moderation-service timed out after 0.05s'],
    ['a 200 that never ends', () => new Response(new ReadableStream({ start() {} })), { cause: 'timeout', seconds: 0.05 }, 'moderation-service timed out after 0.05s'],
  ])('%s', async (_name, answer, unavailable, words) => {
    const logs = captureLogs();
    const b = binding(answer);
    const { status, body } = await call(VALID, env({ MODERATION_API: b.fetcher }), upstream(), 50);
    expect(status).toBe(200);
    expect(body).toEqual({ unavailable });
    expect(logs()).toContain(words);
  });

  it('gives moderation-service 3 seconds, and says so', async () => {
    const logs = captureLogs();
    vi.useFakeTimers();
    const b = binding(never);
    const answered = call(VALID, env({ MODERATION_API: b.fetcher }));
    await vi.advanceTimersByTimeAsync(2999);
    expect(logs()).toBe('');
    await vi.advanceTimersByTimeAsync(1);
    expect((await answered).body).toEqual({ unavailable: { cause: 'timeout', seconds: 3 } });
    expect(logs()).toContain('moderation-service timed out after 3s');
  });

  it('hangs up on moderation-service once its time is up', async () => {
    captureLogs();
    const b = binding(never);
    await call(VALID, env({ MODERATION_API: b.fetcher }), upstream(), 20);
    expect(b.requests[0].signal.aborted).toBe(true);
  });

  describe('with a slow credential lookup', () => {
    const after = <T>(ms: number, value: T) => new Promise<T>(r => { setTimeout(() => r(value), ms); });
    const slow = (ms: number): PreviewUpstream => ({ headers: () => after(ms, { 'Content-Type': 'application/json' }), baseUrl: () => BASE });

    it('still gives moderation-service its whole 3 seconds', async () => {
      captureLogs();
      vi.useFakeTimers();
      const b = binding(() => after(2900, json({ text: 'Hi' })));
      const answered = call(VALID, env({ MODERATION_API: b.fetcher }), slow(1900));
      await vi.advanceTimersByTimeAsync(4800);
      expect((await answered).body).toEqual({ text: 'Hi' });
    });

    it('blames moderation-service only for its own 3 seconds', async () => {
      const logs = captureLogs();
      vi.useFakeTimers();
      const b = binding(never);
      const answered = call(VALID, env({ MODERATION_API: b.fetcher }), slow(1900));
      await vi.advanceTimersByTimeAsync(4899);
      expect(logs()).toBe('');
      await vi.advanceTimersByTimeAsync(1);
      expect((await answered).body).toEqual({ unavailable: { cause: 'timeout', seconds: 3 } });
    });

    it('gives up on the lookup after 2 seconds, as a relay-manager error, and sends nothing when it comes late', async () => {
      const logs = captureLogs();
      vi.useFakeTimers();
      const b = binding(() => json({ text: 'Hi' }));
      const answered = call(VALID, env({ MODERATION_API: b.fetcher }), slow(2500));
      await vi.advanceTimersByTimeAsync(1999);
      expect(logs()).toBe('');
      await vi.advanceTimersByTimeAsync(1);
      expect((await answered).body).toEqual({ unavailable: { cause: 'internal' } });
      expect(logs()).toBe('[suspensionPreview] relay-manager error (TimeoutError)');
      await vi.advanceTimersByTimeAsync(5000);
      expect(b.fetcher.fetch).not.toHaveBeenCalled();
    });
  });

  type OwnCase = [name: string, over: Record<string, unknown>, up: PreviewUpstream, unavailable: unknown, logged: string];
  it.each<OwnCase>([
    ['no database', { DB: undefined }, upstream(), { cause: 'database' }, 'relay-manager database error'],
    ['a failed record read', { DB: fakeDb('throw').db }, upstream(), { cause: 'database' }, 'relay-manager database error'],
    ['no credentials', {}, upstream(null), { cause: 'no_credentials' }, 'relay-manager has no moderation-service credentials'],
    ['a credential lookup that fails', {}, { headers: async () => { throw new Error('store down'); }, baseUrl: () => BASE }, { cause: 'internal' }, 'relay-manager error'],
    // moderation-service was never asked, so it is not what timed out.
    ['a credential lookup that never ends', {}, { headers: never, baseUrl: () => BASE }, { cause: 'internal' }, 'relay-manager error'],
    ['no moderation-service address', {}, { ...upstream(), baseUrl: () => { throw new Error('MODERATION_ADMIN_URL not configured'); } }, { cause: 'internal' }, 'relay-manager error'],
  ])('%s, without asking moderation-service', async (_name, over, up, unavailable, words) => {
    const logs = captureLogs();
    const b = binding(() => json({ text: 'Hi' }));
    const { status, body } = await call(VALID, env({ MODERATION_API: b.fetcher, ...over }), up, 50);
    expect(status).toBe(200);
    expect(body).toEqual({ unavailable });
    expect(logs()).toContain(words);
    expect(b.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('logs nothing when there is a message, and keeps it out of caches', async () => {
    const logs = captureLogs();
    const b = binding(() => json({ text: `Hi\n${NOTE}` }));
    const { res } = await call(VALID, env({ MODERATION_API: b.fetcher }));
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(logs()).toBe('');
  });
});

describe('handleSuspensionMessagePreview keeps the note to itself', () => {
  // The worst an error can do: carry the note in its name and its message.
  const noteError = () => Object.assign(new Error(`boom ${NOTE}`), { name: `Err ${NOTE}` });
  const noteDb = { prepare: () => { throw noteError(); } };
  it.each([
    ['an upstream refusal that quotes it', () => json({ error: `bad ${NOTE}` }, 400), {}, upstream()],
    ['a 200 that quotes it without a text', () => json({ echo: NOTE }), {}, upstream()],
    ['a failed call', () => { throw noteError(); }, {}, upstream()],
    ['a timeout', never, {}, upstream()],
    ['a failed record read', () => json({ text: 'Hi' }), { DB: noteDb }, upstream()],
    ['a failed credential lookup', () => json({ text: 'Hi' }), {}, { headers: async () => { throw noteError(); }, baseUrl: () => BASE }],
  ])('in %s', async (_name, answer, over, up) => {
    const logs = captureLogs();
    const b = binding(answer as () => Response);
    const { body } = await call(VALID, env({ MODERATION_API: b.fetcher, ...over }), up, 20);
    expect(body).toHaveProperty('unavailable');
    expect(JSON.stringify(body)).not.toContain('ZEBRA-7731');
    expect(logs()).not.toBe('');
    expect(logs()).not.toContain('ZEBRA-7731');
    expect(logs()).not.toContain(PK);
  });

  it('logs the name of an ordinary error, to tell one relay-manager error from another', async () => {
    const logs = captureLogs();
    const up = { headers: async () => { throw new TypeError('x'); }, baseUrl: () => BASE };
    await call(VALID, env(), up);
    expect(logs()).toBe('[suspensionPreview] relay-manager error (TypeError)');
  });
});
