// Real-D1 (Miniflare SQLite) validation that the timed_suspensions migrations and ensureSchema agree.
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import { runTimedSuspensionTick, type SuspensionIo } from '../src/timed-suspensions';

// Append each later migration that touches timed_suspensions here.
const MIGRATIONS = [
  '0021_timed_suspensions.sql', '0023_timed_suspensions_end_told.sql', '0024_timed_suspensions_lift_target.sql',
  '0025_timed_suspensions_lift_sent_prompted.sql', '0028_timed_suspensions_restore_notice.sql',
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

  it('ensureSchema adds lift_sent_at and last_prompted_at to a table created by 0021 and is idempotent', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2, [MIGRATIONS[0]]);
      await insertRow(db2);
      await ensureSchema(db2);
      await ensureSchema(db2);
      const row = await db2.prepare(`SELECT lift_sent_at, last_prompted_at FROM timed_suspensions WHERE pubkey = ?`)
        .bind(PK).first<{ lift_sent_at: string | null; last_prompted_at: string | null }>();
      expect(row).toEqual({ lift_sent_at: null, last_prompted_at: null });
    } finally { await fresh.dispose(); }
  });

  // Before last_prompted_at, the manual-lift prompt was throttled by last_alerted_at (shared with
  // the failure alert, which never re-prompted either). Production schema comes from ensureSchema,
  // so when it adds the column it copies last_alerted_at over once, and rows prompted in the last
  // 12 hours are not prompted again at deploy. Migration 0025 does the same copy.
  const PRE_0025 = MIGRATIONS.slice(0, 3);
  const ALERTED = '2026-11-20T13:00:00.000Z';
  const insertAlerted = (db: D1Database, pubkey: string, lastAlertedAt: string | null) =>
    db.prepare(`INSERT INTO timed_suspensions (pubkey, ends_at, status, set_at, last_alerted_at)
      VALUES (?, '2026-11-20T12:00:00.000Z', 'active', '2026-11-01T00:00:00.000Z', ?)`).bind(pubkey, lastAlertedAt).run();
  const promptedAt = async (db: D1Database, pubkey: string) => (await db.prepare(
    'SELECT last_prompted_at FROM timed_suspensions WHERE pubkey = ?').bind(pubkey).first<{ last_prompted_at: string | null }>())!.last_prompted_at;

  it('ensureSchema copies last_alerted_at into last_prompted_at once, when it adds the column', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2, PRE_0025);
      await insertAlerted(db2, PK, ALERTED);
      await insertAlerted(db2, 'b2'.repeat(32), null);
      await ensureSchema(db2);
      expect(await promptedAt(db2, PK)).toBe(ALERTED);
      expect(await promptedAt(db2, 'b2'.repeat(32))).toBeNull();

      // Once only: a later ensureSchema (column already there) leaves the stamps alone.
      await db2.prepare('UPDATE timed_suspensions SET last_prompted_at = NULL, last_alerted_at = ? WHERE pubkey = ?')
        .bind('2026-11-20T13:30:00.000Z', PK).run();
      await ensureSchema(db2);
      expect(await promptedAt(db2, PK)).toBeNull();
    } finally { await fresh.dispose(); }
  });

  it('migration 0025 copies last_alerted_at into last_prompted_at the same way', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2, PRE_0025);
      await insertAlerted(db2, PK, ALERTED);
      await insertAlerted(db2, 'b2'.repeat(32), null);
      await loadMigrations(db2, [MIGRATIONS[3]]);
      expect(await promptedAt(db2, PK)).toBe(ALERTED);
      expect(await promptedAt(db2, 'b2'.repeat(32))).toBeNull();
    } finally { await fresh.dispose(); }
  });

  it('retries the prompt backfill if the schema upgrade is interrupted', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2, PRE_0025);
      await insertAlerted(db2, PK, ALERTED);
      await db2.prepare(`CREATE TRIGGER interrupt_backfill BEFORE UPDATE ON timed_suspensions
        BEGIN SELECT RAISE(ABORT, 'backfill interrupted'); END`).run();

      await expect(ensureSchema(db2)).rejects.toThrow('backfill interrupted');
      await db2.prepare('DROP TRIGGER interrupt_backfill').run();
      await ensureSchema(db2);

      expect(await promptedAt(db2, PK)).toBe(ALERTED);
    } finally { await fresh.dispose(); }
  });

  // Two workers upgrade at once: the other one adds the column and copies its values after this
  // one's probe found the column missing, so this one's batch fails on the duplicate ALTER. That
  // error is swallowed, and the batch's own copy rolls back, so the other worker's values stand.
  it('a concurrent upgrade that adds the column between the probe and the batch is swallowed', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2, PRE_0025);
      await insertAlerted(db2, PK, ALERTED);
      let raced = false;
      const racing = new Proxy(db2, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql: string) => {
              const stmt = target.prepare(sql);
              if (!/PRAGMA table_info\(timed_suspensions\)/.test(sql)) return stmt;
              return {
                all: async () => {
                  const probed = await stmt.all();
                  if (!raced) {
                    raced = true;
                    await target.batch([
                      target.prepare('ALTER TABLE timed_suspensions ADD COLUMN last_prompted_at TEXT'),
                      target.prepare(`UPDATE timed_suspensions SET last_prompted_at = 'WINNER'`),
                    ]);
                  }
                  return probed;
                },
              };
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      await ensureSchema(racing);

      expect(raced).toBe(true);
      expect(await promptedAt(db2, PK)).toBe('WINNER');
    } finally { await fresh.dispose(); }
  });

  // The column check never reads an error message: a probe that fails while the column exists
  // (any other error) is not taken for a missing column, and its error is raised as it was.
  it('a probe failure while the column exists is raised, not taken for a missing column', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await ensureSchema(db2);
      const failingProbe = new Proxy(db2, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql: string) => (/SELECT last_prompted_at FROM timed_suspensions LIMIT 0/.test(sql)
              ? { run: async () => { throw new Error('D1 is unavailable'); } }
              : target.prepare(sql));
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      await expect(ensureSchema(failingProbe)).rejects.toThrow('D1 is unavailable');
    } finally { await fresh.dispose(); }
  });

  it('a row prompted within 12 hours before the column existed is not prompted again on the first tick', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2, PRE_0025);
      await insertAlerted(db2, PK, ALERTED);
      await ensureSchema(db2);
      const alert = vi.fn(async () => true);
      const io: SuspensionIo = {
        readBan: async () => false,
        readSuspension: async () => ({ suspended: true, reason: 'policy', suspendedAt: '2026-11-01T00:00:00.000Z' }),
        readKeycastStatus: async () => 'suspended',
        readKeycastStatusVersioned: async () => ({ status: 'suspended', version: null }),
        hasOpenAgeReviewCase: async () => false,
        relayUnsuspend: async () => ({ success: true }),
        relayUnsuspendIf: async () => ({ outcome: 'lifted' }),
        keycastActivate: async () => ({ success: true }),
        keycastSuspend: async () => ({ success: true }),
        notify: async () => true,
        notifyOutcome: async () => 'sent',
        alert,
      };
      const summary = await runTimedSuspensionTick(
        { DB: db2, ENVIRONMENT: 'test', TIMED_SUSPENSION_AUTO_LIFT_ENABLED: 'false' }, io, new Date('2026-11-20T14:00:00.000Z'));
      expect(alert).not.toHaveBeenCalled();
      expect(summary.dueForManualLift).toBe(0);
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

  it('ensureSchema adds the restore_notice columns and lift_keycast_version to a table created by 0021 and is idempotent', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadMigrations(db2, [MIGRATIONS[0]]);
      await insertRow(db2);
      await ensureSchema(db2);
      await ensureSchema(db2);
      const row = await db2.prepare(`SELECT restore_notice, restore_notice_attempts, restore_notice_at, restore_notice_alerted_at,
        lift_keycast_version FROM timed_suspensions WHERE pubkey = ?`).bind(PK).first();
      expect(row).toEqual({ restore_notice: null, restore_notice_attempts: 0, restore_notice_at: null, restore_notice_alerted_at: null,
        lift_keycast_version: null });
    } finally { await fresh.dispose(); }
  });

  it('restore_notice CHECK rejects an unknown state and accepts the known ones', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await ensureSchema(db2);
      await insertRow(db2);
      const set = (v: string) => db2.prepare(`UPDATE timed_suspensions SET restore_notice = ? WHERE pubkey = ?`).bind(v, PK).run();
      await expect(set('bogus')).rejects.toThrow(/CHECK constraint/);
      for (const v of ['sending', 'sent', 'failed', 'unconfirmed', 'withheld']) await set(v);
      await expect(db2.prepare(`UPDATE timed_suspensions SET restore_notice_attempts = NULL WHERE pubkey = ?`).bind(PK).run())
        .rejects.toThrow(/NOT NULL constraint/);
    } finally { await fresh.dispose(); }
  });

  it('status CHECK still rejects an unknown status', async () => {
    await expect(insertRow(DB, 'bogus')).rejects.toThrow(/CHECK constraint/);
  });
});
