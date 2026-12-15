// Real-D1 (Miniflare SQLite) validation that the report_arrivals migrations and ensureSchema agree,
// and that adding the processed stamp marks every report already seen as processed, once.
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ensureSchema } from '../src/db';

// Append each later migration that touches report_arrivals here.
const MIGRATIONS = ['0020_report_arrivals.sql', '0026_report_arrivals_processed.sql'];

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

const withFresh = async (fn: (db: D1Database) => Promise<void>) => {
  const fresh = new Miniflare(miniflareOptions);
  try {
    await fn((await fresh.getD1Database('DB')) as unknown as D1Database);
  } finally { await fresh.dispose(); }
};

const processedAt = async (db: D1Database, id: string) =>
  (await db.prepare('SELECT processed_at FROM report_arrivals WHERE report_id = ?').bind(id).first<{ processed_at: number | null }>())!.processed_at;

describe('report_arrivals schema', () => {
  it('migrations and ensureSchema create identical normalized DDL for report_arrivals', async () => {
    await withFresh(async (db2) => {
      await loadMigrations(db2);
      const fromMigration = await schemaSql(db2);
      const fromEnsure = await schemaSql(DB, ['report_arrivals']);
      expect([...fromMigration.keys()]).toEqual(
        expect.arrayContaining(['table:report_arrivals', 'index:idx_report_arrivals_unprocessed']));
      expect(fromEnsure).toEqual(fromMigration);
    });
  });

  it('ensureSchema marks every report already seen as processed when it adds the column', async () => {
    await withFresh(async (db2) => {
      await loadMigrations(db2, [MIGRATIONS[0]]);
      await db2.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?), (?, ?)')
        .bind('old-a', 100, 'old-b', 200).run();
      await ensureSchema(db2);
      expect(await processedAt(db2, 'old-a')).toBe(100);
      expect(await processedAt(db2, 'old-b')).toBe(200);
    });
  });

  it('the migration marks every report already seen as processed', async () => {
    await withFresh(async (db2) => {
      await loadMigrations(db2, [MIGRATIONS[0]]);
      await db2.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind('old-a', 100).run();
      await loadMigrations(db2, [MIGRATIONS[1]]);
      expect(await processedAt(db2, 'old-a')).toBe(100);
    });
  });

  it('a backfill that fails leaves no column behind, so the next ensureSchema adds it and stamps history', async () => {
    await withFresh(async (db2) => {
      await loadMigrations(db2, [MIGRATIONS[0]]);
      await db2.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind('old-a', 100).run();
      // The first upgrade's backfill fails (a transient D1 error, say); the
      // column must not land without it.
      const failingBackfill = new Proxy(db2, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql: string) => target.prepare(sql.startsWith('UPDATE report_arrivals SET processed_at')
              ? 'UPDATE report_arrivals SET processed_at = no_such_column'
              : sql);
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      // The upgrade's own failure surfaces, not a later statement tripping over the missing column.
      await expect(ensureSchema(failingBackfill)).rejects.toThrow(/no_such_column/);

      await ensureSchema(db2);
      expect(await processedAt(db2, 'old-a')).toBe(100);
    });
  });

  it('an upgraded database gets no second attempt at adding the column', async () => {
    await withFresh(async (db2) => {
      await ensureSchema(db2);
      const sql: string[] = [];
      const recording = new Proxy(db2, {
        get(target, prop) {
          if (prop === 'prepare') return (text: string) => { sql.push(text); return target.prepare(text); };
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await ensureSchema(recording);
      expect(sql.filter(text => text.includes('ADD COLUMN processed_at'))).toEqual([]);
      // The steady state only reads the column; the schema is read only when that fails.
      expect(sql.filter(text => text.includes('PRAGMA table_info(report_arrivals)'))).toEqual([]);
    });
  });

  it('a caller that loses a concurrent add carries on', async () => {
    await withFresh(async (db2) => {
      await ensureSchema(db2);
      // Its column read and its schema read came before the winner's add
      // landed, so its own add fails on the duplicate column.
      let schemaReads = 0;
      const stale = new Proxy(db2, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (text: string) => {
              if (text === 'SELECT processed_at FROM report_arrivals LIMIT 0') {
                return target.prepare('SELECT processed_at FROM (SELECT 1 AS other) LIMIT 0');
              }
              if (text === 'PRAGMA table_info(report_arrivals)' && schemaReads++ === 0) {
                return target.prepare(`SELECT 'report_id' AS name UNION ALL SELECT 'first_seen_at'`);
              }
              return target.prepare(text);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(ensureSchema(stale)).resolves.toBeUndefined();
      expect(schemaReads).toBe(1);
    });
  });

  it('a caller whose column read failed before a concurrent upgrade landed carries on', async () => {
    await withFresh(async (db2) => {
      await ensureSchema(db2);
      // Its column read came before the winner's upgrade landed; its schema
      // read came after, so it lists the column.
      let columnReads = 0;
      const early = new Proxy(db2, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (text: string) => {
              if (text === 'SELECT processed_at FROM report_arrivals LIMIT 0' && columnReads++ === 0) {
                return target.prepare('SELECT processed_at FROM (SELECT 1 AS other) LIMIT 0');
              }
              return target.prepare(text);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(ensureSchema(early)).resolves.toBeUndefined();
    });
  });

  it('a column read that fails while the column exists is rethrown, not a reason to add it', async () => {
    await withFresh(async (db2) => {
      await ensureSchema(db2);
      const broken = new Proxy(db2, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (text: string) => target.prepare(text === 'SELECT processed_at FROM report_arrivals LIMIT 0'
              ? 'SELECT processed_at FROM report_arrivals_unreadable LIMIT 0'
              : text);
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(ensureSchema(broken)).rejects.toThrow(/no such table/);
    });
  });

  it('a later ensureSchema leaves a report that is still unprocessed unstamped', async () => {
    await withFresh(async (db2) => {
      await loadMigrations(db2, [MIGRATIONS[0]]);
      await ensureSchema(db2);
      await db2.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind('new-a', 300).run();
      await ensureSchema(db2);
      expect(await processedAt(db2, 'new-a')).toBeNull();
    });
  });
});
