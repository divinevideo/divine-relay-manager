import { readFileSync } from 'node:fs';

// sqlite_master.sql retains source formatting. Keep quoted text verbatim because
// whitespace, punctuation and comment markers inside it can change the schema.
const quotedSql = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/.source;
const commentsOrQuotedSql = new RegExp(`${quotedSql}|--[^\\n]*|/\\*[\\s\\S]*?\\*/`, 'g');
const sqlSpace = '[ \\t\\r\\n\\f]';
const layoutOrQuotedSql = new RegExp(`${quotedSql}|${sqlSpace}*([(),])${sqlSpace}*|(${sqlSpace}+)`, 'g');

export const normalizeSql = (sql: string) =>
  sql
    .replace(commentsOrQuotedSql, part => part.startsWith('--') || part.startsWith('/*') ? ' ' : part)
    .replace(layoutOrQuotedSql, (part, punctuation, space) => punctuation ?? (space ? ' ' : part))
    .replace(/^ | $/g, '');

export const loadSchemaMigrations = async (db: D1Database, files: readonly string[]) => {
  for (const f of files) {
    const sql = readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8');
    await db.batch(sql.replace(/^\s*--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  }
};

// Objects defined in a database, keyed type:name. With `onlyTables` the result is limited to those tables and
// their indexes. SQLite internals (sqlite_*) and Miniflare/D1 bookkeeping (_cf_*) are never schema under test.
export const schemaSql = async (d: D1Database, onlyTables?: string[]) => {
  const rows = (await d.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
    ORDER BY name`).all()).results as { type: string; name: string; tbl_name: string; sql: string }[];
  return new Map(rows.filter(r => !onlyTables || onlyTables.includes(r.tbl_name))
    .map(r => [`${r.type}:${r.name}`, normalizeSql(r.sql)]));
};
