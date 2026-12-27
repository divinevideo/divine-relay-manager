import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { publishAppealDecisions } from '../src/appeal-queue';
import { ensureSchema } from '../src/db';
import { partialEnv } from '../src/test-helpers/partial-env';

const endpoint = 'https://brain.admin.divine.video/webhooks/ops/decisions';
const settings = {
  OPS_AGENT_WRITES_ENABLED: 'true', OPS_DECISION_QUEUE_URL: endpoint, OPS_APPEALS_QUEUE_TOKEN: 'producer-test',
  AGE_REVIEW_AGENT_KEYS: JSON.stringify({ intake: 'intake-test' }),
};
let mf: Miniflare;
let DB: D1Database;
const calls: RequestInit[] = [];
const start = () => worker.fetch(new Request('https://example.test/api/internal/age-review/mark_appealed', {
  method: 'POST', headers: { Authorization: 'Bearer intake-test' },
  body: JSON.stringify({ case_id: 'private-case', source_link: 'https://example.test/private-ticket' }),
}), partialEnv<Parameters<typeof worker.fetch>[1]>({ ...settings, DB }), {} as ExecutionContext);
const flush = () => publishAppealDecisions({ ...settings, DB });
beforeAll(async () => {
  // Node accepts redirect modes that workerd rejects. Construct the
  // producer's requests in the configured runtime without sending them.
  mf = new Miniflare({
    modules: true, compatibilityDate: '2024-12-01', d1Databases: ['DB'],
    script: `export default { async fetch(req) {
      const init = await req.json();
      return new Response(new Request('https://example.test/', init).redirect);
    } }`,
  });
  DB = await mf.getD1Database('DB') as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => { await mf.dispose(); });
beforeEach(async () => {
  calls.length = 0;
  await DB.prepare('DELETE FROM age_review_appeal_queue').run();
  await DB.prepare('DELETE FROM age_review_cases').run();
  await DB.prepare("INSERT INTO age_review_cases (id, pubkey) VALUES ('private-case','private-pubkey')").run();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(url).toBe(endpoint);
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer producer-test');
    if (init?.method === 'POST') {
      calls.push(init);
      return Response.json({ changed: true }, { status: 202 });
    }
    expect(new Headers(init?.headers).get('Cache-Control')).toBe('no-store');
    return Response.json({ enabled: true });
  });
});
afterEach(() => { vi.restoreAllMocks(); });

it('refuses agent writes by default, for an untrusted destination or when Brain is disabled', async () => {
  for (const overrides of [
    { OPS_APPEALS_CF_CLIENT_ID: 'id' }, { OPS_APPEALS_CF_CLIENT_SECRET: 'secret' },
    { OPS_APPEALS_CF_CLIENT_ID: 'id', OPS_APPEALS_CF_CLIENT_SECRET: ' ' },
    { OPS_AGENT_WRITES_ENABLED: undefined }, { OPS_APPEALS_QUEUE_TOKEN: '' },
    { OPS_DECISION_QUEUE_URL: endpoint + '?other' }, { OPS_DECISION_QUEUE_URL: 'https://example.test/webhooks/ops/decisions' },
  ]) {
    const res = await worker.fetch(new Request('https://example.test/api/internal/age-review/add_case_note', {
      method: 'POST', headers: { Authorization: 'Bearer intake-test' },
      body: JSON.stringify({ case_id: 'private-case', text: 'private-note' }),
    }), partialEnv<Parameters<typeof worker.fetch>[1]>({ ...settings, ...overrides, DB }), {} as ExecutionContext);
    expect(res.status).toBe(503);
  }
  expect(fetch).not.toHaveBeenCalled();
  for (const response of [Response.json({ enabled: false }), new Response(null, { status: 302 }), new Response('bad'), new Response('{"enabled":true}')]) {
    vi.mocked(fetch).mockResolvedValueOnce(response);
    expect((await start()).status).toBe(503);
  }
  expect((await DB.prepare('SELECT * FROM age_review_activity').all()).results).toHaveLength(0);
});

it.each(['undo', 'cleared', 'denied_closed'])('publishes opaque open, overdue and resolved observations for %s', async state => {
  expect((await start()).status).toBe(200);
  await flush();
  expect((await start()).status).toBe(200);
  await flush();
  expect(calls).toHaveLength(1);
  const first = JSON.parse(String(calls[0].body));
  const deadline = await DB.prepare('SELECT appeal_deadline_at FROM age_review_cases').first('appeal_deadline_at');
  expect(first).toEqual({
    key: expect.stringMatching(/^appeals:[a-f0-9]{32}$/), decision: 'Review an appeal in Relay Manager.',
    consequence: 'Only a moderator can act in Relay Manager.', kind: 'prohibited',
    source_url: 'https://relay.admin.divine.video/age-review', status: 'open', tier: 'today',
    deadline, observed_at: expect.stringMatching(/Z$/),
  });
  await DB.prepare("UPDATE age_review_cases SET appeal_deadline_at = '2020-01-01T00:00:00.000Z'").run();
  await flush();
  const overdue = JSON.parse(String(calls[1].body));
  expect(overdue).toMatchObject({ key: first.key, tier: 'interrupt_now', status: 'open' });
  expect(overdue.observed_at > first.observed_at).toBe(true);
  await DB.prepare('UPDATE age_review_cases SET state = ?, appeal_deadline_at = NULL, appeal_pause_from = NULL')
    .bind(state === 'undo' ? 'open_reported' : state).run();
  await flush();
  const closed = JSON.parse(String(calls[2].body));
  expect(closed).toMatchObject({ key: first.key, status: 'resolved', deadline: null, kind: 'prohibited' });
  expect(closed.observed_at > overdue.observed_at).toBe(true);
  await flush();
  expect(calls).toHaveLength(3);
});

it('keeps a failed delivery for retry and never publishes while disabled', async () => {
  await start();
  await publishAppealDecisions({ ...settings, DB, OPS_AGENT_WRITES_ENABLED: 'false' });
  expect(calls).toHaveLength(0);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ enabled: true })).mockResolvedValueOnce(new Response(null, { status: 503 }));
  await flush();
  await DB.prepare("UPDATE age_review_appeal_queue SET retry_at = datetime('now')").run();
  await flush();
  expect(calls).toHaveLength(1);
});

it('stops a batch if the queue becomes unavailable', async () => {
  await start();
  await DB.prepare('UPDATE age_review_cases SET appeal_deadline_at = NULL').run();
  await DB.prepare("UPDATE age_review_cases SET appeal_deadline_at = '2099-01-01T00:00:00.000Z'").run();
  vi.mocked(fetch).mockClear().mockResolvedValueOnce(Response.json({ enabled: true }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  await flush();
  expect(fetch).toHaveBeenCalledTimes(2); // one GET and one POST
  expect((await DB.prepare('SELECT key FROM age_review_appeal_queue WHERE retry_at IS NOT NULL').all()).results).toHaveLength(2);
});

it('a delayed ack cannot remove an undo or a new appeal', async () => {
  await start();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ enabled: true })).mockImplementationOnce(async (_, init) => {
    calls.push(init!);
    await DB.prepare("UPDATE age_review_cases SET appeal_deadline_at = NULL, appeal_pause_from = NULL").run();
    await DB.prepare("UPDATE age_review_cases SET appeal_deadline_at = '2099-01-01T00:00:00.000Z'").run();
    return Response.json({ changed: false }, { status: 202 });
  });
  await flush();
  await flush();
  expect(calls).toHaveLength(3);
  const [first, ...next] = calls.map(call => JSON.parse(String(call.body)));
  expect(next).toContainEqual(expect.objectContaining({ key: first.key, status: 'resolved' }));
  expect(next).toContainEqual(expect.objectContaining({ key: expect.not.stringMatching(first.key), status: 'open' }));
});

it('sends only the dedicated Access pair to the pinned destination on both requests', async () => {
  await start();
  const producer = { ...settings, DB, OPS_APPEALS_CF_CLIENT_ID: 'test-client',
    OPS_APPEALS_CF_CLIENT_SECRET: { get: async () => 'test-secret' } };
  vi.mocked(fetch).mockClear();
  await publishAppealDecisions({ ...producer, OPS_DECISION_QUEUE_URL: endpoint + '/other' });
  expect(fetch).not.toHaveBeenCalled();
  await publishAppealDecisions(producer);
  expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
  for (const [url, init] of vi.mocked(fetch).mock.calls) {
    expect(url).toBe(endpoint);
    const checked = await mf.dispatchFetch('https://example.test/', {
      method: 'POST', body: JSON.stringify({ method: init?.method, redirect: init?.redirect }),
    });
    expect(await checked.text()).toBe('manual');
    const headers = new Headers(init?.headers);
    expect(headers.get('CF-Access-Client-Id')).toBe('test-client');
    expect(headers.get('CF-Access-Client-Secret')).toBe('test-secret');
  }
});

it.each(['open', 'resolved'])('keeps %s observations until Brain confirms persistence', async state => {
  await start();
  if (state === 'resolved') await DB.prepare('UPDATE age_review_cases SET appeal_deadline_at = NULL').run();
  const pending = () => DB.prepare('SELECT COUNT(*) FROM age_review_appeal_queue WHERE retry_at IS NOT NULL').first('COUNT(*)');
  for (const response of [
    new Response(null, { status: 307 }), new Response('login'), new Response(null, { status: 204 }), Response.json({ changed: true }),
    new Response('{"changed":true}', { status: 202 }), Response.json({ changed: 1 }, { status: 202 }),
  ]) {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ enabled: true })).mockResolvedValueOnce(response);
    await flush();
    expect(await pending()).toBe(1);
    await DB.prepare('UPDATE age_review_appeal_queue SET retry_at = CURRENT_TIMESTAMP').run();
  }
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ enabled: true })).mockResolvedValueOnce(
    new Response('{"changed":false}', { status: 202, headers: { 'Content-Type': 'application/json; charset=utf-8' } }),
  );
  await flush();
  expect(await pending()).toBe(0);
});
