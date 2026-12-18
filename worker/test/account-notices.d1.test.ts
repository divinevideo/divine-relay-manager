// ABOUTME: Real-D1 tests for the account_notices table, the log of messages sent to a person about their account.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ensureSchema } from '../src/db';
import { loadSchemaMigrations, schemaSql } from './d1-schema-helpers';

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

const insert = (kind: string, source: string, state: string) =>
  DB.prepare(`INSERT INTO account_notices (pubkey, kind, source, state, created_at, state_at)
    VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
    .bind(PK, kind, source, state).run();

describe('account_notices schema', () => {
  it('is the same from the migration and from ensureSchema', async () => {
    const fresh = new Miniflare(miniflareOptions);
    try {
      const db2 = (await fresh.getD1Database('DB')) as unknown as D1Database;
      await loadSchemaMigrations(db2, ['0029_account_notices.sql']);
      const fromMigration = await schemaSql(db2);
      const fromEnsureSchema = await schemaSql(DB, ['account_notices']);
      expect([...fromMigration.keys()]).toEqual(
        expect.arrayContaining(['table:account_notices', 'index:idx_account_notices_pubkey_created']));
      expect(fromEnsureSchema).toEqual(fromMigration);
    } finally { await fresh.dispose(); }
  });

  it('refuses an unknown state, kind or source', async () => {
    await expect(insert('ACCOUNT_SUSPENDED', 'moderator', 'bogus')).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert('ACCOUNT_BOGUS', 'moderator', 'sent')).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert('ACCOUNT_SUSPENDED', 'bogus', 'sent')).rejects.toThrow(/CHECK constraint failed/);
  });

  it('accepts every kind and the states a later change will use', async () => {
    for (const kind of ['ACCOUNT_SUSPENDED', 'ACCOUNT_SUSPENSION_CHANGED', 'ACCOUNT_RESTORED', 'ACCOUNT_BANNED']) {
      await insert(kind, 'timer', 'sent');
    }
    for (const state of ['waiting', 'sending', 'failed', 'unconfirmed', 'cancelled']) {
      await insert('ACCOUNT_SUSPENDED', 'moderator', state);
    }
    await DB.prepare('DELETE FROM account_notices').run();
  });

  it('ensureSchema is idempotent', async () => {
    await ensureSchema(DB);
    await ensureSchema(DB);
  });
});
