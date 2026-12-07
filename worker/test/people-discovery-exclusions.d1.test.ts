import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import { runRetentionDisposal } from '../src/retention';
import { handleProtectedMinorServiceRoute, createSubjectWithBinding, clearSubject, approvalRegistryStatements, backfillProtectedMinorSubjects, type ProtectedMinorEnv } from '../src/protected-minors';

const keys = Array.from({ length: 24 }, (_, index) => (index + 1).toString(16).padStart(2, '0').repeat(32));
const path = '/api/internal/protected-minors/discovery-exclusions';
let mf: Miniflare;
let DB: D1Database;
const env = (): ProtectedMinorEnv => ({ DB, PROTECTED_MINOR_SERVICE_TOKEN: 'test-service-token', KEYCAST_URL: 'https://keycast.example', KEYCAST_SERVICE_TOKEN: 'test-keycast-token' });
const call = (pubkeys: unknown, headers: HeadersInit = { Authorization: 'Bearer test-service-token' }) => handleProtectedMinorServiceRoute(new Request(`https://api.example${path}`, { method: 'POST', headers, body: JSON.stringify({ pubkeys }) }), path, env(), {});

beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };', compatibilityDate: '2024-12-01', compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'] });
  DB = await mf.getD1Database('DB') as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => mf.dispose());
afterEach(() => vi.unstubAllGlobals());
beforeEach(async () => {
  for (const table of ['retention_alert_state', 'retention_legal_holds', 'protected_minor_projection_jobs', 'protected_minor_provisioning_operations']) {
    await DB.prepare(`DELETE FROM ${table}`).run();
  }
  await DB.prepare('DELETE FROM protected_minor_account_bindings').run();
  await DB.prepare('DELETE FROM protected_minor_subjects').run();
  await DB.prepare('DELETE FROM age_review_cases').run();
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const pubkey = input.split('/').at(-2);
    return Response.json({ pubkey, status: 'active', verified_minor: false });
  }));
});

describe('people discovery exclusions', () => {
  it('excludes registry, historical approval and consent records without returning case data', async () => {
    await createSubjectWithBinding(DB, crypto.randomUUID(), keys[0]);
    for (const [pubkey, resolution, via] of [[keys[1], 'approved_minor', 'report'], [keys[2], null, 'minor_onboarding'], [keys[3], null, 'report'], [keys[4], 'not_minor', 'report']]) {
      await DB.prepare("INSERT INTO age_review_cases (id,pubkey,state,suspected_age_band,clear_resolution,created_via) VALUES (?,?,'cleared','age_13_15',?,?)").bind(crypto.randomUUID(), pubkey, resolution, via).run();
    }
    const response = await call(keys.slice(0, 6));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ excluded_pubkeys: keys.slice(0, 4) });
    expect(vi.mocked(fetch).mock.calls).toHaveLength(2);
  });

  it('excludes a hosted protected account while allowing a known absent hosted account', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => input.includes(keys[0])
      ? Response.json({ pubkey: keys[0], status: 'active', verified_minor: true })
      : new Response('User not found', { status: 404 })));
    const response = await call(keys.slice(0, 2));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ excluded_pubkeys: [keys[0]] });
  });

  it.each([{}, { verified_minor: false }, { pubkey: keys[0], verified_minor: 'false' }, { pubkey: keys[1], verified_minor: false }])('refuses indeterminate Keycast classification %j', async (body) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(body)));
    const response = await call([keys[0]]);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'service_unavailable' });
  });

  it.each([401, 404, 500])('refuses a Keycast %i without a recognized absent-user answer', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unavailable', { status })));
    expect((await call([keys[0]])).status).toBe(503);
  });

  it('requires service authorization and bounded canonical input before any account lookup', async () => {
    expect((await call([keys[0]], {})).status).toBe(401);
    for (const invalid of [null, ['AB'.repeat(32)], ['short'], [...keys, 'ff'.repeat(32)]]) {
      expect((await call(invalid)).status).toBe(400);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('deduplicates and rechecks classifications on every request', async () => {
    const first = await call([keys[0], keys[0]]);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ excluded_pubkeys: [] });
    await createSubjectWithBinding(DB, crypto.randomUUID(), keys[0]);
    const next = await call([keys[0]]);
    expect(await next.json()).toEqual({ excluded_pubkeys: [keys[0]] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('excludes a key whose approval commits while a late clear unflags Keycast', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      await createSubjectWithBinding(DB, crypto.randomUUID(), keys[0]);
      return Response.json({ pubkey: keys[0], status: 'active', verified_minor: false });
    }));
    const response = await call([keys[0]]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ excluded_pubkeys: [keys[0]] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps an actual clearance effective after registry retention disposal', async () => {
    const caseId = crypto.randomUUID();
    await DB.prepare("INSERT INTO age_review_cases (id,pubkey,state,suspected_age_band,clear_resolution,updated_at) VALUES (?,?,'cleared','age_13_15','approved_minor',datetime('now','-90 days'))").bind(caseId, keys[0]).run();
    const { subjectId } = await createSubjectWithBinding(DB, caseId, keys[0]);
    expect(await clearSubject(DB, keys[0], undefined, 'false_positive')).toMatchObject({ success: true });
    expect(await DB.prepare('SELECT discovery_clearance_recorded FROM age_review_cases WHERE id = ?').bind(caseId).first()).toEqual({ discovery_clearance_recorded: 1 });
    await DB.prepare("UPDATE protected_minor_subjects SET cleared_at = datetime('now','-40 days') WHERE subject_id = ?").bind(subjectId).run();
    await DB.prepare("UPDATE protected_minor_account_bindings SET unbound_at = datetime('now','-40 days') WHERE subject_id = ?").bind(subjectId).run();
    await DB.prepare("UPDATE protected_minor_projection_jobs SET state = 'complete', updated_at = datetime('now','-40 days') WHERE subject_id = ?").bind(subjectId).run();
    expect(await runRetentionDisposal({ DB })).toMatchObject({ bindingsDeleted: 1, subjectsDeleted: 1 });
    expect(await DB.prepare('SELECT id FROM age_review_cases WHERE id = ?').bind(caseId).first()).toEqual({ id: caseId });
    expect(await (await call([keys[0]])).json()).toEqual({ excluded_pubkeys: [] });
  });

  it('records clearance for replaced keys and resets it only on a landed reapproval', async () => {
    const caseIds = keys.slice(0, 2).map(() => crypto.randomUUID());
    for (const [i, key] of keys.slice(0, 2).entries()) {
      await DB.prepare("INSERT INTO age_review_cases (id,pubkey,state,clear_resolution,version) VALUES (?,?,'cleared','approved_minor',2)").bind(caseIds[i], key).run();
    }
    const { subjectId } = await createSubjectWithBinding(DB, caseIds[0], keys[0]);
    await DB.prepare("UPDATE protected_minor_account_bindings SET unbound_at = datetime('now','-1 day') WHERE subject_id = ?").bind(subjectId).run();
    await DB.prepare('INSERT INTO protected_minor_account_bindings (id,subject_id,pubkey,bound_at) VALUES (?,?,?,CURRENT_TIMESTAMP)').bind(crypto.randomUUID(), subjectId, keys[1]).run();
    expect(await clearSubject(DB, keys[0], undefined, 'false_positive')).toMatchObject({ success: true });
    expect((await DB.prepare('SELECT discovery_clearance_recorded FROM age_review_cases').all()).results).toEqual([{ discovery_clearance_recorded: 1 }, { discovery_clearance_recorded: 1 }]);
    await DB.batch(approvalRegistryStatements(DB, { caseId: caseIds[1], pubkey: keys[1], landedVersion: 3, now: new Date().toISOString() }));
    expect(await DB.prepare('SELECT discovery_clearance_recorded FROM age_review_cases WHERE id = ?').bind(caseIds[1]).first()).toEqual({ discovery_clearance_recorded: 1 });
    await DB.batch(approvalRegistryStatements(DB, { caseId: caseIds[1], pubkey: keys[1], landedVersion: 2, now: new Date().toISOString() }));
    await ensureSchema(DB);
    expect(await DB.prepare('SELECT discovery_clearance_recorded FROM age_review_cases WHERE id = ?').bind(caseIds[1]).first()).toEqual({ discovery_clearance_recorded: 0 });
    expect(await (await call([keys[1]])).json()).toEqual({ excluded_pubkeys: [keys[1]] });
  });

  it('does not record a clearance blocked by a newer approval', async () => {
    const denied = crypto.randomUUID();
    const approved = crypto.randomUUID();
    await DB.prepare("INSERT INTO age_review_cases (id,pubkey,state,updated_at) VALUES (?,?,'denied_closed','2026-01-01T00:00:00Z')").bind(denied, keys[0]).run();
    await DB.prepare("INSERT INTO age_review_cases (id,pubkey,state,clear_resolution,updated_at) VALUES (?,?,'cleared','approved_minor','2026-01-02T00:00:00Z')").bind(approved, keys[0]).run();
    const { subjectId } = await createSubjectWithBinding(DB, approved, keys[0]);
    expect(await clearSubject(DB, keys[0], undefined, 'age_review_denied', subjectId, denied)).toMatchObject({ success: true, keptActive: true });
    expect(await DB.prepare('SELECT discovery_clearance_recorded FROM age_review_cases WHERE id = ?').bind(approved).first()).toEqual({ discovery_clearance_recorded: 0 });
    expect(await (await call([keys[0]])).json()).toEqual({ excluded_pubkeys: [keys[0]] });
  });

  it('repairs retained legacy clearances without applying them to newer active lifecycles', async () => {
    for (const key of keys.slice(0, 2)) {
      const caseId = crypto.randomUUID();
      await DB.prepare("INSERT INTO age_review_cases (id,pubkey,state,clear_resolution,updated_at) VALUES (?,?,'cleared','approved_minor','2026-01-01T00:00:00Z')").bind(caseId, key).run();
      const { subjectId } = await createSubjectWithBinding(DB, caseId, key);
      await clearSubject(DB, key, undefined, 'false_positive');
      await DB.prepare('UPDATE age_review_cases SET discovery_clearance_recorded = 0 WHERE id = ?').bind(caseId).run();
      await DB.prepare("UPDATE protected_minor_subjects SET cleared_at = '2026-01-02T00:00:00Z' WHERE subject_id = ?").bind(subjectId).run();
    }
    await createSubjectWithBinding(DB, crypto.randomUUID(), keys[1]);
    await ensureSchema(DB);
    await ensureSchema(DB);
    expect((await DB.prepare('SELECT pubkey,discovery_clearance_recorded FROM age_review_cases ORDER BY pubkey').all()).results).toEqual([{ pubkey: keys[0], discovery_clearance_recorded: 1 }, { pubkey: keys[1], discovery_clearance_recorded: 0 }]);
  });

  it('records legacy onboarding clearance during backfill', async () => {
    await DB.prepare("INSERT INTO age_review_cases (id,pubkey,state,created_via,created_at,updated_at) VALUES (?,?,'cleared','minor_onboarding','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'), (?,?,'denied_closed','report','2026-01-02T00:00:00Z','2026-01-02T00:00:00Z')").bind(crypto.randomUUID(), keys[0], crypto.randomUUID(), keys[0]).run();
    expect(await backfillProtectedMinorSubjects(DB)).toMatchObject({ created: 1 });
    expect(await DB.prepare("SELECT discovery_clearance_recorded FROM age_review_cases WHERE state = 'cleared'").first()).toEqual({ discovery_clearance_recorded: 1 });
    expect(await (await call([keys[0]])).json()).toEqual({ excluded_pubkeys: [] });
  });

  it('bounds concurrent Keycast lookups', async () => {
    let active = 0;
    let peak = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      active++;
      peak = Math.max(active, peak);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return Response.json({ pubkey: input.split('/').at(-2), verified_minor: false });
    }));
    const response = await call(keys);
    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(24);
    expect(peak).toBeLessThanOrEqual(4);
  });
});
