// Real-D1 (Miniflare SQLite) validation of the report index and resolution label tables.
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ensureSchema } from '../src/db';

const TABLES = ['report_index', 'report_index_refs', 'report_index_meta', 'resolution_labels'];

const miniflareOptions = {
  modules: true,
  script: 'export default { fetch() { return new Response("ok"); } };',
  compatibilityDate: '2024-12-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
};

let mf: Miniflare;
let DB: D1Database;

beforeAll(async () => {
  mf = new Miniflare(miniflareOptions);
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => { await mf?.dispose(); });

// sqlite_master.sql retains source formatting. Keep quoted text verbatim because
// whitespace, punctuation and comment markers inside it can change the schema.
const quotedSql = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/.source;
const commentsOrQuotedSql = new RegExp(`${quotedSql}|--[^\\n]*|/\\*[\\s\\S]*?\\*/`, 'g');
const sqlSpace = '[ \\t\\r\\n\\f]';
const layoutOrQuotedSql = new RegExp(`${quotedSql}|${sqlSpace}*([(),])${sqlSpace}*|(${sqlSpace}+)`, 'g');

const normalizeSql = (sql: string) =>
  sql
    .replace(commentsOrQuotedSql, part => part.startsWith('--') || part.startsWith('/*') ? ' ' : part)
    .replace(layoutOrQuotedSql, (part, punctuation, space) => punctuation ?? (space ? ' ' : part))
    .replace(/^ | $/g, '');

const loadMigration = async (db: D1Database) => {
  const sql = readFileSync(new URL('../migrations/0022_report_index.sql', import.meta.url), 'utf8');
  await db.batch(sql.replace(/^\s*--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
};

// Objects defined in a database, keyed type:name. With `onlyTables` the result is limited to those tables and
// their indexes. SQLite internals (sqlite_*) and Miniflare/D1 bookkeeping (_cf_*) are never schema under test.
const schemaSql = async (d: D1Database, onlyTables?: string[]) => {
  const rows = (await d.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
    ORDER BY name`).all()).results as { type: string; name: string; tbl_name: string; sql: string }[];
  return new Map(rows.filter(r => !onlyTables || onlyTables.includes(r.tbl_name))
    .map(r => [`${r.type}:${r.name}`, normalizeSql(r.sql)]));
};

const insertReport = (source: string, hidden: string | null = null) =>
  DB.prepare(`INSERT INTO report_index (report_id, created_at, reporter_pubkey, source, indexed_at, hidden_reason)
    VALUES (?, 1, 'a', ?, 1, ?)`).bind(`r-${Math.random()}`, source, hidden).run();

describe('report index schema', () => {
  it('ensureSchema creates the four report-index tables and is idempotent', async () => {
    await ensureSchema(DB);
    await ensureSchema(DB);
    for (const t of TABLES) {
      expect(await DB.prepare(`SELECT name FROM sqlite_master WHERE name = ?`).bind(t).first()).not.toBeNull();
    }
  });

  it('migration 0022 produces the same columns as ensureSchema', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigration(db2);
      const info = async (d: D1Database, t: string) =>
        (await d.prepare(`SELECT name, type, "notnull" AS nn, dflt_value, pk FROM pragma_table_info('${t}')`).all()).results;
      for (const t of TABLES) {
        const fromMigration = await info(db2, t);
        expect(fromMigration.length).toBeGreaterThan(0);
        expect(fromMigration).toEqual(await info(DB, t));
      }
      const idx = async (d: D1Database) =>
        (await d.prepare(`SELECT name FROM pragma_index_list('report_index') ORDER BY name`).all()).results;
      const names = (await idx(db2)).map(r => r.name);
      expect(names).toEqual(expect.arrayContaining(['idx_report_index_created', 'idx_report_index_target', 'idx_report_index_live']));
      expect(names).toEqual((await idx(DB)).map(r => r.name));
    } finally { await fresh.dispose(); }
  });

  it('migration 0022 and ensureSchema create identical normalized DDL for every table and index', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigration(db2);
      // A fresh DB holds only the migration's objects, so the migration side is unfiltered: a table added only
      // to the migration shows up here. ensureSchema also creates unrelated tables, so that side is limited to
      // the tables the migration defines. The maps must then match exactly in both directions.
      const fromMigration = await schemaSql(db2);
      const migrationTables = [...fromMigration.keys()].filter(k => k.startsWith('table:')).map(k => k.slice(6));
      const fromEnsure = await schemaSql(DB, migrationTables);
      expect([...fromMigration.keys()].filter(k => k.startsWith('table:'))).toEqual(
        expect.arrayContaining(TABLES.map(t => `table:${t}`)));
      expect([...fromMigration.keys()].filter(k => k.startsWith('index:'))).toEqual(
        expect.arrayContaining(['index:idx_report_index_created', 'index:idx_report_index_target', 'index:idx_report_index_live']));
      expect([...fromEnsure.keys()].sort()).toEqual([...fromMigration.keys()].sort());
      expect(Object.fromEntries(fromEnsure)).toEqual(Object.fromEntries(fromMigration));
    } finally { await fresh.dispose(); }
  });

  it('normalizeSql ignores layout and comments outside quoted SQL', () => {
    expect(normalizeSql('CREATE TABLE t (\n  a TEXT /* note */ NOT NULL, -- note\n  "b" INTEGER )'))
      .toBe(normalizeSql('CREATE TABLE t(a TEXT NOT NULL,"b" INTEGER)'));
    expect(normalizeSql(`CHECK (s IN ('a','b'))`)).not.toBe(normalizeSql(`CHECK (s IN ('a','c'))`));
    expect(normalizeSql('WHERE erased_at IS NULL')).not.toBe(normalizeSql('WHERE erased_at IS NOT NULL'));
    expect(normalizeSql('CREATE TABLE t ("a  b" TEXT)')).not.toBe(normalizeSql('CREATE TABLE t ("a b" TEXT)'));
  });

  it.each([
    ["'queued, retry'", "'queued,retry'"],
    ["'two  spaces'", "'two spaces'"],
    ["'tag--first'", "'tag--second'"],
    ["'has\"quote'", "'hasquote'"],
  ])('normalizeSql distinguishes defaults %s and %s', (left, right) => {
    expect(normalizeSql(`CREATE TABLE t (value TEXT DEFAULT ${left})`))
      .not.toBe(normalizeSql(`CREATE TABLE t (value TEXT DEFAULT ${right})`));
  });

  it('rejects an unknown source or hidden_reason', async () => {
    await expect(insertReport('x')).rejects.toThrow();
    await expect(insertReport('live', 'bogus')).rejects.toThrow();
    await expect(insertReport('live', 'reporter_banned')).resolves.toBeDefined();
  });

  const CHECK = /CHECK constraint/;
  const insertRef = (type: string) =>
    DB.prepare(`INSERT INTO report_index_refs (ref_type, ref_value, report_id) VALUES (?, 'v', 'r')`).bind(type).run();
  const insertLabel = (source: string) =>
    DB.prepare(`INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
      VALUES (?, 1, 's', '{}', ?, 1)`).bind(`l-${Math.random()}`, source).run();
  const insertErased = (reason: string) =>
    DB.prepare(`INSERT INTO report_index (report_id, created_at, reporter_pubkey, source, indexed_at, erased_reason)
      VALUES (?, 1, 'a', 'live', 1, ?)`).bind(`r-${Math.random()}`, reason).run();

  it('report_index.source CHECK accepts every allowed value and rejects others', async () => {
    for (const v of ['live', 'catchup', 'incremental', 'full', 'backfill']) await expect(insertReport(v)).resolves.toBeDefined();
    await expect(insertReport('x')).rejects.toThrow(CHECK);
  });

  it('report_index.hidden_reason CHECK accepts NULL and every allowed value and rejects others', async () => {
    await expect(insertReport('live', null)).resolves.toBeDefined();
    for (const v of ['reporter_banned', 'reporter_suspended', 'reporter_deactivated', 'reporter_divine_only', 'unknown'])
      await expect(insertReport('live', v)).resolves.toBeDefined();
    await expect(insertReport('live', 'bogus')).rejects.toThrow(CHECK);
  });

  it('report_index.erased_reason CHECK accepts every allowed value and rejects others', async () => {
    for (const v of ['deleted', 'vanished', 'unknown_expired', 'handled_unknown']) await expect(insertErased(v)).resolves.toBeDefined();
    await expect(insertErased('bogus')).rejects.toThrow(CHECK);
  });

  it('report_index_refs.ref_type CHECK rejects values other than e and p', async () => {
    for (const v of ['e', 'p']) await expect(insertRef(v)).resolves.toBeDefined();
    await expect(insertRef('x')).rejects.toThrow(CHECK);
  });

  it('resolution_labels.source CHECK accepts every allowed value and rejects others', async () => {
    for (const v of ['publish', 'backfill', 'reconcile']) await expect(insertLabel(v)).resolves.toBeDefined();
    await expect(insertLabel('x')).rejects.toThrow(CHECK);
  });
});
