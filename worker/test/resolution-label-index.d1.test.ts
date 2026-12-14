// Real-D1 (Miniflare SQLite) validation of recording published resolution labels.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import { runStatements } from '../src/report-index';
import { reduceLabelsToTargets, SIGNER_UNAVAILABLE, type LabelTarget } from '../src/resolution-labels';
import { metaStatement } from '../src/report-index';
import {
  labelIndexReadsEnabled,
  readLabelTargetsFromIndex,
  recordResolutionLabel,
  resolutionLabelStatements,
  resolveLabelSource,
  type SignedLabel,
} from '../src/resolution-label-index';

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
  await DB.prepare('DELETE FROM resolution_labels').run();
});

const hex = (n: number) => n.toString(16).padStart(64, '0');
const SIGNER = 'b'.repeat(64);

function label(n: number, tags?: string[][]): SignedLabel {
  return {
    id: hex(n), pubkey: SIGNER, created_at: 2000 + n, kind: 1985,
    tags: tags ?? [
      ['L', 'moderation/resolution'],
      ['l', 'reviewed', 'moderation/resolution'],
      ['e', hex(n + 100000)],
      ['p', hex(n + 200000)],
    ],
    content: `c${n}`, sig: 'f'.repeat(128),
  };
}

describe('resolution label index', () => {
  it('records a resolution label once, with both targets and its status', async () => {
    const l = label(1);
    await recordResolutionLabel(DB, l, 5000);
    await recordResolutionLabel(DB, l, 6000);

    const rows = (await DB.prepare('SELECT * FROM resolution_labels').all<Record<string, unknown>>()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      label_id: hex(1), created_at: 2001, signer_pubkey: SIGNER,
      target_event: hex(100001), target_pubkey: hex(200001),
      status: 'reviewed', source: 'publish', recorded_at: 5000,
    });
    expect(JSON.parse(rows[0].event_json as string)).toEqual(l);
  });

  it('ignores a kind-1985 label outside moderation/resolution', async () => {
    await recordResolutionLabel(DB, label(2, [['L', 'moderation/other'], ['l', 'x', 'moderation/other'], ['e', hex(9)]]), 5000);
    const count = await DB.prepare('SELECT COUNT(*) AS n FROM resolution_labels').first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it('writes 30 labels within 100 parameters per statement', async () => {
    const labels = Array.from({ length: 30 }, (_, i) => label(i + 10));
    const statements = resolutionLabelStatements(DB, labels, 'backfill', 5000);
    expect(statements).toHaveLength(3); // 11 + 11 + 8
    await runStatements(DB, statements);
    const count = await DB.prepare("SELECT COUNT(*) AS n FROM resolution_labels WHERE source = 'backfill'").first<{ n: number }>();
    expect(count?.n).toBe(30);
  });
});

describe('readLabelTargetsFromIndex', () => {
  const OTHER = 'c'.repeat(64);
  const bySortKey = (ts: LabelTarget[]) =>
    [...ts].sort((a, b) => `${a.type}:${a.value}`.localeCompare(`${b.type}:${b.value}`));
  const seed = (labels: SignedLabel[]) =>
    runStatements(DB, resolutionLabelStatements(DB, labels, 'publish', 5000));

  it('label targets from D1 equal the relay reduction for the same events', async () => {
    const shared = hex(777);
    const labels: SignedLabel[] = [
      label(1, [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', hex(11)]]),
      label(2, [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['p', hex(12)]]),
      label(3),
      label(4, [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', shared]]),
      { ...label(5, [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', shared]]), created_at: 9000 },
      label(6, [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', 'ABCDEF' + 'a'.repeat(58)]]),
    ];
    await seed(labels);
    const got = await readLabelTargetsFromIndex(DB, SIGNER);
    expect(bySortKey(got.targets)).toEqual(bySortKey(reduceLabelsToTargets(labels, SIGNER)));
  });

  it("counts only the signer's labels", async () => {
    // The other key's label is older, so a query that did not filter by signer
    // would also pull oldestCovered down (the reduction alone drops its targets).
    await seed([label(1), { ...label(2), pubkey: OTHER, created_at: 100 }]);
    const got = await readLabelTargetsFromIndex(DB, SIGNER);
    expect(got.oldestCovered).toBe(2001);
    expect(bySortKey(got.targets).map(t => t.value)).toEqual([hex(100001), hex(200001)].sort());
  });

  it('reports complete coverage and the oldest label', async () => {
    const empty = await readLabelTargetsFromIndex(DB, SIGNER);
    expect(empty).toEqual({ targets: [], truncated: false, oldestCovered: null });

    await seed([label(3), label(1), label(2)]);
    const got = await readLabelTargetsFromIndex(DB, SIGNER);
    expect(got.truncated).toBe(false);
    expect(got.oldestCovered).toBe(2001);
  });

  it('skips an unparseable row and logs a count without ids', async () => {
    await seed([label(1)]);
    await DB.prepare(
      `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
       VALUES (?, 1500, ?, '{', 'publish', 5000)`,
    ).bind(hex(999), SIGNER).run();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const got = await readLabelTargetsFromIndex(DB, SIGNER);
      expect(got.targets).toHaveLength(2);
      expect(spy).toHaveBeenCalledTimes(1);
      const text = spy.mock.calls[0].map(String).join(' ');
      expect(text).toMatch(/skipped 1 row\(s\)/);
      expect(text).not.toContain(hex(999));
      expect(text).not.toContain(SIGNER);
    } finally {
      spy.mockRestore();
    }
  });

  it('skips a row whose stored tags are malformed and still returns the rest', async () => {
    await seed([label(1)]);
    const bad = JSON.stringify({ id: hex(998), pubkey: SIGNER, created_at: 1600, kind: 1985, tags: [null], content: '', sig: '' });
    await DB.prepare(
      `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
       VALUES (?, 1600, ?, ?, 'publish', 5000)`,
    ).bind(hex(998), SIGNER, bad).run();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const got = await readLabelTargetsFromIndex(DB, SIGNER);
      expect(got.targets).toHaveLength(2);
      expect(spy.mock.calls[0].map(String).join(' ')).toMatch(/skipped 1 row\(s\)/);
    } finally {
      spy.mockRestore();
    }
  });

  it('throws without a signer and does not query', async () => {
    const prepare = vi.fn();
    await expect(readLabelTargetsFromIndex({ prepare } as unknown as D1Database, null))
      .rejects.toThrow(SIGNER_UNAVAILABLE);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rethrows a D1 failure', async () => {
    const db = { prepare: () => { throw new Error('d1 down'); } } as unknown as D1Database;
    await expect(readLabelTargetsFromIndex(db, SIGNER)).rejects.toThrow('d1 down');
  });
});

// Only the exact string 'true' switches the index on. A certified copy is present
// throughout, so each case below is decided by the flag or the db alone.
describe('resolveLabelSource flag edges', () => {
  beforeEach(async () => {
    await DB.exec('DELETE FROM report_index_meta');
    await runStatements(DB, [metaStatement(DB, 'labels_certified_at', 1_700_000_000)]);
  });

  it('labelIndexReadsEnabled is true only for the exact string true', () => {
    expect(labelIndexReadsEnabled('true')).toBe(true);
    for (const flag of [undefined, '', 'false', 'TRUE', 'True', '1', ' true']) {
      expect(labelIndexReadsEnabled(flag), String(flag)).toBe(false);
    }
  });

  it('reads the relay when the flag is undefined', async () => {
    expect(await resolveLabelSource(DB, undefined)).toBe('relay');
  });

  it("reads the relay for 'TRUE', which is not the exact string", async () => {
    expect(await resolveLabelSource(DB, 'TRUE')).toBe('relay');
  });

  it("reads the relay with no db, even when the flag is 'true'", async () => {
    expect(await resolveLabelSource(undefined, 'true')).toBe('relay');
  });

  it("selects the index for 'true' on a certified copy", async () => {
    expect(await resolveLabelSource(DB, 'true')).toBe('index');
  });
});
