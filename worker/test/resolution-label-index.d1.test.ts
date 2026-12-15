// Real-D1 (Miniflare SQLite) validation of recording published resolution labels.
import { Miniflare } from 'miniflare';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { ensureSchema } from '../src/db';
import { metaStatement, readMeta, runStatements } from '../src/report-index';
import * as relayWalk from '../src/relay-walk';
import {
  LABEL_MAX_PAGES, LABEL_PAGE_SIZE, reduceLabelsToTargets, SIGNER_UNAVAILABLE, type LabelTarget,
} from '../src/resolution-labels';
import {
  claimLabelReconcile,
  decertifyLabelIndex,
  LABEL_COPY_DECERTIFIED,
  LABEL_COPY_OTHER_SIGNER,
  LABEL_COPY_SHORT,
  LABEL_COPY_UNREADABLE,
  LABEL_RECONCILE_INTERVAL_SECONDS,
  LABEL_RECONCILE_PAGE_TIMEOUT_MS,
  labelIndexReadsEnabled,
  labelReconcileWalkOptions,
  maybeRunLabelReconcile,
  readLabelTargetsFromIndex,
  recordResolutionLabel,
  resolutionLabelStatements,
  resolveLabelSource,
  runLabelReconcile,
  signerFingerprint,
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

// The real D1, recording the SQL of each batch (statements that ran together, in
// one transaction) and of each statement run on its own. Lets a test pin which
// reads and writes share a snapshot, which no single-request fixture can show.
function recordingDb() {
  const sqlOf = new WeakMap<object, string>();
  const realOf = new WeakMap<object, D1PreparedStatement>();
  const batches: string[][] = [];
  const singles: string[] = [];
  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        if (prop === 'bind') return (...args: unknown[]) => wrap(target.bind(...args), sql);
        if (prop === 'all' || prop === 'first' || prop === 'run' || prop === 'raw') {
          return (...args: unknown[]) => {
            singles.push(sql);
            return (target[prop] as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    sqlOf.set(proxy, sql);
    realOf.set(proxy, stmt);
    return proxy;
  };
  const db = {
    prepare: (sql: string) => wrap(DB.prepare(sql), sql),
    batch: (statements: D1PreparedStatement[]) => {
      batches.push(statements.map(s => sqlOf.get(s) ?? '?'));
      return DB.batch(statements.map(s => realOf.get(s) ?? s));
    },
    exec: (sql: string) => DB.exec(sql),
  } as unknown as D1Database;
  return { db, batches, singles };
}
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
  const certifyWith = (count: number, signer = SIGNER) => runStatements(DB, [
    metaStatement(DB, 'labels_certified_at', 1_700_000_000),
    metaStatement(DB, 'labels_certified_count', count),
    metaStatement(DB, 'labels_certified_signer', signerFingerprint(signer)),
  ]);

  // A certified copy whose last complete walk counted no rows, so each case
  // below is decided by the rows it seeds.
  beforeEach(async () => {
    await DB.exec('DELETE FROM report_index_meta');
    await certifyWith(0);
  });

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

  const insertRaw = (labelId: string, eventJson: string, signer = SIGNER) => DB.prepare(
    `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
     VALUES (?, 1500, ?, ?, 'publish', 5000)`,
  ).bind(labelId, signer, eventJson).run();

  // A stored event for row hex(998), well formed unless a case changes it.
  const stored998 = (change: Record<string, unknown> = {}, drop?: string) => {
    const event: Record<string, unknown> = {
      id: hex(998), pubkey: SIGNER, created_at: 1600, kind: 1985,
      tags: [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', hex(5)]],
      content: '', sig: '', ...change,
    };
    if (drop) delete event[drop];
    return JSON.stringify(event);
  };

  it('reads a well-formed stored row (the base the cases below change)', async () => {
    await insertRaw(hex(998), stored998());
    expect((await readLabelTargetsFromIndex(DB, SIGNER)).targets.map(t => t.value)).toEqual([hex(5)]);
  });

  // A row the read cannot use leaves the set short by its label: a doubt about
  // the copy, so the read fails loudly and the copy stops counting as certified.
  // The reducer would silently drop a row that is not this signer's resolution
  // label, so each of those is unreadable too.
  for (const [name, eventJson] of [
    ['event_json that does not parse', '{'],
    ['a top level that is null', 'null'],
    ['a top level that is a number', '5'],
    ['a top level that is an array', '[]'],
    ['tags that are not an array', stored998({ tags: 'x' })],
    ['a tag that is not an array', stored998({ tags: [null] })],
    // After the namespace tag, so only the tags check (not the namespace
    // search) meets it before the reducer would.
    ['a tag that is not an array after the namespace tag', stored998({
      tags: [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], null, ['e', hex(5)]],
    })],
    ['no pubkey', stored998({}, 'pubkey')],
    ["another key's pubkey", stored998({ pubkey: OTHER })],
    ["an id that is not the row's", stored998({ id: hex(997) })],
    ['no id', stored998({}, 'id')],
    ['another kind', stored998({ kind: 1984 })],
    ['a kind written as a string', stored998({ kind: '1985' })],
    ['no moderation/resolution namespace tag', stored998({ tags: [['l', 'reviewed', 'moderation/resolution'], ['e', hex(5)]] })],
    // The reducer drops a target that is not a string, and dates an event with
    // no created_at at zero.
    ['a tag holding a number', stored998({
      tags: [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', 42]],
    })],
    ['a tag holding an array', stored998({
      tags: [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', [hex(5)]]],
    })],
    ['no created_at', stored998({}, 'created_at')],
    ['a fractional created_at', stored998({ created_at: 1600.5 })],
    ['a created_at written as a string', stored998({ created_at: '1600' })],
  ] as const) {
    it(`a row with ${name} fails the read and decertifies the copy, logging no ids`, async () => {
      await seed([label(1)]);
      await insertRaw(hex(998), eventJson);
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expect(readLabelTargetsFromIndex(DB, SIGNER)).rejects.toThrow(LABEL_COPY_UNREADABLE);
        expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
        const text = spy.mock.calls.flat().map(String).join(' ');
        expect(text).toMatch(/1 unreadable row/);
        expect(text).not.toContain(hex(998));
        expect(text).not.toContain(SIGNER);
      } finally {
        spy.mockRestore();
      }
    });
  }

  it('fewer rows than the certified count fails the read and decertifies the copy', async () => {
    await seed([label(1)]);
    await certifyWith(2);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(readLabelTargetsFromIndex(DB, SIGNER)).rejects.toThrow(LABEL_COPY_SHORT);
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    expect(meta.labels_certified_count).toBeUndefined();
  });

  it('reads a copy holding exactly the certified count, or more', async () => {
    await seed([label(1), label(2)]);
    await certifyWith(2);
    expect((await readLabelTargetsFromIndex(DB, SIGNER)).targets).toHaveLength(4);
    await certifyWith(1);
    expect((await readLabelTargetsFromIndex(DB, SIGNER)).targets).toHaveLength(4);
  });

  // After a key rotation the new key has none of the old key's rows.
  it("counts only the current signer's rows against the certified count", async () => {
    await seed([label(1), { ...label(2), pubkey: OTHER }, { ...label(3), pubkey: OTHER }]);
    await certifyWith(2);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(readLabelTargetsFromIndex(DB, SIGNER)).rejects.toThrow(LABEL_COPY_SHORT);
    expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
  });

  // resolveLabelSource reads a signer in either case (signerFingerprint), so the
  // read must too: rows are stored and checked under the lowercase key.
  it('reads the same set for the signer in either case', async () => {
    await seed([label(1), label(2)]);
    await certifyWith(2);
    const lower = await readLabelTargetsFromIndex(DB, SIGNER);
    expect(lower.targets).toHaveLength(4);
    expect(await readLabelTargetsFromIndex(DB, SIGNER.toUpperCase())).toEqual(lower);
  });

  it('a certified copy with no recorded count fails the read and decertifies', async () => {
    await DB.exec("DELETE FROM report_index_meta WHERE key = 'labels_certified_count'");
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(readLabelTargetsFromIndex(DB, SIGNER)).rejects.toThrow(LABEL_COPY_SHORT);
    expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
  });

  // A request picks the index, then another request's decertify (a failed copy
  // write, say) lands before this read: the certificate and its count go
  // together. That is no short copy, so the read fails as decertified without
  // decertifying again, which would move the doubt stamp later.
  it('a copy decertified after the request chose it fails the read without decertifying again', async () => {
    await seed([label(1)]);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_800_000_000 * 1000);
      expect(await decertifyLabelIndex(DB)).toBe(true);
      vi.setSystemTime(1_800_000_002 * 1000);
      // This describe restores no mocks between tests, so start the count here.
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      errors.mockClear();

      await expect(readLabelTargetsFromIndex(DB, SIGNER)).rejects.toThrow(LABEL_COPY_DECERTIFIED);

      expect((await readMeta(DB)).labels_doubt_at).toBe(1_800_000_000);
      const logged = errors.mock.calls.map(c => c.map(String).join(' '));
      expect(logged).toEqual(['[label-index] the copy was decertified during the read; failing the read']);
    } finally {
      vi.useRealTimers();
    }
  });

  // A request picks the index under this key's certificate, then a walk by a
  // rotated key lands before the read: the count now describes the other key's
  // rows. Read in one batch with the rows, the certificate's signer no longer
  // matches, so the read fails (the route answers 502) instead of comparing
  // this key's rows against another key's count. The copy is whole for the key
  // it names, so it stays certified.
  it('a certificate moved to another key before the read fails it, without decertifying', async () => {
    await certifyWith(0, OTHER);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(readLabelTargetsFromIndex(DB, SIGNER)).rejects.toThrow(LABEL_COPY_OTHER_SIGNER);
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBe(1_700_000_000);
    expect(meta.labels_doubt_at).toBeUndefined();
  });

  // The rotation check above holds only if the certificate's signer, its count
  // and the rows come from one snapshot: one batch, nothing read on its own.
  it('reads the signer, the count and the rows in one batch', async () => {
    await seed([label(1)]);
    await certifyWith(1);
    const { db, batches, singles } = recordingDb();

    await readLabelTargetsFromIndex(db, SIGNER);

    expect(batches).toHaveLength(1);
    const together = batches[0].join('\n');
    expect(together).toContain('labels_certified_signer');
    expect(together).toContain('labels_certified_count');
    expect(together).toMatch(/FROM resolution_labels WHERE signer_pubkey/);
    expect(singles).toEqual([]);
  });

  it('throws without a signer and does not query', async () => {
    const prepare = vi.fn();
    await expect(readLabelTargetsFromIndex({ prepare } as unknown as D1Database, null))
      .rejects.toThrow(SIGNER_UNAVAILABLE);
    expect(prepare).not.toHaveBeenCalled();
  });

  // A D1 failure still fails the read, but its text never reaches a response:
  // a generic error, with the error's name in the log.
  it('fails a D1 failure with a generic error, logging the name only', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const db of [
      { prepare: () => { throw new Error('d1 down detail'); } },
      { prepare: DB.prepare.bind(DB), batch: () => Promise.reject(new Error('d1 down detail')) },
    ] as unknown as D1Database[]) {
      await expect(readLabelTargetsFromIndex(db, SIGNER)).rejects.toThrow(/^Resolution label copy could not be read$/);
    }
    const logged = errors.mock.calls.flat().map(a => (a instanceof Error ? `${a.name} ${a.message}` : String(a))).join(' ');
    expect(logged).toContain('Error');
    expect(logged).not.toContain('d1 down detail');
    // Not a doubt about the copy: it stays certified.
    expect((await readMeta(DB)).labels_certified_at).toBe(1_700_000_000);
  });
});

// Only the exact string 'true' switches the index on. A certified copy is present
// throughout, so each case below is decided by the flag or the db alone.
describe('resolveLabelSource flag edges', () => {
  const nowSec = () => Math.floor(Date.now() / 1000);
  beforeEach(async () => {
    await DB.exec('DELETE FROM report_index_meta');
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', 1_700_000_000),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(SIGNER)),
      metaStatement(DB, 'labels_last_ok_at', nowSec()),
    ]);
  });

  // The copy is trusted only while a complete walk has run within two reconcile
  // intervals: walks that keep failing (or sync turned off) cannot leave an old
  // certificate in use. A minute either side of the bound, so the clock moving
  // during the test cannot flip a case.
  it('reads the copy while the last complete walk is within two hours', async () => {
    await runStatements(DB, [metaStatement(DB, 'labels_last_ok_at', nowSec() - 2 * LABEL_RECONCILE_INTERVAL_SECONDS + 60)]);
    expect(await resolveLabelSource(DB, 'true', 'true', SIGNER)).toBe('index');
  });

  it('reads the relay once the last complete walk is older than two hours, or never ran', async () => {
    await runStatements(DB, [metaStatement(DB, 'labels_last_ok_at', nowSec() - 2 * LABEL_RECONCILE_INTERVAL_SECONDS - 60)]);
    expect(await resolveLabelSource(DB, 'true', 'true', SIGNER)).toBe('relay');
    await DB.exec("DELETE FROM report_index_meta WHERE key = 'labels_last_ok_at'");
    expect(await resolveLabelSource(DB, 'true', 'true', SIGNER)).toBe('relay');
  });

  it('labelIndexReadsEnabled is true only for the exact string true', () => {
    expect(labelIndexReadsEnabled('true')).toBe(true);
    for (const flag of [undefined, '', 'false', 'TRUE', 'True', '1', ' true']) {
      expect(labelIndexReadsEnabled(flag), String(flag)).toBe(false);
    }
  });

  it('reads the relay when the flag is undefined', async () => {
    expect(await resolveLabelSource(DB, undefined, 'true', SIGNER)).toBe('relay');
  });

  it("reads the relay for 'TRUE', which is not the exact string", async () => {
    expect(await resolveLabelSource(DB, 'TRUE', 'true', SIGNER)).toBe('relay');
  });

  it("reads the relay with no db, even when the flag is 'true'", async () => {
    expect(await resolveLabelSource(undefined, 'true', 'true', SIGNER)).toBe('relay');
  });

  // With sync off, nothing keeps the copy current: no hourly walk repairs a
  // missed publish-time write, so the copy cannot stay trusted.
  it('reads the relay with the read flag on but the sync switch off', async () => {
    for (const sync of [undefined, 'false', 'TRUE']) {
      expect(await resolveLabelSource(DB, 'true', sync, SIGNER), String(sync)).toBe('relay');
    }
  });

  it("selects the index for 'true' on a copy certified for this signer", async () => {
    expect(await resolveLabelSource(DB, 'true', 'true', SIGNER)).toBe('index');
    // The fingerprint is taken from the lowercase key, as every reader keys it.
    expect(await resolveLabelSource(DB, 'true', 'true', SIGNER.toUpperCase())).toBe('index');
  });

  // The certificate names the key whose labels the walk copied. A copy
  // certified for one key proves nothing about another key's labels.
  it('reads the relay for a copy certified for another signer', async () => {
    expect(await resolveLabelSource(DB, 'true', 'true', 'c'.repeat(64))).toBe('relay');
  });

  it('reads the relay for a certificate with no signer fingerprint', async () => {
    await DB.exec("DELETE FROM report_index_meta WHERE key = 'labels_certified_signer'");
    expect(await resolveLabelSource(DB, 'true', 'true', SIGNER)).toBe('relay');
  });

  it('reads the relay without a signer', async () => {
    expect(await resolveLabelSource(DB, 'true', 'true', null)).toBe('relay');
  });

  it('signerFingerprint is the first 48 bits of the lowercase key, exactly', () => {
    const key = '0123456789abcdef'.repeat(4);
    expect(signerFingerprint(key)).toBe(0x0123456789ab);
    expect(signerFingerprint(key.toUpperCase())).toBe(0x0123456789ab);
    expect(Number.isSafeInteger(signerFingerprint('f'.repeat(64)))).toBe(true);
  });
});

// Backfill and hourly reconcile (Task 3). The walk verifies signatures, so these
// labels are really signed, with a throwaway test key (never a real signer).
describe('label backfill and reconcile', () => {
  const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
  const signerKey = nip19.decode(TEST_NSEC).data as Uint8Array;
  const WORKER_SIGNER = getPublicKey(signerKey);
  const otherKey = generateSecretKey();
  const RELAY_URL = 'wss://relay.label-reconcile.test';
  const NOW = 1_800_000_000;
  const env = { DB: undefined as unknown as D1Database, RELAY_URL, NOSTR_NSEC: TEST_NSEC };

  const signed = (n: number, createdAt: number, key: Uint8Array = signerKey): SignedLabel =>
    finalizeEvent({
      kind: 1985, created_at: createdAt, content: '',
      tags: [['L', 'moderation/resolution'], ['l', 'reviewed', 'moderation/resolution'], ['e', hex(300000 + n)]],
    }, key) as SignedLabel;

  // A relay page over a fixed corpus: newest first, `until` inclusive, `limit` honoured.
  function corpusFetch(
    corpus: SignedLabel[],
    opts: { failOnCall?: number; beforeCall?: (call: number) => Promise<void> } = {},
  ) {
    const sorted = [...corpus].sort((a, b) => b.created_at - a.created_at);
    const filters: Array<Record<string, unknown>> = [];
    const fetchPage = async (filter: Record<string, unknown>) => {
      filters.push(filter);
      await opts.beforeCall?.(filters.length);
      if (opts.failOnCall === filters.length) throw new Error('page failed');
      const until = filter.until as number | undefined;
      const rows = sorted.filter(e => until === undefined || e.created_at <= until);
      return rows.slice(0, filter.limit as number);
    };
    return { fetchPage, filters };
  }

  const rows = async () =>
    (await DB.prepare('SELECT label_id, source FROM resolution_labels ORDER BY label_id').all<{ label_id: string; source: string }>()).results;

  beforeEach(async () => {
    env.DB = DB;
    await DB.exec('DELETE FROM report_index_meta');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('backfills every label and certifies on a complete walk', async () => {
    const corpus = [signed(1, 3001), signed(2, 3002), signed(3, 3003)];
    const { fetchPage, filters } = corpusFetch(corpus);

    const result = await runLabelReconcile(env, NOW, { fetchPage, pageSize: 2 });

    expect(filters.length).toBeGreaterThanOrEqual(2);
    expect(result).toEqual({ complete: true, seen: 3, added: 3, certifiedNow: true });
    const stored = await rows();
    expect(stored.map(r => r.label_id).sort()).toEqual(corpus.map(e => e.id).sort());
    expect(stored.every(r => r.source === 'backfill')).toBe(true);
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBe(NOW);
    expect(meta.labels_last_ok_at).toBe(NOW);
  });

  it("a complete walk records the signer's row count as the certified count, and each later one updates it", async () => {
    // Recorded at publish time but no longer returned by the relay: still a row.
    await recordResolutionLabel(DB, signed(9, 2009), NOW - 7200);
    // Another key's row is not counted.
    await recordResolutionLabel(DB, signed(8, 2008, otherKey), NOW - 7200);

    await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([signed(1, 3001)]).fetchPage });
    expect((await readMeta(DB)).labels_certified_count).toBe(2);
    expect((await readMeta(DB)).labels_certified_signer).toBe(signerFingerprint(WORKER_SIGNER));

    // Recorded at publish time, so the next walk inserts nothing and the copy
    // stays certified; the count still grows with it.
    await recordResolutionLabel(DB, signed(2, 3002), NOW);
    await runLabelReconcile(env, NOW + 3600, { fetchPage: corpusFetch([signed(1, 3001), signed(2, 3002)]).fetchPage });
    const meta = await readMeta(DB);
    expect(meta.labels_certified_count).toBe(3);
    expect(meta.labels_certified_at).toBe(NOW);
  });

  // The walk's verified relay copy replaces a stored row the read cannot use,
  // and the walk then certifies the copy again.
  for (const [name, eventJson] of [
    ['event_json that does not parse', '{'],
    ['tags that are not an array', '{"tags":"x"}'],
    ['a tag that is not an array', '{"tags":[null]}'],
    ['a top level that is not an object', 'null'],
  ] as const) {
    it(`repairs a row with ${name} from the relay copy and recertifies`, async () => {
      const good = signed(1, 3001);
      await DB.prepare(
        `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
         VALUES (?, 3001, ?, ?, 'publish', 5000)`,
      ).bind(good.id, WORKER_SIGNER, eventJson).run();

      const result = await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([good]).fetchPage });

      expect(result.complete).toBe(true);
      expect(result.certifiedNow).toBe(true);
      const row = await DB.prepare('SELECT event_json FROM resolution_labels WHERE label_id = ?')
        .bind(good.id).first<{ event_json: string }>();
      expect(JSON.parse(row!.event_json)).toEqual(JSON.parse(JSON.stringify(good)));
      const read = await readLabelTargetsFromIndex(DB, WORKER_SIGNER);
      expect(read.targets.map(t => t.value)).toEqual([hex(300001)]);
    });
  }

  // The same for a stored event that parses but is not the label the row names:
  // the read would drop it, so the walk replaces it with the relay's copy.
  for (const [name, damage] of [
    ['no pubkey', (g: Record<string, unknown>) => { const { pubkey: _pubkey, ...rest } = g; return JSON.stringify(rest); }],
    ["an id that is not the row's", (g: Record<string, unknown>) => JSON.stringify({ ...g, id: hex(997) })],
    ['another kind', (g: Record<string, unknown>) => JSON.stringify({ ...g, kind: 1984 })],
    ['no moderation/resolution namespace tag', (g: Record<string, unknown>) =>
      JSON.stringify({ ...g, tags: (g.tags as string[][]).filter(t => t[0] !== 'L') })],
    ['a tag that is not an array', (g: Record<string, unknown>) => JSON.stringify({ ...g, tags: [...(g.tags as unknown[]), null] })],
    ['a tag that is a string', (g: Record<string, unknown>) => JSON.stringify({ ...g, tags: [...(g.tags as unknown[]), 'junk'] })],
    ['a tag holding a number', (g: Record<string, unknown>) =>
      JSON.stringify({ ...g, tags: (g.tags as string[][]).map(t => (t[0] === 'e' ? ['e', 42] : t)) })],
    ['no created_at', (g: Record<string, unknown>) => { const { created_at: _createdAt, ...rest } = g; return JSON.stringify(rest); }],
    ['a fractional created_at', (g: Record<string, unknown>) => JSON.stringify({ ...g, created_at: 3001.5 })],
  ] as const) {
    it(`repairs a stored event with ${name} from the relay copy`, async () => {
      const original = signed(1, 3001);
      const good = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
      await DB.prepare(
        `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
         VALUES (?, 3001, ?, ?, 'publish', 5000)`,
      ).bind(good.id, WORKER_SIGNER, damage(good)).run();

      const result = await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([original]).fetchPage });

      expect(result.certifiedNow).toBe(true);
      const row = await DB.prepare('SELECT event_json FROM resolution_labels WHERE label_id = ?')
        .bind(good.id).first<{ event_json: string }>();
      expect(JSON.parse(row!.event_json)).toEqual(good);
      expect((await readLabelTargetsFromIndex(DB, WORKER_SIGNER)).targets.map(t => t.value)).toEqual([hex(300001)]);
    });
  }

  // A well-formed stored row is never rewritten by a later copy of its label.
  it('keeps a well-formed stored row as it is', async () => {
    const good = signed(1, 3001);
    await recordResolutionLabel(DB, good, NOW - 7200);
    const before = await DB.prepare('SELECT event_json, source, recorded_at FROM resolution_labels').first();
    const result = await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([good]).fetchPage });
    expect(result.added).toBe(0);
    expect(await DB.prepare('SELECT event_json, source, recorded_at FROM resolution_labels').first()).toEqual(before);
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/added=0 repaired=0/);
  });

  it('stops counting older resolution labels at expiration without removing their stored rows', async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const legacyLabel = (target: number, expirationTags: string[][]) => finalizeEvent({
      kind: 1985, created_at: expiresAt - 120, content: '',
      tags: [['L', 'moderation/resolution'], ['e', hex(target)], ...expirationTags],
    }, signerKey);
    const published = legacyLabel(1, [['expiration', String(expiresAt)]]);
    const backfilled = legacyLabel(2, [['expiration', `+${expiresAt}`]]);
    // Funnelcake's REQ reads go by the FIRST tag named expiration: with no
    // value there, the relay never drops this label, so the copy keeps it too.
    const valuelessFirst = legacyLabel(4, [['expiration'], ['expiration', String(expiresAt)]]);
    // An unsigned parse refuses a minus sign, so this one never expires either.
    // The relay's ingest refuses such a label outright, so this pins the parse.
    const negative = legacyLabel(5, [['expiration', `-${expiresAt}`]]);
    const permanent = signed(3, expiresAt - 90);
    await recordResolutionLabel(DB, published, expiresAt - 60);
    await runLabelReconcile(env, expiresAt - 60, {
      fetchPage: corpusFetch([published, backfilled, valuelessFirst, negative, permanent]).fetchPage,
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime((expiresAt - 1) * 1000);
      const before = await readLabelTargetsFromIndex(DB, WORKER_SIGNER);
      expect(before.targets.map(t => t.value).sort()).toEqual([hex(1), hex(2), hex(4), hex(5), hex(300003)]);
      expect(before.oldestCovered).toBe(expiresAt - 120);

      vi.setSystemTime(expiresAt * 1000);
      const after = await readLabelTargetsFromIndex(DB, WORKER_SIGNER);
      expect(after.targets.sort((a, b) => a.value.localeCompare(b.value))).toEqual([
        { type: 'event', value: hex(4), at: valuelessFirst.created_at },
        { type: 'event', value: hex(5), at: negative.created_at },
        { type: 'event', value: hex(300003), at: permanent.created_at },
      ]);
      expect(after).toMatchObject({ truncated: false, oldestCovered: valuelessFirst.created_at });
    } finally {
      vi.useRealTimers();
    }
    expect(await rows()).toHaveLength(5);
    expect((await readMeta(DB)).labels_certified_count).toBe(5);
  });

  // A doubt (a missed publish-time write, or a read that found the copy short)
  // can land while a walk is running. The walk may already be past the newest
  // labels, so it cannot prove the copy whole: it must not certify. The next
  // walk, started after the doubt, can.
  describe('a doubt during the walk', () => {
    const T0 = 1_797_000_000;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0 * 1000);
    });
    afterEach(() => { vi.useRealTimers(); });

    it('a walk that saw a decertify on its second page does not certify; a later clean walk does', async () => {
      const corpus = [signed(1, 3001), signed(2, 3002), signed(3, 3003)];
      await runStatements(DB, [metaStatement(DB, 'labels_last_ok_at', NOW - 3600)]);
      // The clock moves during the walk: the doubt lands 10 s in, and the walk
      // ends minutes later. Only a bound taken at the walk's start catches it.
      const { fetchPage } = corpusFetch(corpus, {
        beforeCall: async (call) => {
          if (call !== 2) return;
          vi.setSystemTime((T0 + 10) * 1000);
          await decertifyLabelIndex(DB);
          vi.setSystemTime((T0 + 300) * 1000);
        },
      });

      const doubted = await runLabelReconcile(env, NOW, { fetchPage, pageSize: 2 });

      expect(doubted.complete).toBe(true);
      expect(doubted.certifiedNow).toBe(false);
      const meta = await readMeta(DB);
      expect(meta.labels_certified_at).toBeUndefined();
      expect(meta.labels_certified_count).toBeUndefined();
      expect(meta.labels_certified_signer).toBeUndefined();
      expect(meta.labels_last_ok_at).toBe(NOW - 3600);
      const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
        .find(l => l.startsWith('[label-reconcile]'));
      expect(line).toMatch(/certifiedNow=false/);
      expect(line).toMatch(/doubtedDuringWalk/);

      vi.setSystemTime((T0 + 3600) * 1000);
      const clean = await runLabelReconcile(env, NOW + 3600, { fetchPage: corpusFetch(corpus).fetchPage, pageSize: 2 });
      expect(clean.certifiedNow).toBe(true);
      const after = await readMeta(DB);
      expect(after.labels_certified_at).toBe(NOW + 3600);
      expect(after.labels_certified_count).toBe(3);
      expect(after.labels_last_ok_at).toBe(NOW + 3600);
    });

    it('a doubt also undoes a certification the copy held when the walk began', async () => {
      const corpus = [signed(1, 3001), signed(2, 3002), signed(3, 3003)];
      // The copy already holds every label, so the walk inserts nothing: only
      // the doubt can take the certificate away.
      for (const l of corpus) await recordResolutionLabel(DB, l, NOW - 7200);
      await runStatements(DB, [metaStatement(DB, 'labels_certified_at', NOW - 7200), metaStatement(DB, 'labels_certified_count', 3)]);
      const { fetchPage } = corpusFetch(corpus, {
        beforeCall: async (call) => { if (call === 2) await decertifyLabelIndex(DB); },
      });

      const result = await runLabelReconcile(env, NOW, { fetchPage, pageSize: 2 });

      expect(result.complete).toBe(true);
      expect(result.certifiedNow).toBe(false);
      expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
    });

    // Doubts and walks run in different isolates, whose clocks can differ by a
    // little: a doubt stamped just before the walk's start still blocks it.
    it('a doubt stamped up to a minute before the walk began still blocks certification', async () => {
      await decertifyLabelIndex(DB);
      vi.setSystemTime((T0 + 30) * 1000);

      const result = await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([signed(1, 3001)]).fetchPage });

      expect(result.certifiedNow).toBe(false);
      expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
    });

    // Two doubts can be stamped out of order (different isolates, a slow
    // request). The stamp keeps the latest, so a delayed older stamp cannot
    // reopen a window a newer doubt closed.
    it('a delayed, older doubt stamp never moves the stamp backwards', async () => {
      vi.setSystemTime((T0 + 80) * 1000);
      await decertifyLabelIndex(DB);
      vi.setSystemTime(T0 * 1000);
      await decertifyLabelIndex(DB);
      expect((await readMeta(DB)).labels_doubt_at).toBe(T0 + 80);

      vi.setSystemTime((T0 + 70) * 1000);
      const result = await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([signed(1, 3001)]).fetchPage });
      expect(result.certifiedNow).toBe(false);
      expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
    });

    // The doubt check must sit inside the same batch as the writes it guards:
    // a check read on its own, just before, leaves a window for a doubt to land
    // between them. Every certificate write carries it inline.
    it('checks for a doubt inside each certificate write, in one batch', async () => {
      const { db, batches, singles } = recordingDb();

      await runLabelReconcile({ ...env, DB: db }, NOW, { fetchPage: corpusFetch([signed(1, 3001)]).fetchPage });

      const certifying = batches.filter(b => b.some(sql => sql.includes("'labels_certified_at'")));
      expect(certifying).toHaveLength(1);
      const writes = certifying[0].filter(sql => /^\s*INSERT/i.test(sql));
      expect(writes.map(sql => sql.match(/'labels_[a-z_]+'/)?.[0]).sort()).toEqual([
        "'labels_certified_at'", "'labels_certified_count'", "'labels_certified_signer'", "'labels_last_ok_at'",
      ]);
      for (const sql of writes) expect(sql).toContain("key = 'labels_doubt_at'");
      expect(singles.filter(sql => sql.includes('labels_doubt_at'))).toEqual([]);
    });

    it('records when the copy was doubted', async () => {
      await decertifyLabelIndex(DB);
      expect((await readMeta(DB)).labels_doubt_at).toBe(T0);
    });
  });

  // After a key rotation the next complete walk copies the new key's labels
  // and moves the certificate to that key.
  it("a complete walk moves the certificate's signer to the walking key", async () => {
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint('c'.repeat(64))),
    ]);
    await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([signed(1, 3001)]).fetchPage });
    const meta = await readMeta(DB);
    expect(meta.labels_certified_signer).toBe(signerFingerprint(WORKER_SIGNER));
    expect(await resolveLabelSource(DB, 'true', 'true', WORKER_SIGNER)).toBe('index');
  });

  // A certified copy that lacked a label the relay holds was short while it was
  // certified. The walk adds the label and decertifies the copy, so reads use
  // the relay until the next clean walk proves it whole again.
  it('a certified copy the walk finds short is decertified; the next clean walk recertifies it', async () => {
    const recorded = signed(1, 3001);
    const missed = signed(2, 3002);
    await recordResolutionLabel(DB, recorded, NOW - 7200);
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
      metaStatement(DB, 'labels_last_ok_at', NOW - 3600),
    ]);
    expect(await resolveLabelSource(DB, 'true', 'true', WORKER_SIGNER)).toBe('index');

    const result = await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([recorded, missed]).fetchPage });

    expect(result).toEqual({ complete: true, seen: 2, added: 1, certifiedNow: false });
    const stored = Object.fromEntries((await rows()).map(r => [r.label_id, r.source]));
    expect(stored).toEqual({ [recorded.id]: 'publish', [missed.id]: 'reconcile' });
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    expect(meta.labels_last_ok_at).toBe(NOW - 3600);
    expect(await resolveLabelSource(DB, 'true', 'true', WORKER_SIGNER)).toBe('relay');
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/decertified=inserted/);
    expect(line).not.toContain(missed.id);

    // The next walk, after the doubt's margin, inserts nothing and recertifies.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 3600 * 1000);
      const clean = await runLabelReconcile(env, NOW + 3600, { fetchPage: corpusFetch([recorded, missed]).fetchPage });
      expect(clean).toEqual({ complete: true, seen: 2, added: 0, certifiedNow: true });
    } finally {
      vi.useRealTimers();
    }
    expect((await readMeta(DB)).labels_certified_count).toBe(2);
    expect(await resolveLabelSource(DB, 'true', 'true', WORKER_SIGNER)).toBe('index');
  });

  // The walk finds which of a page's labels the copy lacks before it writes
  // any, and decertifies first: a read while the insert is still in flight
  // already uses the relay, never the copy short of those labels.
  it('decertifies a certified copy before inserting the labels it lacks', async () => {
    const recorded = signed(1, 3001);
    const missed = signed(2, 3002);
    await recordResolutionLabel(DB, recorded, NOW - 7200);
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
      metaStatement(DB, 'labels_last_ok_at', Math.floor(Date.now() / 1000)),
    ]);
    let releaseInsert!: () => void;
    const insertHeld = new Promise<void>(resolve => { releaseInsert = resolve; });
    let insertReached!: () => void;
    const reachedInsert = new Promise<void>(resolve => { insertReached = resolve; });
    const sqlOf = new WeakMap<object, string>();
    const db = {
      prepare: (sql: string) => {
        const stmt = DB.prepare(sql);
        sqlOf.set(stmt, sql);
        return new Proxy(stmt, {
          get(target, prop) {
            if (prop === 'bind') {
              return (...args: unknown[]) => { const bound = target.bind(...args); sqlOf.set(bound, sql); return bound; };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
      batch: async (statements: D1PreparedStatement[]) => {
        if (statements.some(st => sqlOf.get(st)?.includes('INSERT INTO resolution_labels'))) {
          insertReached();
          await insertHeld;
        }
        return DB.batch(statements);
      },
    } as unknown as D1Database;

    const walk = runLabelReconcile({ ...env, DB: db }, NOW, { fetchPage: corpusFetch([recorded, missed]).fetchPage });
    await reachedInsert;
    expect(await resolveLabelSource(DB, 'true', 'true', WORKER_SIGNER)).toBe('relay');
    releaseInsert();
    const result = await walk;

    expect(result).toEqual({ complete: true, seen: 2, added: 1, certifiedNow: false });
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/decertified=inserted/);
  });

  // A copy that cannot be decertified must not take the missing labels while it
  // still reads as whole: the walk stops, writes nothing more and certifies
  // nothing. The certificate is left to go stale (labels_last_ok_at).
  it('stops the walk when the decertify before an insert fails', async () => {
    const recorded = signed(1, 3001);
    const missed = signed(2, 3002);
    await recordResolutionLabel(DB, recorded, NOW - 7200);
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
      metaStatement(DB, 'labels_last_ok_at', NOW - 3600),
    ]);
    const db = faultyDb({ failPrepare: sql => /DELETE FROM report_index_meta/.test(sql) });

    const result = await runLabelReconcile({ ...env, DB: db }, NOW, { fetchPage: corpusFetch([recorded, missed]).fetchPage });

    expect(result).toEqual({ complete: false, seen: 2, added: 0, certifiedNow: false });
    expect((await rows()).map(r => r.label_id)).toEqual([recorded.id]);
    const meta = await readMeta(DB);
    expect(meta.labels_last_ok_at).toBe(NOW - 3600);
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/complete=false .*failed=Error.*decertifyFailed=true/);
    expect(line).not.toMatch(/decertified=/);
  });

  // A repair replaces a row the copy already held; the copy was not short of a
  // label, so the certificate stands.
  it('a repair on a certified copy keeps its certificate', async () => {
    const good = signed(1, 3001);
    await DB.prepare(
      `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
       VALUES (?, 3001, ?, '{', 'publish', 5000)`,
    ).bind(good.id, WORKER_SIGNER).run();
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
    ]);

    const result = await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([good]).fetchPage });

    expect(result).toEqual({ complete: true, seen: 1, added: 0, certifiedNow: false });
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBe(NOW - 7200);
    expect(meta.labels_last_ok_at).toBe(NOW);
    expect(meta.labels_doubt_at).toBeUndefined();
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/added=0 repaired=1/);
  });

  // A backfill inserts every label: an uncertified copy is expected to be short.
  it('inserts into an uncertified copy stamp no doubt', async () => {
    await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([signed(1, 3001)]).fetchPage });
    expect((await readMeta(DB)).labels_doubt_at).toBeUndefined();
  });

  // Frames that match the filter but fail verification may be labels the copy
  // lacks, so a walk with any cannot prove the copy whole: no certificate, and
  // the count and signer of an existing one are left as they were.
  it('a walk with rejected frames does not certify or refresh the certificate', async () => {
    // Through JSON, so nostr-tools' cached verification does not come along.
    const tampered = { ...JSON.parse(JSON.stringify(signed(2, 3002))), content: 'tampered' } as SignedLabel;
    const { fetchPage } = corpusFetch([signed(1, 3001), tampered]);

    const fresh = await runLabelReconcile(env, NOW, { fetchPage });

    expect(fresh.complete).toBe(true);
    expect(fresh.certifiedNow).toBe(false);
    let meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    expect(meta.labels_certified_count).toBeUndefined();
    expect(meta.labels_certified_signer).toBeUndefined();
    expect(meta.labels_last_ok_at).toBeUndefined();
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/rejected=1 .*certifyBlocked=rejected/);
    expect(line).not.toContain(tampered.id);

    // An existing certificate keeps its count and signer.
    const other = signerFingerprint('c'.repeat(64));
    await recordResolutionLabel(DB, signed(3, 3003), NOW);
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', other),
    ]);
    await runLabelReconcile(env, NOW + 3600, { fetchPage: corpusFetch([signed(1, 3001), signed(3, 3003), tampered]).fetchPage });
    meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBe(NOW - 7200);
    expect(meta.labels_certified_count).toBe(1);
    expect(meta.labels_certified_signer).toBe(other);
  });

  // A relay that adds another key's label to every page reaching its second,
  // below a genuine label the honest pages have not reached yet. The stray
  // frame neither steers the walk past that label nor counts as new; and a
  // relay that answers outside the filter cannot prove the copy whole, so the
  // walk does not certify.
  function strayFetch(own: SignedLabel[], stray: SignedLabel) {
    const honest = corpusFetch(own);
    return async (filter: Record<string, unknown>) => {
      const page = await honest.fetchPage(filter);
      const until = filter.until as number | undefined;
      return until === undefined || stray.created_at <= until ? [...page, stray] : page;
    };
  }

  it('a frame outside the filter does not steer the walk past a genuine label, and blocks certification', async () => {
    const own = [signed(1, 3000), signed(2, 2000), signed(3, 1500)];
    const stray = signed(9, 1000, otherKey);

    const result = await runLabelReconcile(env, NOW, { fetchPage: strayFetch(own, stray), pageSize: 2 });

    // The last page is the seen 1500 plus the stray: a full page with nothing
    // new, so the walk ends stuck rather than complete.
    expect(result).toEqual({ complete: false, seen: 3, added: 3, certifiedNow: false });
    expect((await rows()).map(r => r.label_id).sort()).toEqual(own.map(e => e.id).sort());
    expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/offFilter=1 .*stopReason=stuck_page/);
  });

  // The reviewer's repro: a relay stuck at the cursor sends a full page of
  // labels already read. Nothing new, but older labels may not have fit.
  it('a full page that brings nothing new ends the walk incomplete and never certifies', async () => {
    const own = [signed(1, 3000), signed(2, 2000)];
    const fetchPage = async (filter: Record<string, unknown>) =>
      (filter.until === undefined ? own : [own[1], own[1]]);

    const result = await runLabelReconcile(env, NOW, { fetchPage, pageSize: 2 });

    expect(result).toEqual({ complete: false, seen: 2, added: 2, certifiedNow: false });
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    expect(meta.labels_last_ok_at).toBeUndefined();
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toContain('stopReason=stuck_page');
  });

  it('a repeated label within a page blocks certification even when the cursor advances', async () => {
    const newest = signed(1, 3000);
    const oldest = signed(2, 1000);
    const fetchPage = async (filter: Record<string, unknown>) =>
      filter.until === undefined ? [newest, newest, oldest] : [oldest];

    const result = await runLabelReconcile(env, NOW, { fetchPage, pageSize: 3 });

    expect(result.seen).toBe(2);
    expect(result.certifiedNow).toBe(false);
    expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
  });

  // The review's repro: an altered copy of C, with C's id, author and
  // namespace, took D's slot as a seen id, so the walk certified without D.
  it('an altered copy of a seen label is refused and blocks certification', async () => {
    const [a, b, c, e] = [signed(1, 4000), signed(2, 3000), signed(3, 2000), signed(5, 1000)];
    const altered = { ...JSON.parse(JSON.stringify(c)), content: 'altered' } as SignedLabel;
    const fetchPage = async (filter: Record<string, unknown>) => {
      const until = filter.until as number | undefined;
      if (until === undefined) return [a, b, c];
      return until === 2000 ? [c, altered, e] : [e];
    };

    const result = await runLabelReconcile(env, NOW, { fetchPage, pageSize: 3 });

    expect(result.certifiedNow).toBe(false);
    expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
    const line = vi.mocked(console.log).mock.calls.map(c2 => c2.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/rejected=1 .*certifyBlocked=rejected/);
  });

  // The reviewer's repros for a certified copy: a label of the walking key
  // newer than the page's `until` (it moved the cursor back up, past labels
  // never read), and a frame reusing a seen id from another key (it filled a
  // page slot with both refusal counts at zero). Each is off-filter, so it
  // decertifies the copy and blocks certification.
  for (const [name, fetchFor] of [
    ['a label newer than the active until', (own: SignedLabel[]) => {
      const later = signed(9, 3500);
      return async (filter: Record<string, unknown>) => {
        const until = filter.until as number | undefined;
        if (until === undefined) return own.slice(0, 2);
        return until === 2000 ? [later] : own.filter(e => e.created_at <= until).slice(0, 2);
      };
    }],
    ['a frame reusing a seen id from another key', (own: SignedLabel[]) => {
      // A copy of the label at the cursor second (2000), so it is not newer
      // than `until` and only the matcher can catch it.
      const impostor = { ...JSON.parse(JSON.stringify(own[1])), pubkey: getPublicKey(otherKey) } as SignedLabel;
      return async (filter: Record<string, unknown>) => {
        const until = filter.until as number | undefined;
        const honest = own.filter(e => until === undefined || e.created_at <= until).slice(0, 2);
        return until === undefined ? honest : [impostor, ...honest];
      };
    }],
  ] as const) {
    it(`${name} is off-filter: it decertifies and never certifies`, async () => {
      const own = [signed(1, 3000), signed(2, 2000), signed(3, 1500), signed(4, 1000)];
      // The copy holds the first page, so nothing new is inserted before the
      // off-filter frame arrives, and it alone decertifies.
      await recordResolutionLabel(DB, own[0], NOW - 7200);
      await recordResolutionLabel(DB, own[1], NOW - 7200);
      await runStatements(DB, [
        metaStatement(DB, 'labels_certified_at', NOW - 7200),
        metaStatement(DB, 'labels_certified_count', 2),
        metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
        metaStatement(DB, 'labels_last_ok_at', NOW - 3600),
      ]);

      const result = await runLabelReconcile(env, NOW, { fetchPage: fetchFor(own), pageSize: 3 });

      expect(result.certifiedNow).toBe(false);
      const meta = await readMeta(DB);
      expect(meta.labels_certified_at).toBeUndefined();
      expect(meta.labels_last_ok_at).toBe(NOW - 3600);
      const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
        .find(l => l.startsWith('[label-reconcile]'));
      expect(line).toMatch(/offFilter=1 /);
      expect(line).toContain('decertified=off_filter');
    });
  }

  // A relay ignoring the filter can fill a page with other frames: with nothing
  // new from the walking key, that page would end the walk as complete.
  it('a page of only frames outside the filter does not certify an empty copy', async () => {
    const page = [signed(7, 5000, otherKey), signed(8, 4000, otherKey)];
    const result = await runLabelReconcile(env, NOW, { fetchPage: async () => page, pageSize: 2 });
    expect(result.certifiedNow).toBe(false);
    expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
  });

  // A frame that fails verification, or one outside the filter, may stand for a
  // label the copy lacks: a certified copy is decertified, not only kept from
  // recertifying.
  for (const [name, extra, reason] of [
    ['a rejected frame', () => ({ ...JSON.parse(JSON.stringify(signed(2, 3002))), content: 'tampered' }) as SignedLabel, 'rejected'],
    ['a frame outside the filter', () => signed(2, 3002, otherKey), 'off_filter'],
  ] as const) {
    it(`${name} decertifies a copy certified for the walking key`, async () => {
      const recorded = signed(1, 3001);
      await recordResolutionLabel(DB, recorded, NOW - 7200);
      await runStatements(DB, [
        metaStatement(DB, 'labels_certified_at', NOW - 7200),
        metaStatement(DB, 'labels_certified_count', 1),
        metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
        metaStatement(DB, 'labels_last_ok_at', NOW - 3600),
      ]);

      const result = await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([recorded, extra()]).fetchPage });

      expect(result.certifiedNow).toBe(false);
      const meta = await readMeta(DB);
      expect(meta.labels_certified_at).toBeUndefined();
      expect(meta.labels_last_ok_at).toBe(NOW - 3600);
      const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
        .find(l => l.startsWith('[label-reconcile]'));
      expect(line).toContain(`decertified=${reason}`);
    });
  }

  // The page-level check: a refused frame decertifies on the page it arrives,
  // so a walk that then fails (here a page timeout) and never reaches its
  // end-of-walk check still leaves the copy decertified. The copy holds the
  // page's good label, so nothing else on the page decertifies it.
  for (const [name, extra, reason] of [
    ['a rejected frame', () => ({ ...JSON.parse(JSON.stringify(signed(2, 3002))), content: 'tampered' }) as SignedLabel, 'rejected'],
    ['a frame outside the filter', () => signed(2, 3002, otherKey), 'off_filter'],
  ] as const) {
    it(`${name} followed by a failed page still decertifies`, async () => {
      const held = signed(1, 3001);
      await recordResolutionLabel(DB, held, NOW - 7200);
      await runStatements(DB, [
        metaStatement(DB, 'labels_certified_at', NOW - 7200),
        metaStatement(DB, 'labels_certified_count', 1),
        metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
        metaStatement(DB, 'labels_last_ok_at', NOW - 3600),
      ]);
      const { fetchPage } = corpusFetch([extra(), held, signed(3, 3000)], { failOnCall: 2 });

      const result = await runLabelReconcile(env, NOW, { fetchPage, pageSize: 2 });

      expect(result.complete).toBe(false);
      expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
      const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
        .find(l => l.startsWith('[label-reconcile]'));
      expect(line).toContain(`decertified=${reason}`);
    });
  }

  // A page holding only refused frames adds nothing new, so it ends the walk
  // without reaching onPage: the decertify then comes from the walk's result.
  it('a last page of only frames outside the filter still decertifies a certified copy', async () => {
    await recordResolutionLabel(DB, signed(1, 3001), NOW - 7200);
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
    ]);
    const page = [signed(7, 5000, otherKey)];

    const result = await runLabelReconcile(env, NOW, { fetchPage: async () => page });

    expect(result).toEqual({ complete: true, seen: 0, added: 0, certifiedNow: false });
    expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toContain('decertified=off_filter');
  });

  // Before certifying, the walk reads every stored row for its key with the
  // reader's own check. A row the reader would refuse blocks certification, so
  // the walk never certifies a copy whose next read fails with 502 (and the
  // walk after that would certify it again).
  for (const [name, damage] of [
    // The relay no longer returns this label, so the walk cannot repair it.
    ['a damaged row the relay no longer returns', (_good: SignedLabel) => ({ id: hex(4242), json: '{' })],
    // SQLite reads the first of two `tags` keys, JSON.parse the last, so the
    // repair condition sees a readable row and the reader does not.
    ['a row with two tags keys, the last unreadable', (good: SignedLabel) => ({
      id: good.id, json: JSON.stringify(good).replace(/}$/, ',"tags":"x"}'),
    })],
  ] as const) {
    it(`${name} blocks certification and causes no 502 loop`, async () => {
      const good = signed(1, 3001);
      const { id: damagedId, json } = damage(good);
      await DB.prepare(
        `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
         VALUES (?, 3001, ?, ?, 'publish', 5000)`,
      ).bind(damagedId, WORKER_SIGNER, json).run();
      await runStatements(DB, [metaStatement(DB, 'labels_last_ok_at', NOW - 3600)]);

      const result = await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([good]).fetchPage });

      expect(result.complete).toBe(true);
      expect(result.certifiedNow).toBe(false);
      const meta = await readMeta(DB);
      expect(meta.labels_certified_at).toBeUndefined();
      expect(meta.labels_certified_count).toBeUndefined();
      expect(meta.labels_last_ok_at).toBe(NOW - 3600);
      expect(await resolveLabelSource(DB, 'true', 'true', WORKER_SIGNER)).toBe('relay');
      const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
        .find(l => l.startsWith('[label-reconcile]'));
      expect(line).toMatch(/unreadableRows=1 .*certifyBlocked=unreadable/);
      expect(line).not.toContain(damagedId);
    });
  }

  // An existing certificate for the walking key is decertified, not only left
  // unrefreshed: the next indexed read would otherwise still answer 502 on
  // that row. last_ok stays as it was.
  it('a row the reader would refuse decertifies an existing certificate for the walking key', async () => {
    const good = signed(1, 3001);
    await recordResolutionLabel(DB, good, NOW - 7200);
    await DB.prepare(
      `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
       VALUES (?, 3001, ?, '{', 'publish', 5000)`,
    ).bind(hex(4242), WORKER_SIGNER).run();
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
      metaStatement(DB, 'labels_last_ok_at', NOW - 3600),
    ]);

    await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([good]).fetchPage });

    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    expect(meta.labels_certified_count).toBeUndefined();
    expect(meta.labels_last_ok_at).toBe(NOW - 3600);
    expect(await resolveLabelSource(DB, 'true', 'true', WORKER_SIGNER)).toBe('relay');
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/unreadableRows=1 .*certifyBlocked=unreadable/);
    expect(line).toContain('decertified=unreadable');
  });

  it('logs a failed decertify after the row check', async () => {
    const good = signed(1, 3001);
    await recordResolutionLabel(DB, good, NOW - 7200);
    await DB.prepare(
      `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
       VALUES (?, 3001, ?, '{', 'publish', 5000)`,
    ).bind(hex(4242), WORKER_SIGNER).run();
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
    ]);
    const db = faultyDb({ failPrepare: sql => /DELETE FROM report_index_meta/.test(sql) });

    await runLabelReconcile({ ...env, DB: db }, NOW, { fetchPage: corpusFetch([good]).fetchPage });

    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toContain('decertifyFailed=true');
    expect(line).not.toContain('decertified=');
  });

  // A certificate for another key is left alone: the reader already refuses
  // it for this key, and the other key's rows are not what was checked.
  it('a row the reader would refuse leaves a certificate for another key alone', async () => {
    const good = signed(1, 3001);
    await recordResolutionLabel(DB, good, NOW - 7200);
    await DB.prepare(
      `INSERT INTO resolution_labels (label_id, created_at, signer_pubkey, event_json, source, recorded_at)
       VALUES (?, 3001, ?, '{', 'publish', 5000)`,
    ).bind(hex(4242), WORKER_SIGNER).run();
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(getPublicKey(otherKey))),
    ]);

    await runLabelReconcile(env, NOW, { fetchPage: corpusFetch([good]).fetchPage });

    expect((await readMeta(DB)).labels_certified_at).toBe(NOW - 7200);
  });

  // A failed check proves nothing either way: it blocks certification but
  // leaves an existing certificate to go stale on its own.
  it('does not certify, or decertify, when the check of stored rows cannot read them', async () => {
    const held = signed(1, 3001);
    await recordResolutionLabel(DB, held, NOW - 7200);
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
    ]);
    const db = faultyDb({ failPrepare: sql => /SELECT label_id, event_json FROM resolution_labels/.test(sql) });
    const result = await runLabelReconcile({ ...env, DB: db }, NOW, { fetchPage: corpusFetch([held]).fetchPage });
    expect(result.certifiedNow).toBe(false);
    const meta = await readMeta(DB);
    expect(meta.labels_last_ok_at).toBeUndefined();
    expect(meta.labels_certified_at).toBe(NOW - 7200);
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/certifyBlocked=row_check_failed/);
    expect(line).not.toContain('count failed');
  });

  it('does not certify when a page fails', async () => {
    await runStatements(DB, [metaStatement(DB, 'labels_last_ok_at', NOW - 3600)]);
    const corpus = [signed(1, 3001), signed(2, 3002), signed(3, 3003)];
    const { fetchPage } = corpusFetch(corpus, { failOnCall: 2 });

    const result = await runLabelReconcile(env, NOW, { fetchPage, pageSize: 2 });

    expect(result.complete).toBe(false);
    expect(result.certifiedNow).toBe(false);
    expect((await rows()).map(r => r.label_id).sort()).toEqual([corpus[1].id, corpus[2].id].sort());
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    expect(meta.labels_last_ok_at).toBe(NOW - 3600);
  });

  it('does not certify a truncated walk', async () => {
    const corpus = [signed(1, 3001), signed(2, 3002), signed(3, 3003)];
    const { fetchPage } = corpusFetch(corpus);

    const result = await runLabelReconcile(env, NOW, { fetchPage, pageSize: 2, maxPages: 1 });

    expect(result).toEqual({ complete: false, seen: 2, added: 2, certifiedNow: false });
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    expect(meta.labels_certified_count).toBeUndefined();
    expect(meta.labels_last_ok_at).toBeUndefined();
  });

  it('skips labels from another signer', async () => {
    const mine = signed(1, 3001);
    const theirs = signed(2, 3002, otherKey);
    const { fetchPage } = corpusFetch([mine, theirs]);

    const result = await runLabelReconcile(env, NOW, { fetchPage });

    expect(result.added).toBe(1);
    expect((await rows()).map(r => r.label_id)).toEqual([mine.id]);
  });

  it('logs counts only, with the D1 rows the relay did not return', async () => {
    // Recorded at publish time, but the relay no longer returns it.
    const gone = signed(9, 2009);
    await recordResolutionLabel(DB, gone, NOW - 7200);
    const { fetchPage } = corpusFetch([signed(1, 3001)]);

    await runLabelReconcile(env, NOW, { fetchPage });

    const text = vi.mocked(console.log).mock.calls.flat().map(String).join('\n');
    expect(text).toMatch(/absentFromRelay=1\b/);
    expect(text).not.toContain(gone.id);
    expect(text).not.toContain(WORKER_SIGNER);
    // The absent row is never deleted.
    expect((await rows()).map(r => r.label_id)).toContain(gone.id);
  });

  it('logs the absent count as unknown on an incomplete walk', async () => {
    const { fetchPage } = corpusFetch([signed(1, 3001)], { failOnCall: 1 });
    await runLabelReconcile(env, NOW, { fetchPage });
    const text = vi.mocked(console.log).mock.calls.flat().map(String).join('\n');
    expect(text).toMatch(/absentFromRelay=unknown/);
  });

  // A D1 that forwards to the real one, except where a test makes one call fail.
  function faultyDb(opts: { failPrepare?: (sql: string) => boolean; failBatchCall?: number }): D1Database {
    let batches = 0;
    return {
      prepare: (sql: string) => {
        if (opts.failPrepare?.(sql)) throw new Error('count failed');
        return DB.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => {
        batches += 1;
        if (batches === opts.failBatchCall) return Promise.reject(new Error('insert failed'));
        return DB.batch(statements);
      },
    } as unknown as D1Database;
  }

  // The backstop after a page write: the missing-label check found nothing, but
  // the write still inserted a row (the row vanished between the two). The
  // certified copy lacked that label, so it is decertified after the write.
  it('a row that vanishes between the missing-label check and the write still decertifies', async () => {
    const held = signed(1, 3001);
    await recordResolutionLabel(DB, held, NOW - 7200);
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 1),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
      metaStatement(DB, 'labels_last_ok_at', NOW - 3600),
    ]);
    let checked = false;
    const db = {
      prepare: (sql: string) => {
        if (sql.includes('AS held FROM resolution_labels')) checked = true;
        return DB.prepare(sql);
      },
      batch: async (statements: D1PreparedStatement[]) => {
        const out = await DB.batch(statements);
        if (checked) {
          checked = false;
          await DB.prepare('DELETE FROM resolution_labels WHERE label_id = ?').bind(held.id).run();
        }
        return out;
      },
    } as unknown as D1Database;

    const result = await runLabelReconcile({ ...env, DB: db }, NOW, { fetchPage: corpusFetch([held]).fetchPage });

    expect(result).toEqual({ complete: true, seen: 1, added: 1, certifiedNow: false });
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toContain('decertified=inserted');
  });

  it('a failed absent count still reports the certified run, with the count unknown', async () => {
    const db = faultyDb({ failPrepare: sql => sql.includes('SELECT COUNT(*) AS n FROM resolution_labels') });
    const { fetchPage } = corpusFetch([signed(1, 3001)]);

    const result = await runLabelReconcile({ ...env, DB: db }, NOW, { fetchPage });

    expect(result).toEqual({ complete: true, seen: 1, added: 1, certifiedNow: true });
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBe(NOW);
    expect(meta.labels_last_ok_at).toBe(NOW);
    const lines = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .filter(l => l.startsWith('[label-reconcile]'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/complete=true certifiedNow=true absentFromRelay=unknown/);
    expect(lines[0]).not.toContain('count failed');
  });

  it('does not certify when a page\'s D1 insert fails after a good relay page', async () => {
    await runStatements(DB, [metaStatement(DB, 'labels_last_ok_at', NOW - 3600)]);
    const corpus = [signed(1, 3001), signed(2, 3002), signed(3, 3003)];
    const { fetchPage } = corpusFetch(corpus);
    // The first page's insert lands; the second page's insert is rejected.
    const db = faultyDb({ failBatchCall: 2 });

    const result = await runLabelReconcile({ ...env, DB: db }, NOW, { fetchPage, pageSize: 2 });

    expect(result.complete).toBe(false);
    expect(result.certifiedNow).toBe(false);
    expect((await rows()).map(r => r.label_id).sort()).toEqual([corpus[1].id, corpus[2].id].sort());
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    expect(meta.labels_last_ok_at).toBe(NOW - 3600);
  });

  // A page whose write failed may have held labels the copy lacks: doubt the copy.
  it('a page write that fails mid-walk decertifies a certified copy', async () => {
    const corpus = [signed(1, 3001), signed(2, 3002), signed(3, 3003)];
    for (const l of corpus) await recordResolutionLabel(DB, l, NOW - 7200);
    await runStatements(DB, [
      metaStatement(DB, 'labels_certified_at', NOW - 7200),
      metaStatement(DB, 'labels_certified_count', 3),
      metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
    ]);
    const db = faultyDb({ failBatchCall: 2 });

    const result = await runLabelReconcile({ ...env, DB: db }, NOW, { fetchPage: corpusFetch(corpus).fetchPage, pageSize: 2 });

    expect(result.complete).toBe(false);
    const meta = await readMeta(DB);
    expect(meta.labels_certified_at).toBeUndefined();
    expect(meta.labels_doubt_at).toBeTypeOf('number');
    const line = vi.mocked(console.log).mock.calls.map(c => c.map(String).join(' '))
      .find(l => l.startsWith('[label-reconcile]'));
    expect(line).toMatch(/decertified=write_failed/);
    expect(line).not.toContain('insert failed');
  });

  it('returns an empty run without a signer', async () => {
    const { fetchPage, filters } = corpusFetch([signed(1, 3001)]);
    const result = await runLabelReconcile({ ...env, NOSTR_NSEC: 'not-a-key' }, NOW, { fetchPage });
    expect(result).toEqual({ complete: false, seen: 0, added: 0, certifiedNow: false });
    expect(filters).toEqual([]);
  });

  it('claims at most one run per hour', async () => {
    const t = NOW;
    expect(await claimLabelReconcile(DB, t)).toBe(true);
    expect(await claimLabelReconcile(DB, t + 3599)).toBe(false);
    expect(await claimLabelReconcile(DB, t + 3600)).toBe(true);
    expect((await readMeta(DB)).labels_last_attempt_at).toBe(t + 3600);
  });

  // A relay socket that records every REQ filter it is sent, serving `corpus`.
  function stubRelay(corpus: SignedLabel[]) {
    const filters: Array<Record<string, unknown>> = [];
    class FakeWebSocket {
      private listeners = new Map<string, Array<(event: unknown) => void>>();
      constructor(_url: string) { setTimeout(() => this.emit('open', {}), 0); }
      addEventListener(type: string, listener: (event: unknown) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type)!.push(listener);
      }
      send(raw: string) {
        const [verb, subId, filter] = JSON.parse(raw) as [string, string, Record<string, unknown>];
        if (verb !== 'REQ') return;
        filters.push(filter);
        const until = filter.until as number | undefined;
        const page = [...corpus].sort((a, b) => b.created_at - a.created_at)
          .filter(e => until === undefined || e.created_at <= until)
          .slice(0, filter.limit as number);
        setTimeout(() => {
          for (const ev of page) this.emit('message', { data: JSON.stringify(['EVENT', subId, ev]) });
          this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
        }, 0);
      }
      close() { /* no-op */ }
      private emit(type: string, event: unknown) {
        for (const handler of this.listeners.get(type) || []) handler(event);
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket as never);
    return filters;
  }

  // The final review's repro for a page byte budget: a valid label at 3000, an
  // oversized frame outside the filter at 1000, then a valid label at 2000. A
  // budget cut at the oversized frame, before any check saw it, took its
  // created_at as the cursor, skipped the label at 2000 and certified with no
  // refusal. Without a budget the walk sees the frame, keeps the label and
  // blocks certification.
  it('an oversized frame outside the filter neither skips a label nor lets the walk certify', async () => {
    const newest = signed(1, 3000);
    const middle = signed(2, 2000);
    const oversized = { ...signed(9, 1000, otherKey), content: 'x'.repeat(9 * 1024 * 1024) };
    class ScriptedRelay {
      private listeners = new Map<string, Array<(event: unknown) => void>>();
      constructor(_url: string) { setTimeout(() => this.emit('open', {}), 0); }
      addEventListener(type: string, listener: (event: unknown) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type)!.push(listener);
      }
      send(raw: string) {
        const [verb, subId, filter] = JSON.parse(raw) as [string, string, Record<string, unknown>];
        if (verb !== 'REQ') return;
        const until = filter.until as number | undefined;
        const page = until === undefined
          ? [newest, oversized, middle]
          : [newest, middle].filter(e => e.created_at <= until);
        setTimeout(() => {
          for (const ev of page) this.emit('message', { data: JSON.stringify(['EVENT', subId, ev]) });
          this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
        }, 0);
      }
      close() { /* no-op */ }
      private emit(type: string, event: unknown) {
        for (const handler of this.listeners.get(type) || []) handler(event);
      }
    }
    vi.stubGlobal('WebSocket', ScriptedRelay as never);

    const result = await runLabelReconcile(env, NOW);

    expect(result.certifiedNow).toBe(false);
    expect((await rows()).map(r => r.label_id).sort()).toEqual([newest.id, middle.id].sort());
    expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
  });

  // The review's repro: page one returns label A; the continuation fails with
  // an object CLOSED, then sends an array EOSE. The CLOSED fails that page, so
  // the walk does not certify a copy holding only A.
  it('a continuation the relay closes, in object shape, fails the walk even if an EOSE follows', async () => {
    const only = signed(1, 3000);
    const filters: Array<Record<string, unknown>> = [];
    class ClosingRelay {
      private listeners = new Map<string, Array<(event: unknown) => void>>();
      constructor(_url: string) { setTimeout(() => this.emit('open', {}), 0); }
      addEventListener(type: string, listener: (event: unknown) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type)!.push(listener);
      }
      send(raw: string) {
        const [verb, subId, filter] = JSON.parse(raw) as [string, string, Record<string, unknown>];
        if (verb !== 'REQ') return;
        filters.push(filter);
        setTimeout(() => {
          if (filter.until === undefined) {
            this.emit('message', { data: JSON.stringify(['EVENT', subId, only]) });
          } else {
            this.emit('message', { data: JSON.stringify({ 0: 'CLOSED', 1: subId, 2: 'error: could not complete query' }) });
          }
          this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
        }, 0);
      }
      close() { /* no-op */ }
      private emit(type: string, event: unknown) {
        for (const handler of this.listeners.get(type) || []) handler(event);
      }
    }
    vi.stubGlobal('WebSocket', ClosingRelay as never);

    const result = await runLabelReconcile(env, NOW);

    // The first page succeeded (A is stored) and the walk asked for the
    // continuation, so the failure is the CLOSED on the second page.
    expect((await rows()).map(r => r.label_id)).toEqual([only.id]);
    expect(filters.map(f => f.until)).toEqual([undefined, 3000]);
    expect(result.complete).toBe(false);
    expect(result.certifiedNow).toBe(false);
    expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
  });

  // A relay frame the walk cannot decode: page one carries a label, then a
  // second label's EVENT frame cut short, then a valid EOSE. A read that
  // dropped the cut frame would confirm the page without that label, and the
  // walk would certify, or refresh, a copy lacking it. The reconcile reads each
  // page strictly, so the page fails and the EOSE after it confirms nothing.
  describe('a relay frame the walk cannot decode', () => {
    const newest = signed(1, 3000);
    const cut = signed(2, 2000);
    function stubCutFrameRelay() {
      class CutFrameRelay {
        private listeners = new Map<string, Array<(event: unknown) => void>>();
        constructor(_url: string) { setTimeout(() => this.emit('open', {}), 0); }
        addEventListener(type: string, listener: (event: unknown) => void) {
          if (!this.listeners.has(type)) this.listeners.set(type, []);
          this.listeners.get(type)!.push(listener);
        }
        send(raw: string) {
          const [verb, subId] = JSON.parse(raw) as [string, string];
          if (verb !== 'REQ') return;
          setTimeout(() => {
            this.emit('message', { data: JSON.stringify(['EVENT', subId, newest]) });
            this.emit('message', { data: JSON.stringify(['EVENT', subId, cut]).slice(0, 100) });
            this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
          }, 0);
        }
        close() { /* no-op */ }
        private emit(type: string, event: unknown) {
          for (const handler of this.listeners.get(type) || []) handler(event);
        }
      }
      vi.stubGlobal('WebSocket', CutFrameRelay as never);
    }

    it('fails the page, so the first walk does not certify the copy', async () => {
      stubCutFrameRelay();

      const result = await runLabelReconcile(env, NOW);

      expect(result).toEqual({ complete: false, seen: 0, added: 0, certifiedNow: false });
      expect(await rows()).toEqual([]);
      expect((await readMeta(DB)).labels_certified_at).toBeUndefined();
    });

    it('fails the page, so a walk over a certified copy does not refresh its certificate', async () => {
      await recordResolutionLabel(DB, newest, NOW - 7200);
      await runStatements(DB, [
        metaStatement(DB, 'labels_certified_at', NOW - 7200),
        metaStatement(DB, 'labels_certified_count', 1),
        metaStatement(DB, 'labels_certified_signer', signerFingerprint(WORKER_SIGNER)),
        metaStatement(DB, 'labels_last_ok_at', NOW - 3600),
      ]);
      stubCutFrameRelay();

      const result = await runLabelReconcile(env, NOW);

      expect(result.complete).toBe(false);
      expect(result.certifiedNow).toBe(false);
      const meta = await readMeta(DB);
      // As for any failed walk, the certificate is left to go stale.
      expect(meta.labels_certified_at).toBe(NOW - 7200);
      expect(meta.labels_last_ok_at).toBe(NOW - 3600);
      expect(meta.labels_certified_count).toBe(1);
      expect((await rows()).map(r => r.label_id)).toEqual([newest.id]);
    });
  });

  it('does nothing while the sync switch is off', async () => {
    const filters = stubRelay([signed(1, 3001)]);
    for (const flag of [undefined, 'false', 'TRUE']) {
      const result = await maybeRunLabelReconcile({ ...env, ...(flag === undefined ? {} : { LABEL_INDEX_SYNC: flag }) }, NOW);
      expect(result, String(flag)).toBeNull();
    }
    expect(filters).toEqual([]);
    expect((await readMeta(DB)).labels_last_attempt_at).toBeUndefined();
    expect(await rows()).toEqual([]);
  });

  it('with the switch on, claims the hour and walks the relay for the signer\'s labels', async () => {
    const corpus = [signed(1, 3001)];
    const filters = stubRelay(corpus);

    const first = await maybeRunLabelReconcile({ ...env, LABEL_INDEX_SYNC: 'true' }, NOW);
    const second = await maybeRunLabelReconcile({ ...env, LABEL_INDEX_SYNC: 'true' }, NOW + 60);

    expect(first).toEqual({ complete: true, seen: 1, added: 1, certifiedNow: true });
    expect(second).toBeNull();
    expect(filters[0]).toEqual({
      authors: [WORKER_SIGNER], '#L': ['moderation/resolution'], kinds: [1985], limit: LABEL_PAGE_SIZE,
    });
    expect((await readMeta(DB)).labels_last_attempt_at).toBe(NOW);
  });

  it('uses a 60 s page timeout and no page byte budget', async () => {
    const opts = labelReconcileWalkOptions(RELAY_URL, WORKER_SIGNER);
    expect(opts).toEqual({
      relayUrl: RELAY_URL,
      filter: { authors: [WORKER_SIGNER], '#L': ['moderation/resolution'] },
      kind: 1985,
      pageSize: LABEL_PAGE_SIZE,
      maxPages: LABEL_MAX_PAGES,
      pageTimeoutMs: 60000,
      matches: expect.any(Function),
    });
    expect(LABEL_RECONCILE_PAGE_TIMEOUT_MS).toBe(60000);

    // The walk's own check of the filter: this key, the namespace, any shape.
    const mine = signed(1, 3001);
    expect(opts.matches!(mine)).toBe(true);
    expect(opts.matches!(signed(2, 3002, otherKey))).toBe(false);
    expect(opts.matches!({ ...mine, tags: [['L', 'moderation/other']] })).toBe(false);
    for (const frame of [null, 5, 'x', { pubkey: WORKER_SIGNER, tags: 'x' }, { pubkey: WORKER_SIGNER, tags: [null] }]) {
      expect(opts.matches!(frame), JSON.stringify(frame)).toBe(false);
    }

    // runLabelReconcile walks with exactly these options (plus the test seam).
    const walk = vi.spyOn(relayWalk, 'walkRelayEvents');
    const { fetchPage } = corpusFetch([]);
    await runLabelReconcile(env, NOW, { fetchPage });
    expect(walk).toHaveBeenCalledTimes(1);
    expect(walk.mock.calls[0][0]).toEqual({ ...opts, fetchPage, matches: expect.any(Function) });
  });

  // The path scheduled() takes: no test seam, so the walk opens its own relay
  // pages with the page timeout it is given here.
  it('the hourly entry point walks with the 60 s page timeout and no test seam', async () => {
    const walk = vi.spyOn(relayWalk, 'walkRelayEvents')
      .mockResolvedValue({ complete: false, truncated: false, pages: 0, rejected: 0 });

    await maybeRunLabelReconcile({ ...env, LABEL_INDEX_SYNC: 'true' }, NOW);

    expect(walk).toHaveBeenCalledTimes(1);
    expect(walk.mock.calls[0][0]).toEqual({
      relayUrl: RELAY_URL,
      filter: { authors: [WORKER_SIGNER], '#L': ['moderation/resolution'] },
      kind: 1985,
      pageSize: LABEL_PAGE_SIZE,
      maxPages: LABEL_MAX_PAGES,
      pageTimeoutMs: 60000,
      matches: expect.any(Function),
    });
  });
});
