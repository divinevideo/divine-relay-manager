import { Miniflare } from 'miniflare';
import { nip19 } from 'nostr-tools';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { ensureSchema } from '../src/db';
import { handleGetAgeReviewCases, handleSearchAgeReviewCases } from '../src/age-review';
import { partialEnv } from '../src/test-helpers/partial-env';

let mf: Miniflare;
let DB: D1Database;
const pk = 'ab'.repeat(32);
const requester = { id: 8, role: 'end-user', external_id: nip19.npubEncode(pk) };
const ticket = { id: 123, requester_id: 8, submitter_id: 8, is_public: true,
  tags: ['age_check_response'], created_at: new Date(Date.now() - 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z') };
const lookup = vi.fn<typeof fetch>();
const mock = (t = {}, user = {}) => lookup.mockImplementation(async input => {
  const path = new URL(String(input)).pathname;
  if (path === '/api/v2/tickets/123') return Response.json({ ticket: { ...ticket, ...t } });
  if (path === '/api/v2/users/8') return Response.json({ user: { ...requester, ...user } });
  return new Response(null, { status: 404 });
});
function deliver(key = 'test-key', ticket_id = '123') {
  return worker.fetch(new Request('https://example.test/api/zendesk/age-check-reply', {
    method: 'POST', headers: { 'X-Webhook-Key': key }, body: JSON.stringify({ ticket_id }),
  }), partialEnv<Parameters<typeof worker.fetch>[1]>({
    DB, ZENDESK_AGE_CHECK_WEBHOOK_SECRET: 'test-key', ZENDESK_AGE_REVIEW_WEBHOOK_SECRET: 'parent',
    ZENDESK_EMAIL: 'support@example.test', ZENDESK_SUBDOMAIN: 'example', ZENDESK_API_TOKEN: 'stub',
  }), {} as ExecutionContext);
}
const row = () => DB.prepare("SELECT * FROM age_review_cases WHERE id='first'").first();
beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response(); } };',
    compatibilityDate: '2024-12-01', d1Databases: ['DB'] });
  DB = await mf.getD1Database('DB') as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => mf.dispose());
beforeEach(async () => {
  await DB.prepare('DELETE FROM age_review_cases').run();
  await DB.prepare(`INSERT INTO age_review_cases
    (id, pubkey, state, suspected_age_band, created_via, age_check_status, age_check_at, deadline_at)
    VALUES ('first', ?, 'open_reported', 'age_13_15', 'private_report', 'sent', datetime('now','-49 hours'), datetime('now','+6 days'))`).bind(pk).run();
  lookup.mockReset();
  mock();
  vi.stubGlobal('fetch', lookup);
});
afterEach(() => { vi.unstubAllGlobals(); });

it('requires separate authentication and a strict ticket ID before lookup', async () => {
  expect((await deliver('parent')).status).toBe(401);
  expect((await deliver('test-key', '123abc')).status).toBe(400);
  expect(lookup).not.toHaveBeenCalled();
});

it('links only a candidate once and leaves the parent flow and case clock alone', async () => {
  const before = await row();
  expect((await deliver()).status).toBe(200);
  expect((await deliver()).status).toBe(200);
  expect(await row()).toMatchObject({ ...before, age_check_ticket_id: 123, version: 1 });
  expect(lookup).toHaveBeenCalledWith(
    'https://example.zendesk.com/api/v2/tickets/123',
    expect.objectContaining({ redirect: 'manual' }),
  );
  expect(lookup).toHaveBeenCalledWith(
    'https://example.zendesk.com/api/v2/users/8',
    expect.objectContaining({ redirect: 'manual' }),
  );
});

it.each([
  [{ tags: [] }, {}], [{ is_public: false }, {}], [{ submitter_id: 9 }, {}],
  [{ created_at: '2022-01-01T00:00:00Z' }, {}], [{ created_at: '2999-01-01T00:00:00Z' }, {}],
  [{ id: 124 }, {}], [{}, { external_id: nip19.npubEncode('de'.repeat(32)) }],
  [{}, { id: 99 }], [{}, { role: 'agent' }], [{}, { external_id: pk }],
])('ignores unrelated or ambiguous tickets %j %j', async (t, user) => {
  const before = await row();
  mock(t, user);
  expect((await deliver()).status).toBe(200);
  expect(await row()).toEqual(before);
});

it('leaves a failed or redirected lookup retryable', async () => {
  lookup.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect((await deliver()).status).toBe(503);
  expect((await row())?.age_check_ticket_id).toBeNull();

  lookup.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: 'https://other.example/' } }));
  expect((await deliver()).status).toBe(503);
  expect((await row())?.age_check_ticket_id).toBeNull();
});

it.each(["state='cleared'", "age_check_status='unknown'", "age_check_ticket_id=456", "zendesk_ticket_id=123", "redacted_at=CURRENT_TIMESTAMP"])('preserves %s', async change => {
  await DB.prepare('UPDATE age_review_cases SET ' + change).run();
  const before = await row();
  expect((await deliver()).status).toBe(200);
  expect(await row()).toEqual(before);
});

it('keeps urgent work first, then possible replies and older unmatched contacts before ordinary cases', async () => {
  await DB.prepare(`INSERT INTO age_review_cases
    (id,pubkey,state,suspected_age_band,age_check_status,age_check_at,age_check_ticket_id,deadline_at)
    VALUES ('urgent','b','open_reported','age_13_15',NULL,NULL,NULL,datetime('now','+1 day')),
      ('new','c','open_reported','age_13_15','sent',datetime('now','-47 hours'),NULL,datetime('now','+3 days')),
      ('reply','d','open_reported','age_13_15','sent',datetime('now','-2 hours'),456,datetime('now','+7 days'))`).run();
  const response = await handleGetAgeReviewCases(new Request('https://example.test/?state=active'), partialEnv<Parameters<typeof handleGetAgeReviewCases>[1]>({ DB }), {});
  const { cases } = await response.json() as { cases: { id: string; age_check_followup: number }[] };
  expect(cases.map(c => c.id)).toEqual(['urgent','reply','first','new']);
  expect(cases.filter(c => c.age_check_followup).map(c => c.id)).toEqual(['first']);

  const searchRes = await handleSearchAgeReviewCases(
    new Request('https://example.test/search', { method: 'POST', body: JSON.stringify({ q: pk }) }),
    partialEnv<Parameters<typeof handleSearchAgeReviewCases>[1]>({ DB }),
    {},
  );
  const searched = await searchRes.json() as { cases: { id: string; age_check_followup: number }[] };
  expect(searched.cases.map(c => ({ id: c.id, age_check_followup: c.age_check_followup }))).toEqual([
    { id: 'first', age_check_followup: 1 },
  ]);
});
