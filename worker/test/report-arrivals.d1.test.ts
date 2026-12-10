// Real-D1 (Miniflare SQLite) validation for the report arrival log (#324).
// The first time the watcher sees a report is the only clock the reporter
// cannot set, so the first write must win and reads must chunk past D1's
// bound-parameter limit.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { ensureSchema } from '../src/db';
import { markReportProcessed, recordReportArrival, readReportArrivals, reportArrivalStatements } from '../src/report-arrivals';

let mf: Miniflare;
let DB: D1Database;

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
  });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
});
afterAll(async () => { await mf?.dispose(); });

beforeEach(async () => {
  await ensureSchema(DB);
  await DB.prepare('DELETE FROM report_arrivals').run();
});

describe('report_arrivals', () => {
  it('ensureSchema is idempotent', async () => {
    await ensureSchema(DB);
    await ensureSchema(DB);
    const row = await DB.prepare(`SELECT name FROM sqlite_master WHERE name = 'report_arrivals'`).first();
    expect(row).not.toBeNull();
  });

  it('keeps the first arrival when the same report is recorded again', async () => {
    await recordReportArrival(DB, 'a', 100);
    await recordReportArrival(DB, 'a', 200);
    expect((await readReportArrivals(DB, ['a'])).get('a')).toBe(100);
  });

  it('reads more ids than one statement holds, skipping unknown ids', async () => {
    const all = Array.from({ length: 250 }, (_, i) => `id${i}`);
    const stored = all.filter((_, i) => i % 2 === 0);
    for (const id of stored) await recordReportArrival(DB, id, 7);
    const found = await readReportArrivals(DB, all);
    expect([...found.keys()].sort()).toEqual([...stored].sort());
    expect(found.get('id0')).toBe(7);
    expect(found.has('id1')).toBe(false);
  });

  it('returns an empty map for no ids', async () => {
    expect((await readReportArrivals(DB, [])).size).toBe(0);
  });

  // The feed reads arrivals for every report it walks (thousands of ids), so
  // the chunks go to D1 in one batch rather than one round trip each.
  it('sends every chunk in one batch, and no query at all for no ids', async () => {
    const all = Array.from({ length: 250 }, (_, i) => `id${i}`);
    for (const id of all.filter((_, i) => i % 3 === 0)) await recordReportArrival(DB, id, 9);
    const batches: number[] = [];
    let singles = 0;
    // Real statements, so DB.batch accepts them; only their one-at-a-time
    // runners are wrapped to count.
    const countRunners = (stmt: D1PreparedStatement) => {
      const s = stmt as unknown as Record<string, (...a: unknown[]) => unknown>;
      for (const name of ['all', 'first', 'run', 'raw']) {
        const original = s[name].bind(stmt);
        s[name] = (...a: unknown[]) => { singles += 1; return original(...a); };
      }
      return stmt;
    };
    const counting = {
      prepare: (sql: string) => {
        const stmt = DB.prepare(sql);
        const bind = stmt.bind.bind(stmt);
        (stmt as unknown as { bind: unknown }).bind = (...args: unknown[]) => countRunners(bind(...args));
        return countRunners(stmt);
      },
      batch: (stmts: D1PreparedStatement[]) => {
        batches.push(stmts.length);
        return DB.batch(stmts);
      },
    } as unknown as D1Database;

    const found = await readReportArrivals(counting, all);
    expect(batches).toEqual([3]);
    expect(singles).toBe(0);
    expect(found).toEqual(await readReportArrivals(DB, all));
    expect(found.size).toBe(84);

    await readReportArrivals(counting, []);
    expect(batches).toEqual([3]);
  });

  it('reportArrivalStatements chunks writes within 100 bound parameters and preserves first arrival', async () => {
    await recordReportArrival(DB, 'id0', 50);
    const ids = Array.from({ length: 120 }, (_, i) => `id${i}`);
    const stmts = reportArrivalStatements(DB, ids, 200);
    expect(stmts).toHaveLength(3);
    await DB.batch(stmts);
    const found = await readReportArrivals(DB, ids);
    expect(found.size).toBe(120);
    expect(found.get('id0')).toBe(50);
    expect(found.get('id119')).toBe(200);
  });

  const processedAt = async (id: string) =>
    (await DB.prepare('SELECT processed_at FROM report_arrivals WHERE report_id = ?').bind(id).first<{ processed_at: number | null }>())?.processed_at;

  it('reportArrivalStatements stamps rows processed within 100 bound parameters when asked', async () => {
    const ids = Array.from({ length: 70 }, (_, i) => `h${i}`);
    await DB.batch(reportArrivalStatements(DB, ids, 300, 301));
    expect(await processedAt('h0')).toBe(301);
    expect(await processedAt('h69')).toBe(301);
    await DB.batch(reportArrivalStatements(DB, ['plain'], 300));
    expect(await processedAt('plain')).toBeNull();
  });

  it('keeps the first processed stamp', async () => {
    await recordReportArrival(DB, 'a', 100);
    await markReportProcessed(DB, 'a', 110);
    await markReportProcessed(DB, 'a', 120);
    expect(await processedAt('a')).toBe(110);
  });
});
