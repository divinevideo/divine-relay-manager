// Real-D1 (Miniflare SQLite) check of which indexes ensureZendeskTable leaves on
// zendesk_tickets. Every linkage read matches on lower(event_id) or
// lower(author_pubkey), or on the UNIQUE ticket_id, so plain indexes on the raw
// columns serve no query and only cost a write on every ticket insert (#259).
// Schema here is applied at runtime, never by `wrangler d1 migrations apply`, so
// ensureZendeskTable is the only place that can drop them from a deployed database.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { ensureZendeskTable } from '../src/zendesk-sync';

let mf: Miniflare;
let DB: D1Database;

const EXPECTED = ['idx_zendesk_event_lower', 'idx_zendesk_pubkey_lower', 'idx_zendesk_status'];

async function ticketIndexes(): Promise<string[]> {
  const rows = await DB.prepare(
    `SELECT name FROM sqlite_master
     WHERE type = 'index' AND tbl_name = 'zendesk_tickets' AND name NOT LIKE 'sqlite_autoindex_%'
     ORDER BY name`
  ).all<{ name: string }>();
  return rows.results.map((r) => r.name);
}

async function queryPlan(sql: string): Promise<string> {
  const rows = await DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind('x').all<{ detail: string }>();
  return rows.results.map((r) => r.detail).join('\n');
}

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

afterAll(async () => {
  await mf?.dispose();
});

beforeEach(async () => {
  // Dropping the table drops its indexes too, so each test starts from nothing.
  await DB.prepare(`DROP TABLE IF EXISTS zendesk_tickets`).run();
});

describe('ensureZendeskTable indexes (real D1)', () => {
  it('drops the raw-column indexes an older database carries, under all three historical names', async () => {
    await ensureZendeskTable(DB);
    // What the old runtime created, plus the name migrations/0001 gave the pubkey index.
    await DB.prepare(`CREATE INDEX IF NOT EXISTS idx_zendesk_event ON zendesk_tickets(event_id)`).run();
    await DB.prepare(`CREATE INDEX IF NOT EXISTS idx_zendesk_pubkey ON zendesk_tickets(author_pubkey)`).run();
    await DB.prepare(`CREATE INDEX IF NOT EXISTS idx_zendesk_author ON zendesk_tickets(author_pubkey)`).run();

    await ensureZendeskTable(DB);

    expect(await ticketIndexes()).toEqual(EXPECTED);
  });

  it('logs a failed drop and carries on, so the indexes after the drops still get created', async () => {
    await ensureZendeskTable(DB);
    await DB.prepare(`CREATE INDEX IF NOT EXISTS idx_zendesk_event ON zendesk_tickets(event_id)`).run();
    await DB.prepare(`DROP INDEX IF EXISTS idx_zendesk_event_lower`).run();
    await DB.prepare(`DROP INDEX IF EXISTS idx_zendesk_pubkey_lower`).run();

    // The real database, except that every DROP INDEX fails.
    const failingDrops = {
      prepare(sql: string) {
        if (/^\s*DROP INDEX/.test(sql)) {
          return { run: () => Promise.reject(new Error('D1 unavailable')) };
        }
        return DB.prepare(sql);
      },
    } as unknown as D1Database;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(ensureZendeskTable(failingDrops)).resolves.toBeUndefined();

      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        '[ensureZendeskTable] could not drop idx_zendesk_event:',
        '[ensureZendeskTable] could not drop idx_zendesk_pubkey:',
        '[ensureZendeskTable] could not drop idx_zendesk_author:',
      ]);
      // The undropped raw index stays; everything after the drops still ran.
      expect(await ticketIndexes()).toEqual(['idx_zendesk_event', ...EXPECTED]);
    } finally {
      warn.mockRestore();
    }
  });

  it('never creates the raw-column indexes on a fresh database, across repeated calls', async () => {
    await ensureZendeskTable(DB);
    await ensureZendeskTable(DB);

    expect(await ticketIndexes()).toEqual(EXPECTED);
  });

  it('still serves the case-insensitive linkage lookups from the lower() indexes', async () => {
    await ensureZendeskTable(DB);

    // The lookups getLinkedTickets runs. Exact names: a substring match would
    // also accept a renamed index.
    expect(await queryPlan(`SELECT ticket_id, status FROM zendesk_tickets WHERE lower(event_id) = ?`))
      .toMatch(/USING INDEX idx_zendesk_event_lower\b/);
    expect(await queryPlan(`SELECT ticket_id, status FROM zendesk_tickets WHERE lower(author_pubkey) = ?`))
      .toMatch(/USING INDEX idx_zendesk_pubkey_lower\b/);
  });

  it('serves the open-ticket lookups syncZendeskAfterAction runs from the lower() indexes, not the status index', async () => {
    await ensureZendeskTable(DB);

    // These add `status = 'open'`, so idx_zendesk_status is also a candidate. Using it
    // would read every open ticket, so pin the lower() index for these too. With no
    // sqlite_stat1, SQLite rates the two the same and picks the one created later, so
    // this also fails if ensureZendeskTable creates idx_zendesk_status after lower().
    expect(await queryPlan(`SELECT ticket_id FROM zendesk_tickets WHERE lower(event_id) = ? AND status = 'open'`))
      .toMatch(/USING INDEX idx_zendesk_event_lower\b/);
    expect(await queryPlan(`SELECT ticket_id FROM zendesk_tickets WHERE lower(author_pubkey) = ? AND status = 'open'`))
      .toMatch(/USING INDEX idx_zendesk_pubkey_lower\b/);
  });
});
