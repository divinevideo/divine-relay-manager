// Real-D1 (Miniflare SQLite) validation that the timed_suspensions migrations and ensureSchema agree.
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ensureSchema } from '../src/db';

// Append each later migration that touches timed_suspensions here.
const MIGRATIONS = [
  '0021_timed_suspensions.sql', '0023_timed_suspensions_end_told.sql', '0024_timed_suspensions_lift_target.sql',
];
const PK = 'a1'.repeat(32);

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

const loadMigrations = async (db: D1Database, files: string[] = MIGRATIONS) => {
  for (const f of files) {
    const sql = readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8');
    await db.batch(sql.replace(/^\s*--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  }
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

const insertRow = (db: D1Database, status = 'active') =>
  db.prepare(`INSERT INTO timed_suspensions (pubkey, status, set_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z')`)
    .bind(PK, status).run();

describe('timed_suspensions schema', () => {
  it('migrations and ensureSchema create identical normalized DDL for timed_suspensions', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2);
      // A fresh DB holds only the migrations' objects, so that side is unfiltered; ensureSchema also creates
      // unrelated tables, so that side is limited to the tables the migrations define.
      const fromMigration = await schemaSql(db2);
      const fromEnsure = await schemaSql(DB, ['timed_suspensions']);
      expect([...fromMigration.keys()]).toEqual(
        expect.arrayContaining(['table:timed_suspensions', 'index:idx_timed_suspensions_due']));
      expect(fromEnsure).toEqual(fromMigration);
    } finally { await fresh.dispose(); }
  });

  it('ensureSchema adds lift_suspended_at to a table created by 0021 and is idempotent', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2, [MIGRATIONS[0]]);
      await insertRow(db2);
      await ensureSchema(db2);
      await ensureSchema(db2);
      const row = await db2.prepare(`SELECT lift_suspended_at FROM timed_suspensions WHERE pubkey = ?`).bind(PK).first<{ lift_suspended_at: string | null }>();
      expect(row!.lift_suspended_at).toBeNull();
    } finally { await fresh.dispose(); }
  });

  it('ensureSchema adds end_told to a table created by 0021 and is idempotent', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2, [MIGRATIONS[0]]);
      await insertRow(db2);
      await ensureSchema(db2);
      await ensureSchema(db2);
      const row = await db2.prepare(`SELECT end_told FROM timed_suspensions WHERE pubkey = ?`).bind(PK).first<{ end_told: number }>();
      expect(row!.end_told).toBe(0);
    } finally { await fresh.dispose(); }
  });

  it('end_told rejects NULL', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2);
      await insertRow(db2);
      await expect(db2.prepare(`UPDATE timed_suspensions SET end_told = NULL WHERE pubkey = ?`).bind(PK).run())
        .rejects.toThrow(/NOT NULL constraint/);
    } finally { await fresh.dispose(); }
  });

  it('status CHECK still rejects an unknown status', async () => {
    await expect(insertRow(DB, 'bogus')).rejects.toThrow(/CHECK constraint/);
  });
});
