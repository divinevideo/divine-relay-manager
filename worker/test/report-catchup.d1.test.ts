// ABOUTME: Restart catch-up against real D1: a report filed while the listener was down gets the live handler, once.
// ABOUTME: A fake relay answers the walk's REQs and the live subscription; fetch records NIP-86 calls and webhook posts.

import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event as NostrEvent } from 'nostr-tools';
import { ensureSchema } from '../src/db';
import { CLAIMED_REPORT_IDS_CAP, ReportWatcher, type ReportWatcherEnv } from '../src/ReportWatcher';
import {
  CATCHUP_CLOCK_MARGIN_SECONDS,
  CATCHUP_MAX_D1_QUERIES_PER_PASS,
  CATCHUP_MAX_PENDING_WINDOWS,
  CATCHUP_MIN_ATTEMPT_INTERVAL_MS,
  CATCHUP_OVERLAP_SECONDS,
  CATCHUP_PAGE_BYTE_BUDGET,
  CATCHUP_RELAY_CLOCK_ALLOWANCE_SECONDS,
  CATCHUP_SUCCESS_INTERVAL_MS,
  addPendingWindow,
  addStoppedPeriod,
  planCatchUpWindow,
  runPendingCatchUp,
  stopPeriodFor,
  type CatchUpWindow,
} from '../src/report-catchup';
import { collectToday, readToday } from '../src/today';
import { tickTodayAlerts } from '../src/today-alerts';
import { metaStatement, reportIndexRowStatements, type SignedReport } from '../src/report-index';
import {
  findUnprocessedReportIds,
  REPORT_PROCESSING_GRACE_SECONDS,
  REPORT_RETRY_BACKOFF_SECONDS,
  REPORT_RETRY_BATCH_SIZE,
  REPORT_RETRY_KEYCAST_TIMEOUT_MS,
  REPORT_RETRY_MAX_ATTEMPTS,
} from '../src/report-arrivals';
import { partialEnv } from '../src/test-helpers/partial-env';
import { createQuarantineIO } from '../src/sexual-quarantine-io';
import { sendReportIndexAlert } from '../src/report-index-alerts';
import * as relayProfile from '../src/relay-profile';

vi.mock('../src/relay-profile', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/relay-profile')>(),
  fetchAccountIdentity: vi.fn().mockResolvedValue({ completed: true, profile: null }),
}));
// Only reached when a test turns the sexual quarantine on; it then reads the
// reported video through this IO instead of a relay.
vi.mock('../src/sexual-quarantine-io', () => ({ createQuarantineIO: vi.fn() }));

const RELAY_URL = 'wss://relay.catchup.test';
const MANAGEMENT_URL = 'https://relay.catchup.test/';
const WEBHOOK_URL = 'https://hooks.example.test/report-index';
// Throwaway test key (the one ReportWatcher.test.ts uses). Never a real signer.
const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';

// ---------------------------------------------------------------------------
// Fake relay
// ---------------------------------------------------------------------------

type Listener = (event: unknown) => void;

const relay = {
  corpus: [] as NostrEvent[],
  // Every non-live REQ filter, in the order the relay received them.
  queries: [] as Array<Record<string, unknown>>,
  live: null as { socket: FakeSocket; subId: string } | null,
  // Runs before the relay answers query n (0-based).
  beforeAnswer: undefined as undefined | ((n: number) => Promise<void>),
  // Query numbers the relay ends with CLOSED instead of answering.
  closeQueries: new Set<number>(),
  // Every socket opened, in order. With autoOpen off, a socket stays
  // CONNECTING until the test opens it.
  sockets: [] as FakeSocket[],
  autoOpen: true,
  // How the relay answers the live subscription: EOSE (healthy), CLOSED (the
  // relay refuses or aborts it), or nothing.
  liveReply: 'eose' as 'eose' | 'closed' | 'none',
  // The relay's clock. Like funnelcake, which adds created_at <= now() to every
  // REQ, the fake relay never returns a report dated after it.
  now: () => Math.floor(Date.now() / 1000),
  reset() {
    this.corpus = [];
    this.queries = [];
    this.live = null;
    this.beforeAnswer = undefined;
    this.closeQueries = new Set();
    this.sockets = [];
    this.autoOpen = true;
    this.liveReply = 'eose';
    this.now = () => Math.floor(Date.now() / 1000);
  },
  pushLive(event: NostrEvent) {
    if (!this.live) throw new Error('no live subscription');
    this.live.socket.emit('message', { data: JSON.stringify(['EVENT', this.live.subId, event]) });
  },
};

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  private listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    if (url !== RELAY_URL) throw new Error(`unexpected relay ${url}`);
    relay.sockets.push(this);
    if (relay.autoOpen) setTimeout(() => this.open(), 0);
  }

  open(): void {
    if (this.readyState !== FakeSocket.CONNECTING) return;
    this.readyState = FakeSocket.OPEN;
    this.emit('open', {});
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    const message = JSON.parse(data) as unknown[];
    if (message[0] !== 'REQ') return;
    const subId = message[1] as string;
    const filter = message[2] as Record<string, unknown>;
    if (filter.limit === 0) {
      relay.live = { socket: this, subId };
      const reply = relay.liveReply;
      if (reply !== 'none') {
        setTimeout(() => {
          const message = reply === 'eose' ? ['EOSE', subId] : ['CLOSED', subId, 'rate-limited: synthetic'];
          this.emit('message', { data: JSON.stringify(message) });
        }, 0);
      }
      return;
    }
    const n = relay.queries.length;
    relay.queries.push(filter);
    void this.answer(subId, filter, n);
  }

  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.emit('close', { code: 1000, reason: '' });
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  private async answer(subId: string, filter: Record<string, unknown>, n: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 0));
    await relay.beforeAnswer?.(n);
    if (this.readyState !== FakeSocket.OPEN) return;
    if (relay.closeQueries.has(n)) {
      this.emit('message', { data: JSON.stringify(['CLOSED', subId, 'error: synthetic failure']) });
      return;
    }
    const kinds = filter.kinds as number[];
    const since = filter.since as number | undefined;
    const until = filter.until as number | undefined;
    const relayNow = relay.now();
    const rows = relay.corpus
      .filter(e => kinds.includes(e.kind)
        && e.created_at <= relayNow
        && (since === undefined || e.created_at >= since)
        && (until === undefined || e.created_at <= until))
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
      .slice(0, filter.limit as number);
    for (const e of rows) this.emit('message', { data: JSON.stringify(['EVENT', subId, e]) });
    this.emit('message', { data: JSON.stringify(['EOSE', subId]) });
  }
}

// ---------------------------------------------------------------------------
// Durable Object state, fetch, D1
// ---------------------------------------------------------------------------

function makeState() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  let gate: Promise<unknown> = Promise.resolve();
  const pending: Promise<unknown>[] = [];
  // Awaited by every get after it reads and before it returns, so a test can
  // pause a reader between its get and its put and let another writer in.
  let onGet: ((key: string) => Promise<void>) | undefined;
  const ops = {
    // Copies, as Durable Object storage does: a caller mutating what it read
    // must not change what is stored.
    get: async (key: string | string[]) => {
      if (Array.isArray(key)) return new Map(key.filter(k => data.has(k)).map(k => [k, structuredClone(data.get(k))]));
      const value = structuredClone(data.get(key));
      await onGet?.(key);
      return value;
    },
    put: async (key: string, value: unknown) => { data.set(key, structuredClone(value)); },
    delete: async (key: string) => data.delete(key),
    list: async ({ prefix = '', limit = Infinity, startAfter = '' }: { prefix?: string; limit?: number; startAfter?: string } = {}) =>
      new Map([...data].filter(([key]) => key.startsWith(prefix) && key > startAfter)
        .sort(([a], [b]) => a.localeCompare(b)).slice(0, limit)),
    getAlarm: async () => alarm,
    setAlarm: async (time: number) => { alarm = time; },
    deleteAlarm: async () => { alarm = null; },
  };
  // Transactions run one at a time, as in Durable Object storage: a second
  // transaction waits for the first to commit.
  let txChain: Promise<unknown> = Promise.resolve();
  const storage = {
    ...ops,
    transaction: <T>(fn: (tx: typeof ops) => Promise<T>): Promise<T> => {
      const run = txChain.then(() => fn(ops));
      txChain = run.catch(() => undefined);
      return run;
    },
  };
  const state = {
    storage,
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
      const result = gate.then(fn);
      gate = result.catch(() => undefined);
      return result;
    },
    waitUntil: (promise: Promise<unknown>) => { pending.push(promise); },
  };
  return {
    state: state as unknown as DurableObjectState,
    storage: storage as unknown as DurableObjectStorage,
    data,
    pending,
    setOnGet: (hook: ((key: string) => Promise<void>) | undefined) => { onGet = hook; },
  };
}

// Waits until every background task the watcher handed to waitUntil, and every
// task those started, has settled.
async function settle(pending: Promise<unknown>[]): Promise<void> {
  let idle = 0;
  while (idle < 3) {
    await new Promise(resolve => setTimeout(resolve, 10));
    if (pending.length === 0) { idle += 1; continue; }
    idle = 0;
    await Promise.allSettled(pending.splice(0));
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

let nip86: Array<{ method: string; params: unknown[] }> = [];
let webhookPosts: Array<{ text: string }> = [];
let webhookStatus = 200;
// Runs inside the NIP-86 fetch for banevent, before it answers.
let onBan: ((params: unknown[]) => Promise<void>) | undefined;

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = JSON.parse(String(init?.body ?? (input instanceof Request ? await input.text() : '{}')));
    if (url === WEBHOOK_URL) {
      webhookPosts.push(body);
      return new Response(null, { status: webhookStatus });
    }
    if (url === MANAGEMENT_URL) {
      nip86.push({ method: body.method, params: body.params });
      if (body.method === 'banevent' && onBan) await onBan(body.params);
      return Response.json({ result: true });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
}

let mf: Miniflare;
let DB: D1Database;

beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };', compatibilityDate: '2024-12-01', d1Databases: ['DB'] });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  await ensureSchema(DB);
});
afterAll(async () => { await mf.dispose(); });

beforeEach(async () => {
  for (const table of ['report_index_refs', 'report_index', 'report_arrivals', 'report_index_meta', 'moderation_decisions', 'moderation_targets', 'age_review_cases']) {
    await DB.prepare(`DELETE FROM ${table}`).run();
  }
  relay.reset();
  nip86 = [];
  webhookPosts = [];
  webhookStatus = 200;
  onBan = undefined;
  vi.stubGlobal('WebSocket', FakeSocket);
  stubFetch();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function watcherEnv(overrides: Partial<ReportWatcherEnv> = {}): ReportWatcherEnv {
  return partialEnv<ReportWatcherEnv>({
    DB,
    NOSTR_NSEC: TEST_NSEC,
    RELAY_URL,
    MANAGEMENT_PATH: '/',
    AUTO_HIDE_ENABLED: 'true',
    ENVIRONMENT: 'test',
    ...overrides,
  });
}

async function newWatcher(overrides: Partial<ReportWatcherEnv> = {}) {
  const s = makeState();
  const watcher = new ReportWatcher(s.state, watcherEnv(overrides));
  // The constructor's restore runs behind the concurrency gate; let it finish.
  await s.state.blockConcurrencyWhile(async () => {});
  const post = async (path: string) => watcher.fetch(new Request(`https://do${path}`, { method: 'POST' }));
  return { watcher, ...s, post };
}

const reporterKey = generateSecretKey();
const nowSec = () => Math.floor(Date.now() / 1000);
const hex = (n: number) => n.toString(16).padStart(64, '0');

function signed(tags: string[][], createdAt: number): NostrEvent {
  return finalizeEvent({ kind: 1984, created_at: createdAt, content: '', tags }, reporterKey);
}
// Immediate tier, trusted client: one report hides the event.
const minorsReport = (target: string, createdAt: number) =>
  signed([['e', target], ['report', 'sexual_minors'], ['client', 'diVine']], createdAt);
const underageReport = (pubkey: string, createdAt: number) =>
  signed([['p', pubkey], ['report', 'NS-underageUser'], ['client', 'diVine']], createdAt);

async function seedHeartbeat(at: number) {
  await metaStatement(DB, 'watcher_last_alive_at', at).run();
}
// Moves the watcher's clock (and the fake relay's) by ms; restored after each test.
const shiftClock = (ms: number) => {
  const real = Date.now.bind(Date);
  return vi.spyOn(Date, 'now').mockImplementation(() => real() + ms);
};
// After a connect's pass, only the part of its window the relay could not show
// yet is left pending (see runPendingCatchUp): from just before the pass to the
// clock margin past the connect.
function expectOnlyUnseenTail(windows: unknown, connectedAt: number) {
  expect(windows).toEqual([{ since: expect.any(Number), until: expect.any(Number) }]);
  const [w] = windows as CatchUpWindow[];
  expect(w.since).toBeGreaterThanOrEqual(connectedAt - CATCHUP_RELAY_CLOCK_ALLOWANCE_SECONDS + 1);
  expect(w.until).toBeGreaterThanOrEqual(connectedAt + CATCHUP_CLOCK_MARGIN_SECONDS);
}
// The catch-up deps the watcher supplies from storage, for tests that run a
// pass directly: the saved stopped periods, and no replay reach.
const periodDeps = (storage: DurableObjectStorage) => ({
  stoppedPeriods: async () => (await storage.get<Array<{ after: number; until: number }>>('report-catchup-stopped-periods')) ?? [],
  otherReachFloor: async () => Infinity,
});
const bansFor = (target: string) => nip86.filter(c => c.method === 'banevent' && c.params[0] === target);
const allRows = async (sql: string) => (await DB.prepare(sql).all()).results ?? [];

function wrapCountingDb(db: D1Database, onQuery: () => void): D1Database {
  const rawStatements = new WeakMap<object, D1PreparedStatement>();
  const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        const val = Reflect.get(target, prop);
        if (typeof val !== 'function') return val;
        if (prop === 'bind') return (...args: unknown[]) => wrapStmt(val.apply(target, args) as D1PreparedStatement);
        if (prop === 'run' || prop === 'first' || prop === 'all' || prop === 'raw') {
          return (...args: unknown[]) => {
            onQuery();
            return val.apply(target, args);
          };
        }
        return val.bind(target);
      },
    });
    rawStatements.set(proxy, stmt);
    return proxy;
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrapStmt(target.prepare(sql));
      if (prop === 'batch') {
        return (stmts: D1PreparedStatement[]) => {
          onQuery();
          return target.batch(stmts.map(s => rawStatements.get(s as object) ?? s));
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('catch-up when the listener connects', () => {
  it('runs auto-hide and age-review intake on a report filed while the watcher was down', async () => {
    const now = nowSec();
    const aliveAt = now - 120;
    await seedHeartbeat(aliveAt);
    const targetA = hex(0xa1);
    const pubkeyB = getPublicKey(generateSecretKey());
    const a = minorsReport(targetA, now - 60);
    const b = underageReport(pubkeyB, now - 60);
    relay.corpus = [a, b];

    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);

    // The window comes from the watcher's own clock, with the overlap, and every
    // catch-up REQ names the kind and both bounds.
    expect(relay.queries.length).toBeGreaterThan(0);
    for (const q of relay.queries) {
      expect(q.kinds).toEqual([1984]);
      expect(q.since).toBe(aliveAt - 600);
      expect(typeof q.until).toBe('number');
    }
    // Two minutes past the connect, for a client clock that runs fast.
    expect(relay.queries[0].until as number).toBeGreaterThanOrEqual(now + 120);

    expect(bansFor(targetA)).toHaveLength(1);
    expect(await allRows(`SELECT pubkey FROM age_review_cases WHERE pubkey = '${pubkeyB}'`)).toHaveLength(1);
    expect(await allRows('SELECT report_id, source FROM report_index ORDER BY report_id')).toEqual(
      [a.id, b.id].sort().map(id => ({ report_id: id, source: 'catchup' })),
    );
    expect((await allRows('SELECT report_id FROM report_arrivals ORDER BY report_id')).map(r => r.report_id)).toEqual([a.id, b.id].sort());

    // The window is done but for the part the relay could not show yet; the
    // cron's pass inside the 30-second floor waits.
    expectOnlyUnseenTail(w.data.get('report-catchup-windows'), now);
    const response = await w.post('/internal/report-catchup');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ran: false });
  });

  it('opens no second age-review case when catch-up re-runs a report whose case a moderator already closed', async () => {
    // The live path handled this report and opened its case, but the arrival
    // write failed and the in-memory claim was lost in a restart, so catch-up
    // finds the report unseen in the overlap. A moderator closed the case in
    // between.
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const pubkeyB = getPublicKey(generateSecretKey());
    const b = underageReport(pubkeyB, now - 60);
    relay.corpus = [b];
    const closedCase = crypto.randomUUID();
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, reporter_pubkey, report_id, suspected_age_band, state,
      allowed_resolution, created_via, closed_at)
      VALUES (?, ?, ?, ?, 'age_13_15', 'cleared', 'parent_video_or_email', 'report', datetime('now'))`)
      .bind(closedCase, pubkeyB, b.pubkey, b.id).run();

    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);

    expect(await allRows(`SELECT id FROM age_review_cases WHERE pubkey = '${pubkeyB}'`)).toEqual([{ id: closedCase }]);
    // Catch-up still records the report it found.
    expect(await allRows(`SELECT report_id FROM report_arrivals WHERE report_id = '${b.id}'`)).toHaveLength(1);
  });

  it('skips a report already in report_arrivals', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const targetA = hex(0xa2);
    const a = minorsReport(targetA, now - 60);
    relay.corpus = [a];
    await DB.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind(a.id, now - 60).run();

    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);

    expect(relay.queries.length).toBeGreaterThan(0);
    expect(bansFor(targetA)).toHaveLength(0);
    expect(await allRows('SELECT report_id FROM report_index')).toEqual([]);
  });

  it('indexes but runs no auto-hide or age review after a deliberate stop', async () => {
    const w = await newWatcher();
    // First connect ever: no heartbeat yet, so nothing to catch up.
    await w.post('/start');
    await settle(w.pending);
    // The heartbeat stamps once this connection's window is planned.
    await w.watcher.alarm();
    const stamped = await DB.prepare("SELECT value FROM report_index_meta WHERE key = 'watcher_last_alive_at'").first<{ value: number }>();
    expect(stamped?.value).toBeGreaterThan(0);

    await w.post('/stop');
    expect(w.data.get('report-watcher-deliberate-stop')).toEqual(expect.any(Number));

    // No outage: the last heartbeat came just before the stop. Rewind both
    // clocks so the stopped period has room for reports.
    const now = nowSec();
    await seedHeartbeat(now - 60);
    w.data.set('report-watcher-deliberate-stop', now - 30);
    // Seen live before the stop: the handler-on slice reaches it, and the
    // seen check filters it.
    const seenLive = minorsReport(hex(0xa9), now - 45);
    await DB.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind(seenLive.id, now - 45).run();
    const targetA = hex(0xa3);
    const pubkeyB = getPublicKey(generateSecretKey());
    const a = minorsReport(targetA, now - 10);
    const b = underageReport(pubkeyB, now - 10);
    relay.corpus = [seenLive, a, b];

    await w.post('/start');
    await settle(w.pending);

    expect(relay.queries.length).toBeGreaterThan(0);
    expect(await allRows('SELECT report_id, source FROM report_index ORDER BY report_id')).toEqual(
      [a.id, b.id].sort().map(id => ({ report_id: id, source: 'catchup' })),
    );
    expect((await allRows('SELECT report_id FROM report_arrivals ORDER BY report_id')).map(r => r.report_id)).toEqual([seenLive.id, a.id, b.id].sort());
    expect(nip86.filter(c => c.method === 'banevent')).toEqual([]);
    expect(await allRows('SELECT pubkey FROM age_review_cases')).toEqual([]);
    // The marker is consumed with the window it described.
    expect(w.data.has('report-watcher-deliberate-stop')).toBe(false);
  });

  it('an outage before a deliberate stop keeps the live treatment for reports filed before the stop', async () => {
    // The relay dropped two minutes ago (last heartbeat), and someone stopped
    // the watcher 30 seconds ago, during the outage.
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const beforeStop = hex(0xaa);
    const duringStop = hex(0xab);
    const pubkeyBefore = getPublicKey(generateSecretKey());
    const pubkeyDuring = getPublicKey(generateSecretKey());
    relay.corpus = [
      minorsReport(beforeStop, now - 60), underageReport(pubkeyBefore, now - 60),
      minorsReport(duringStop, now - 10), underageReport(pubkeyDuring, now - 10),
    ];

    const w = await newWatcher();
    w.data.set('report-watcher-deliberate-stop', now - 30);
    await w.post('/start');
    await settle(w.pending);

    expect(bansFor(beforeStop)).toHaveLength(1);
    expect(await allRows(`SELECT pubkey FROM age_review_cases WHERE pubkey = '${pubkeyBefore}'`)).toHaveLength(1);
    expect(bansFor(duringStop)).toHaveLength(0);
    expect(await allRows(`SELECT pubkey FROM age_review_cases WHERE pubkey = '${pubkeyDuring}'`)).toEqual([]);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(4);
    expectOnlyUnseenTail(w.data.get('report-catchup-windows'), now);
    expect(w.data.has('report-watcher-deliberate-stop')).toBe(false);
  });

  it('a reconnect before the first heartbeat after a stop still runs no handler on the stopped period', async () => {
    const now = nowSec();
    // The relay dropped at the heartbeat; the watcher was stopped during the
    // outage and has just been started.
    const heartbeat = now - 120;
    const stopAt = now - 60;
    await seedHeartbeat(heartbeat);
    const outageTarget = hex(0xd1);
    const stoppedTarget = hex(0xd2);
    const stoppedPubkey = getPublicKey(generateSecretKey());
    relay.corpus = [
      minorsReport(outageTarget, now - 90),
      minorsReport(stoppedTarget, now - 30), underageReport(stoppedPubkey, now - 30),
    ];

    const w = await newWatcher();
    w.data.set('report-watcher-deliberate-stop', stopAt);
    // Hold the first pass so the reconnect's window is planned before any walk.
    w.data.set('report-catchup-last-attempt', Date.now());
    await w.post('/start');
    await settle(w.pending);
    expect(relay.queries).toEqual([]);
    // The stopped period up to the start, joined with the margin after the
    // connect (two periods if the clock ticked between them).
    const periods = w.data.get('report-catchup-stopped-periods') as Array<{ after: number; until: number }>;
    expect(periods[0].after).toBe(stopAt - 1);
    expect(periods.at(-1)!.until).toBeGreaterThanOrEqual(now + 120);

    // The socket drops before any heartbeat stamp; the alarm reconnects and
    // the new connection plans [heartbeat - 600, now + 120], which folds into
    // the first connect's window: one handler-on window over the stopped period.
    relay.sockets[0].close();
    await w.watcher.alarm();
    await settle(w.pending);
    const pending = w.data.get('report-catchup-windows') as CatchUpWindow[];
    expect(pending[0]).toMatchObject({ since: heartbeat - 600 });
    expect(pending[0].until).toBeGreaterThan(stopAt);

    w.data.delete('report-catchup-last-attempt');
    await w.post('/internal/report-catchup');
    await settle(w.pending);

    expect(bansFor(outageTarget)).toHaveLength(1);
    expect(bansFor(stoppedTarget)).toHaveLength(0);
    expect(await allRows(`SELECT pubkey FROM age_review_cases WHERE pubkey = '${stoppedPubkey}'`)).toEqual([]);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(3);
    expectOnlyUnseenTail(w.data.get('report-catchup-windows'), now);
  });

  it('prunes a stopped period once every pending window starts after it', async () => {
    const now = nowSec();
    const old = { after: now - 5000, until: now - 4000 };
    const live = { after: now - 200, until: now - 100 };
    const s = makeState();
    await s.storage.put('report-catchup-windows', [{ since: now - 1000, until: now - 900 }, { since: now - 300, until: now }]);
    await s.storage.put('report-catchup-stopped-periods', [old, live]);
    // Query 0 walks the first window (empty, so complete); query 1, the
    // second window's first page, fails.
    relay.closeQueries = new Set([1]);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true, handle: async () => {},
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => Date.now(),
    });

    // The first window finished; the second failed and is kept. Only the
    // period that window can still reach survives.
    expect(await s.storage.get('report-catchup-windows')).toEqual([{ since: now - 300, until: now }]);
    expect(await s.storage.get('report-catchup-stopped-periods')).toEqual([live]);
  });

  it('does nothing on the first connect when no heartbeat was ever recorded', async () => {
    const now = nowSec();
    relay.corpus = [minorsReport(hex(0xa4), now - 60)];

    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);

    expect(relay.live).not.toBeNull();
    expect(relay.queries).toEqual([]);
    expect(await allRows('SELECT report_id FROM report_index')).toEqual([]);
    expect(nip86).toEqual([]);
    // The connection still counts as planned, so the heartbeat starts and the
    // next restart has a window to catch up from.
    await w.watcher.alarm();
    expect(await DB.prepare("SELECT value FROM report_index_meta WHERE key = 'watcher_last_alive_at'").first()).not.toBeNull();
  });

  it('a report delivered live during catch-up is handled once', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const liveFirstTarget = hex(0xb1);
    const catchUpFirstTarget = hex(0xb2);
    const liveFirst = minorsReport(liveFirstTarget, now - 60);
    const catchUpFirst = minorsReport(catchUpFirstTarget, now - 50);
    relay.corpus = [liveFirst, catchUpFirst];

    const w = await newWatcher();
    // Before the first catch-up page returns, the live subscription delivers one
    // of the reports and the live handler finishes with it.
    relay.beforeAnswer = async (n) => {
      if (n !== 0) return;
      relay.pushLive(liveFirst);
      // Not settle(): the catch-up task itself is pending on this answer.
      await waitFor(() => bansFor(liveFirstTarget).length === 1);
      await new Promise(resolve => setTimeout(resolve, 50));
    };
    // While catch-up is hiding the other report, the live subscription delivers
    // that one too.
    let pushed = false;
    onBan = async (params) => {
      if (params[0] !== catchUpFirstTarget || pushed) return;
      pushed = true;
      relay.pushLive(catchUpFirst);
      await new Promise(resolve => setTimeout(resolve, 100));
    };

    await w.post('/start');
    await settle(w.pending);

    expect(pushed).toBe(true);
    expect(bansFor(liveFirstTarget)).toHaveLength(1);
    expect(bansFor(catchUpFirstTarget)).toHaveLength(1);
    const status = await w.watcher.fetch(new Request('https://do/status'));
    expect(await status.json()).toMatchObject({ status: { eventsProcessed: 2 } });
  });

  it('does not hand catch-up a report the live path handled but failed to record', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const target = hex(0xb3);
    const a = minorsReport(target, now - 60);
    relay.corpus = [a];
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // The watcher's D1, with one batch failure on demand.
    let failNextBatch = false;
    const flakyDb = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'batch' && failNextBatch) {
          failNextBatch = false;
          return async () => { throw new Error('synthetic D1 failure'); };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const w = await newWatcher({ DB: flakyDb });
    relay.beforeAnswer = async (n) => {
      if (n !== 0) return;
      // The live arrival write fails, so D1 cannot tell catch-up the report
      // was seen; only the in-memory claim can.
      failNextBatch = true;
      relay.pushLive(a);
      await waitFor(() => bansFor(target).length === 1);
      expect(failNextBatch).toBe(false);
    };

    await w.post('/start');
    await settle(w.pending);

    expect(await allRows(`SELECT report_id FROM report_arrivals WHERE report_id = '${a.id}'`)).toEqual([]);
    expect(bansFor(target)).toHaveLength(1);
    // A live write failure must survive even a healthy connection. The
    // inventory may trust this socket again only after reconciliation.
    const coverage = async () => (await w.watcher.fetch(new Request('https://do/internal/report-coverage'))).json();
    expect(await coverage()).toMatchObject({ generation: null });
    const marker = w.data.get('today-index-gap:' + a.id) as { firstSeenAt: number; processedAt: number };
    expect(marker.firstSeenAt).toBeGreaterThanOrEqual(now);
    expect(marker.processedAt).toBeGreaterThanOrEqual(marker.firstSeenAt);
    // An unavailable original cannot retire the marker. Retry the scheduled
    // pass with the verified original, never replaying the handler.
    relay.corpus = [];
    await w.post('/internal/report-catchup');
    expect(await coverage()).toMatchObject({ generation: null });
    relay.corpus = [a];
    await DB.prepare(`CREATE TRIGGER fail_refs BEFORE INSERT ON report_index_refs
      BEGIN SELECT RAISE(ABORT, 'interrupted refs'); END`).run();
    try {
      await w.post('/internal/report-catchup');
      expect(await coverage()).toMatchObject({ generation: null });
    } finally {
      await DB.prepare('DROP TRIGGER fail_refs').run();
    }
    await w.post('/internal/report-catchup');
    expect(await DB.prepare('SELECT count(*) AS n FROM report_index_refs WHERE report_id=?')
      .bind(a.id).first()).toEqual({ n: 1 });
    expect(await DB.prepare('SELECT first_seen_at, processed_at FROM report_arrivals WHERE report_id=?')
      .bind(a.id).first()).toEqual({ first_seen_at: marker.firstSeenAt, processed_at: marker.processedAt });
    expect(await coverage()).toMatchObject({ generation: expect.any(String) });
    const later = marker.processedAt + REPORT_PROCESSING_GRACE_SECONDS + 1;
    expect(await findUnprocessedReportIds(DB, later, later, 10)).toEqual([]);
    const restarted = new ReportWatcher(w.state, watcherEnv());
    await w.state.blockConcurrencyWhile(async () => {});
    await settle(w.pending);
    await restarted.fetch(new Request('https://do/internal/report-catchup', { method: 'POST' }));
    await settle(w.pending);
    expect(bansFor(target)).toHaveLength(1);
  });

  it('honors incomplete and completed markers in individual, batch and retry paths', async () => {
    const now = nowSec();
    const firstSeenAt = now - REPORT_PROCESSING_GRACE_SECONDS - 20;
    const uncertain = minorsReport(hex(0xbf1), now - 70);
    const plain = signed([['e', hex(0xbf2)], ['report', 'spam']], now - 60);
    const lostResponse = minorsReport(hex(0xbf3), now - 50);
    const w = await newWatcher();
    const pending = { firstSeenAt, processedAt: null };
    const done = { firstSeenAt, processedAt: firstSeenAt + 1 };
    w.data.set('today-index-gap:' + uncertain.id, pending);
    w.data.set('today-index-gap:' + plain.id, done);
    w.data.set('today-index-gap:' + lostResponse.id, done);
    await DB.batch([
      DB.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind(lostResponse.id, firstSeenAt),
      ...reportIndexRowStatements(DB, [lostResponse as SignedReport], 'live', firstSeenAt),
    ]);
    relay.corpus = [uncertain, plain, lostResponse];
    w.data.set('report-catchup-windows', [{ since: now - 120, until: now - 30 }]);
    const realQuery = relayProfile.queryRelay;
    vi.spyOn(relayProfile, 'queryRelay').mockImplementation(async (filter, ...args) =>
      'ids' in filter ? { success: false, byteBudgetReached: true, events: [lostResponse] }
      : realQuery(filter, ...args));
    await w.post('/start');
    await settle(w.pending);
    await w.post('/internal/report-catchup');
    expect(bansFor(hex(0xbf1))).toHaveLength(0);
    expect(bansFor(hex(0xbf3))).toHaveLength(0);
    for (const report of [plain, lostResponse]) {
      expect(await DB.prepare('SELECT first_seen_at, processed_at FROM report_arrivals WHERE report_id=?')
        .bind(report.id).first()).toEqual({ first_seen_at: firstSeenAt, processed_at: firstSeenAt + 1 });
      expect(w.data.has('today-index-gap:' + report.id)).toBe(false);
    }
    expect(w.data.has('today-index-gap:' + uncertain.id)).toBe(true);
    await DB.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind(uncertain.id, firstSeenAt).run();
    await w.post('/internal/report-catchup');
    expect(await DB.prepare('SELECT retry_last_at, retry_attempts FROM report_arrivals WHERE report_id=?')
      .bind(uncertain.id).first()).toMatchObject({ retry_last_at: expect.any(Number), retry_attempts: 0 });
    expect(bansFor(hex(0xbf1))).toHaveLength(0);
  });

  it('uses a matching signed local copy after a lost response and alerts on unresolved intake', async () => {
    const now = nowSec();
    const report = minorsReport(hex(0xbc3), now - 1200);
    const w = await newWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL });
    await w.post('/start');
    await settle(w.pending);
    const firstSeenAt = now - 1000;
    w.data.set('today-index-gap:' + report.id, { firstSeenAt, processedAt: now - 999 });
    w.data.set('today-index-gap:' + hex(0xbc4), { firstSeenAt, processedAt: null });
    await DB.batch([
      DB.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind(report.id, firstSeenAt),
      ...reportIndexRowStatements(DB, [report as SignedReport], 'live', firstSeenAt),
    ]);
    await w.post('/internal/report-catchup');
    await w.post('/internal/report-catchup');
    expect(w.data.has('today-index-gap:' + report.id)).toBe(false);
    expect(w.data.has('today-index-gap:' + hex(0xbc4))).toBe(true);
    expect(webhookPosts).toHaveLength(1);
    expect(bansFor(hex(0xbc3))).toHaveLength(0);
    expect(await DB.prepare('SELECT processed_at FROM report_arrivals WHERE report_id=?')
      .bind(report.id).first()).toEqual({ processed_at: now - 999 });
  });

  it('rechecks a transient receipt lookup failure before processing a live report', async () => {
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    const report = minorsReport(hex(0xdf1), nowSec() - 10);
    let reads = 0;
    w.setOnGet(async key => {
      if (key === 'today-index-gap:' + report.id && ++reads === 1) throw new Error('receipt read failed');
    });
    relay.pushLive(report);
    await settle(w.pending);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(bansFor(hex(0xdf1))).toHaveLength(1);
  });

  it('defers live effects until an arrival or marker is durable', async () => {
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    const report = minorsReport(hex(0xdf2), nowSec() - 10);
    relay.corpus = [report];
    const original = w.storage.put.bind(w.storage);
    const spy = vi.spyOn(w.storage, 'put').mockImplementation(((key: string, value: unknown) => {
      if (key === 'today-index-gap:' + report.id) throw new Error('gap write failed');
      return original(key, value);
    }) as typeof w.storage.put);
    await DB.prepare(`CREATE TRIGGER fail_arrival BEFORE INSERT ON report_arrivals
      BEGIN SELECT RAISE(ABORT, 'storage failed'); END`).run();
    try {
      relay.pushLive(report);
      await settle(w.pending);
      expect(bansFor(hex(0xdf2))).toHaveLength(0);
      expect(await (await w.post('/internal/report-catchup')).json()).toMatchObject({ intakeReady: false });
    } finally {
      spy.mockRestore();
      await DB.prepare('DROP TRIGGER fail_arrival').run();
    }
    await w.watcher.alarm();
    await w.post('/internal/report-catchup');
    const clock = shiftClock((REPORT_PROCESSING_GRACE_SECONDS + 60) * 1000);
    try { await w.post('/internal/report-catchup'); } finally { clock.mockRestore(); }
    expect(bansFor(hex(0xdf2))).toHaveLength(1);
  });

  it('consults receipts on live redelivery after losing in-memory claims', async () => {
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    const firstSeenAt = nowSec() - 120;
    const done = minorsReport(hex(0xbcc), nowSec() - 40);
    const parked = minorsReport(hex(0xbcd), nowSec() - 35);
    w.data.set('today-index-gap:' + done.id, { firstSeenAt, processedAt: firstSeenAt + 1 });
    w.data.set('today-index-gap:' + parked.id, { firstSeenAt, processedAt: null });
    relay.pushLive(done);
    relay.pushLive(parked);
    await settle(w.pending);
    expect(bansFor(hex(0xbcc))).toHaveLength(0);
    expect(bansFor(hex(0xbcd))).toHaveLength(0);
    expect(await DB.prepare('SELECT first_seen_at, processed_at FROM report_arrivals WHERE report_id=?')
      .bind(done.id).first()).toEqual({ first_seen_at: firstSeenAt, processed_at: firstSeenAt + 1 });
    expect(w.data.has('today-index-gap:' + parked.id)).toBe(true);
  });

  it('gives an untouched retry priority over eligible backed-off gaps', async () => {
    const now = nowSec();
    const backedOff = now - REPORT_RETRY_BACKOFF_SECONDS - 1;
    const insert = (id: string, arrived: number, last: number | null) => DB.prepare(
      'INSERT INTO report_arrivals (report_id, first_seen_at, retry_last_at) VALUES (?,?,?)'
    ).bind(id, arrived, last);
    await DB.batch([insert(hex(1), now - 5000, backedOff), insert(hex(2), now - 4000, null)]);
    expect(await findUnprocessedReportIds(DB, now, now - REPORT_RETRY_BACKOFF_SECONDS, 1)).toEqual([hex(2)]);
  });

  it('continues repairing other receipts after one reference write fails', async () => {
    const now = nowSec();
    const first = minorsReport(hex(0xbfa), now - 20);
    const second = minorsReport(hex(0xbfb), now - 30);
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    relay.corpus = [first, second];
    for (const r of relay.corpus) w.data.set('today-index-gap:' + r.id, { firstSeenAt: now, processedAt: now });
    await DB.prepare(`CREATE TRIGGER fail_first BEFORE INSERT ON report_index_refs
      WHEN NEW.report_id = '${first.id}' BEGIN SELECT RAISE(ABORT, 'failed refs'); END`).run();
    try {
      await w.post('/internal/report-catchup');
      expect(w.data.has('today-index-gap:' + first.id)).toBe(true);
      expect(w.data.has('today-index-gap:' + second.id)).toBe(false);
    } finally {
      await DB.prepare('DROP TRIGGER fail_first').run();
    }
  });

  it('alerts once when one pass auto-hides more than ten reports', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alerts = () => errors.mock.calls.filter(call => String(call[0]).startsWith('[ALERT] [report-index]'));

    const runPass = async (count: number, base: number) => {
      const now = nowSec();
      await seedHeartbeat(now - 120);
      relay.reset();
      relay.corpus = Array.from({ length: count }, (_, i) => minorsReport(hex(base + i), now - 60 + (i % 30)));
      const w = await newWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL });
      await w.post('/start');
      await settle(w.pending);
      return count;
    };

    await runPass(10, 0xc00);
    expect(nip86.filter(c => c.method === 'banevent')).toHaveLength(10);
    expect(alerts()).toHaveLength(0);
    expect(webhookPosts).toHaveLength(0);

    nip86 = [];
    await runPass(11, 0xd00);
    expect(nip86.filter(c => c.method === 'banevent')).toHaveLength(11);
    expect(alerts()).toHaveLength(1);
    expect(webhookPosts).toHaveLength(1);
    expect(webhookPosts[0].text).toContain('11');
  });

  it('keeps a failed window and resumes it from its saved cursor no sooner than the attempt interval', async () => {
    const base = nowSec() - 1000;
    const window: CatchUpWindow = { since: base - 600, until: base };
    const reports = [minorsReport(hex(0xe1), base - 10), minorsReport(hex(0xe2), base - 20), minorsReport(hex(0xe3), base - 30)];
    relay.corpus = reports;
    // Page 1 answers; page 2 (the walk's confirming page) fails.
    relay.closeQueries = new Set([1]);

    const s = makeState();
    await s.storage.put('report-catchup-windows', [window]);
    const claimed = new Set<string>();
    const handled: Array<{ id: string; handlerEnabled: boolean }> = [];
    let clock = Date.now();
    const deps = {
      db: DB,
      relayUrl: RELAY_URL,
      storage: s.storage, ...periodDeps(s.storage),
      claim: (id: string) => (claimed.has(id) ? false : (claimed.add(id), true)),
      handle: async (report: SignedReport, handlerEnabled: boolean) => { handled.push({ id: report.id, handlerEnabled }); },
      isRunning: () => true,
      alert: vi.fn(async () => {}),
      nowMs: () => clock,
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const first = await runPendingCatchUp(deps);
    expect(first).toMatchObject({ ran: true, complete: false, found: 3, handled: 3 });
    expect(handled.map(h => h.id).sort()).toEqual(reports.map(r => r.id).sort());
    expect(handled.every(h => h.handlerEnabled)).toBe(true);
    expect(relay.queries).toHaveLength(2);
    // Saved at page 1's cursor: its oldest second, inclusive.
    expect(await s.storage.get('report-catchup-windows')).toEqual([{ ...window, until: base - 30 }]);

    relay.closeQueries = new Set();
    clock += CATCHUP_MIN_ATTEMPT_INTERVAL_MS - 1;
    expect(await runPendingCatchUp(deps)).toMatchObject({ ran: false });
    expect(relay.queries).toHaveLength(2);

    clock += 1;
    const resumed = await runPendingCatchUp(deps);
    expect(resumed).toMatchObject({ ran: true, complete: true });
    expect(relay.queries[2]).toMatchObject({ kinds: [1984], since: base - 600, until: base - 30 });
    expect(await s.storage.get('report-catchup-windows')).toEqual([]);
    // Nothing handled twice across the resume.
    expect(handled).toHaveLength(3);
    expect(deps.alert).not.toHaveBeenCalled();
  });
  it('a pass runs no handler on a stopped-period report found by a folded handler-on window', async () => {
    // The reviewer's sequence against the real planning functions, then a real
    // pass: the handler-on window spans the stopped period.
    const now = nowSec();
    const heartbeat = now - 300;
    const stopAt = now - 200;
    const startAt = now - 150;
    let windows = planCatchUpWindow(heartbeat, startAt);
    const periods = addStoppedPeriod([], stopPeriodFor(stopAt, startAt, startAt), windows, heartbeat - 600);
    const reconnectAt = startAt + 60;
    for (const w of planCatchUpWindow(heartbeat, reconnectAt)) windows = addPendingWindow(windows, w).windows;
    expect(windows).toEqual([{ since: heartbeat - 600, until: reconnectAt + CATCHUP_CLOCK_MARGIN_SECONDS }]);

    const outage = minorsReport(hex(0xc1), heartbeat + 50);
    const stopped = minorsReport(hex(0xc2), stopAt);
    const withinMargin = minorsReport(hex(0xc3), startAt + CATCHUP_CLOCK_MARGIN_SECONDS);
    const afterMargin = minorsReport(hex(0xc4), startAt + CATCHUP_CLOCK_MARGIN_SECONDS + 1);
    relay.corpus = [outage, stopped, withinMargin, afterMargin];
    const s = makeState();
    await s.storage.put('report-catchup-windows', windows);
    await s.storage.put('report-catchup-stopped-periods', periods);
    const claimed = new Set<string>();
    const handled = new Map<string, boolean>();

    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage),
      claim: (id: string) => (claimed.has(id) ? false : (claimed.add(id), true)),
      handle: async (report: SignedReport, handlerEnabled: boolean) => { handled.set(report.id, handlerEnabled); },
      isRunning: () => true,
      alert: vi.fn(async () => {}),
      nowMs: () => Date.now(),
    });

    expect(handled.get(stopped.id)).toBe(false);
    expect(handled.get(outage.id)).toBe(true);
    expect(handled.get(withinMargin.id)).toBe(false);
    expect(handled.get(afterMargin.id)).toBe(true);
    expect(await s.storage.get('report-catchup-windows')).toEqual([
      { since: expect.any(Number), until: reconnectAt + CATCHUP_CLOCK_MARGIN_SECONDS },
    ]);
  });

  it('a failed page stops the pass: no later window is walked', async () => {
    const base = nowSec() - 1000;
    const first: CatchUpWindow = { since: base - 100, until: base };
    const second: CatchUpWindow = { since: base + 100, until: base + 200 };
    relay.corpus = [minorsReport(hex(0xe4), base - 50), minorsReport(hex(0xe5), base + 150)];
    relay.closeQueries = new Set([0]);
    const s = makeState();
    await s.storage.put('report-catchup-windows', [first, second]);
    const handled: string[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage),
      claim: () => true,
      handle: async (report: SignedReport) => { handled.push(report.id); },
      isRunning: () => true,
      alert: vi.fn(async () => {}),
      nowMs: () => Date.now(),
    });

    expect(result).toMatchObject({ ran: true, complete: false, handled: 0 });
    expect(relay.queries).toHaveLength(1);
    expect(handled).toEqual([]);
    expect(await s.storage.get('report-catchup-windows')).toEqual([first, second]);
  });

  it('steps past a same-second flood with one alert, and a later window still gets auto-hide', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alerts = () => errors.mock.calls.filter(call => String(call[0]).startsWith('[ALERT] [report-index]'));
    const base = nowSec() - 2000;
    const flooded: CatchUpWindow = { since: base - 1000, until: base };
    const later: CatchUpWindow = { since: base + 100, until: base + 200 };
    const second = base - 500;
    // 501 reports in one second: a full page of 500 cannot move the cursor
    // below that second. A category no tier acts on keeps 500 handlings cheap.
    const flood = Array.from({ length: 501 }, (_, i) => signed([['e', hex(0x10000 + i)], ['report', 'spam']], second));
    const laterTarget = hex(0xf1);
    relay.corpus = [...flood, minorsReport(laterTarget, base + 150)];

    const w = await newWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL });
    w.data.set('report-catchup-windows', [flooded, later]);
    await w.post('/start');
    await settle(w.pending);

    expect(bansFor(laterTarget)).toHaveLength(1);
    // The flooded window stepped past the flood and finished in the same pass.
    expect(w.data.get('report-catchup-windows')).toEqual([]);
    expect(alerts()).toHaveLength(1);
    expect(String(alerts()[0][0])).toContain(String(second));
    expect(String(alerts()[0][0])).toContain(`${flooded.since}..${flooded.until}`);
    expect(String(alerts()[0][0])).toContain('a full page of 500 reports');
    expect(webhookPosts).toHaveLength(1);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(501);
    const now = Date.now();
    await tickTodayAlerts({ DB }, { urgent: 1 }, now - 1);
    const check = await (await w.post('/internal/report-catchup')).json() as { intakeReady: boolean };
    expect(check.intakeReady).toBe(false);
    await collectToday({ DB }, { status: { running: true, connected: true }, caughtUp: check.intakeReady,
      confirm: async () => ({ status: { running: true, connected: true }, same: true }) }, now);
    const today = await readToday({ DB }, Date.now());
    expect(today.metrics.urgent).toBeNull();
    expect(today.alerts).toContainEqual(expect.objectContaining({ signal: 'urgent', count: 1 }));
    expect(w.data.has('today-incomplete-second:' + second)).toBe(true);
    // Simulate a separately reviewed DO migration after independent
    // reconciliation. Neither a tick nor an acknowledgment clears this.
    expect(await (await w.post('/internal/report-catchup')).json()).toMatchObject({ intakeReady: false });
    await w.storage.delete('today-incomplete-second:' + second);
    expect(await (await w.post('/internal/report-catchup')).json()).toMatchObject({ intakeReady: true });
  }, 60_000);

  it('two flooded seconds in one window cost one pass and one alert', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alerts = () => errors.mock.calls.filter(call => String(call[0]).startsWith('[ALERT] [report-index]'));
    const base = nowSec() - 3000;
    const window: CatchUpWindow = { since: base - 1000, until: base };
    const first = base - 200;
    const second = base - 400;
    const flood = (at: number, offset: number) =>
      Array.from({ length: 501 }, (_, i) => signed([['e', hex(offset + i)], ['report', 'spam']], at));
    // Below both floods: reached in the same pass only if the walk keeps going.
    const olderTarget = hex(0xf6);
    relay.corpus = [...flood(first, 0x20000), ...flood(second, 0x30000), minorsReport(olderTarget, base - 600)];

    const w = await newWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL });
    w.data.set('report-catchup-windows', [window]);
    await w.post('/start');
    await settle(w.pending);

    expect(bansFor(olderTarget)).toHaveLength(1);
    expect(w.data.get('report-catchup-windows')).toEqual([]);
    expect(alerts()).toHaveLength(1);
    expect(String(alerts()[0][0])).toContain(String(first));
    expect(String(alerts()[0][0])).toContain(String(second));
    expect(webhookPosts).toHaveLength(1);
  }, 90_000);

  // funnelcake's default content limit is 100 KB, so a report close to it
  // stands in for a maximum-size one. A page of 500 such reports would hold
  // about 50 MB of text before parsing; the byte budget cuts it far sooner.
  const bulky = (target: string, createdAt: number) =>
    finalizeEvent({ kind: 1984, created_at: createdAt, content: 'x'.repeat(100_000), tags: [['e', target], ['report', 'spam']] }, reporterKey);

  it('reads a window of maximum-size reports in pages held under the byte budget, and handles every one', async () => {
    const base = nowSec() - 2000;
    const window: CatchUpWindow = { since: base - 1000, until: base };
    // One report a second: no second holds more than the budget.
    const reports = Array.from({ length: 100 }, (_, i) => bulky(hex(0x40000 + i), base - 900 + i));
    const olderTarget = hex(0xf7);
    relay.corpus = [...reports, minorsReport(olderTarget, base - 950)];
    const kept: number[] = [];
    const realQuery = relayProfile.queryRelay;
    vi.spyOn(relayProfile, 'queryRelay').mockImplementation(async (...args) => {
      const result = await realQuery(...args);
      kept.push(JSON.stringify(result.events ?? []).length);
      return result;
    });

    const w = await newWatcher();
    w.data.set('report-catchup-windows', [window]);
    await w.post('/start');
    await settle(w.pending);

    expect(Math.max(...kept)).toBeLessThanOrEqual(CATCHUP_PAGE_BYTE_BUDGET);
    // The first page was cut short; the walk read on from it.
    expect(relay.queries.length).toBeGreaterThanOrEqual(3);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(101);
    expect(bansFor(olderTarget)).toHaveLength(1);
    expect(w.data.get('report-catchup-windows')).toEqual([]);
  }, 90_000);

  it('steps past a second whose reports are more than one page budget holds, with an alert that says so', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alerts = () => errors.mock.calls.filter(call => String(call[0]).startsWith('[ALERT] [report-index]'));
    const base = nowSec() - 2000;
    const window: CatchUpWindow = { since: base - 1000, until: base };
    const second = base - 500;
    const flood = Array.from({ length: 100 }, (_, i) => bulky(hex(0x50000 + i), second));
    const olderTarget = hex(0xf8);
    relay.corpus = [...flood, minorsReport(olderTarget, base - 600)];

    const w = await newWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL });
    w.data.set('report-catchup-windows', [window]);
    await w.post('/start');
    await settle(w.pending);

    // Most of the crowded second fits and is recorded; the rest is skipped.
    const recorded = (await DB.prepare('SELECT COUNT(*) AS n FROM report_index WHERE created_at = ?').bind(second).first<{ n: number }>())?.n;
    expect(recorded).toBeGreaterThan(50);
    expect(recorded).toBeLessThan(flood.length);
    expect(bansFor(olderTarget)).toHaveLength(1);
    expect(w.data.get('report-catchup-windows')).toEqual([]);
    expect(alerts()).toHaveLength(1);
    expect(String(alerts()[0][0])).toContain(String(second));
    expect(String(alerts()[0][0])).toContain('more than one page');
    // Nothing retries what was skipped, so the alert sends a person to the queue.
    expect(String(alerts()[0][0])).toContain('nothing will retry them');
    expect(String(alerts()[0][0])).toContain('check the queue');
  }, 90_000);

  it('a stop halts a running pass at the next page boundary without stranding claimed ids', async () => {
    const base = nowSec() - 2000;
    const first: CatchUpWindow = { since: base - 100, until: base };
    const second: CatchUpWindow = { since: base + 100, until: base + 200 };
    const targetA = hex(0xf2);
    const targetB = hex(0xf3);
    const b = minorsReport(targetB, base + 150);
    relay.corpus = [minorsReport(targetA, base - 50), b];

    const w = await newWatcher();
    w.data.set('report-catchup-windows', [first, second]);
    // Queries 0 and 1 walk the first window (its page, then the confirming
    // page); query 2 is the second window's page. The stop lands while that
    // page is in flight.
    relay.beforeAnswer = async (n) => { if (n === 2) await w.post('/stop'); };
    await w.post('/start');
    await settle(w.pending);

    expect(relay.queries).toHaveLength(3);
    expect(bansFor(targetA)).toHaveLength(1);
    expect(bansFor(targetB)).toHaveLength(0);
    expect(await allRows(`SELECT report_id FROM report_index WHERE report_id = '${b.id}'`)).toEqual([]);
    expect(w.data.get('report-catchup-windows')).toEqual([second]);

    // The next start resumes the kept window and B is handled: its id was not
    // claimed by the halted pass.
    relay.beforeAnswer = undefined;
    w.data.delete('report-catchup-last-attempt');
    await w.post('/start');
    await settle(w.pending);
    expect(bansFor(targetB)).toHaveLength(1);
    expect(w.data.get('report-catchup-windows')).toEqual([]);
  });

  it('a stop between windows starts no walk of the next window', async () => {
    const base = nowSec() - 2000;
    const first: CatchUpWindow = { since: base - 100, until: base };
    const second: CatchUpWindow = { since: base + 100, until: base + 200 };
    relay.corpus = [minorsReport(hex(0xf4), base - 50), minorsReport(hex(0xf5), base + 150)];

    const w = await newWatcher();
    w.data.set('report-catchup-windows', [first, second]);
    // Query 1 is the first window's confirming page; the stop lands during it.
    relay.beforeAnswer = async (n) => { if (n === 1) await w.post('/stop'); };
    await w.post('/start');
    await settle(w.pending);

    expect(relay.queries).toHaveLength(2);
    expect(w.data.get('report-catchup-windows')).toEqual([second]);
  });

  it('a superseded connection\'s late plan does not start the heartbeat for the newer connection', async () => {
    const w = await newWatcher();
    // Hold the concurrency gate so the first connection's plan queues behind it.
    let release!: () => void;
    const held = w.state.blockConcurrencyWhile(() => new Promise<void>(resolve => { release = resolve; }));
    relay.autoOpen = false;
    await w.post('/start');
    relay.sockets[0].open();
    // A reconnect replaces the socket before the first plan runs. The new
    // socket is live but has not opened through the watcher, so it has no plan.
    (w.watcher as unknown as { connectToRelay(): void }).connectToRelay();
    const replacement = relay.sockets[1];
    replacement.readyState = FakeSocket.OPEN;
    release();
    await held;
    await settle(w.pending);

    await w.watcher.alarm();
    expect(await DB.prepare("SELECT value FROM report_index_meta WHERE key = 'watcher_last_alive_at'").first()).toBeNull();
  });

  it('retries a failed plan from the health alarm while the socket is open', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const target = hex(0xf7);
    relay.corpus = [minorsReport(target, now - 60)];
    // The watcher's D1, with the heartbeat read failing on demand.
    let failMetaRead = true;
    const flakyDb = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (failMetaRead && sql.includes('FROM report_index_meta')) {
              failMetaRead = false;
              return { all: async () => { throw new Error('synthetic D1 failure'); } };
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const w = await newWatcher({ DB: flakyDb });
    await w.post('/start');
    await settle(w.pending);
    expect(failMetaRead).toBe(false);
    expect(relay.queries).toEqual([]);

    // A previous socket's heartbeat is still fresh. No saved window does
    // not mean we have established the current connection's coverage.
    expect(await (await w.post('/internal/report-catchup')).json()).toMatchObject({
      complete: true, intakeReady: false,
    });

    await w.watcher.alarm();
    await settle(w.pending);
    expect(bansFor(target)).toHaveLength(1);
    // Planned now, so the next alarm advances the heartbeat.
    await w.watcher.alarm();
    const stamped = await DB.prepare("SELECT value FROM report_index_meta WHERE key = 'watcher_last_alive_at'").first<{ value: number }>();
    expect(stamped?.value).toBeGreaterThanOrEqual(now);
  });

  it('reads D1 for the plan outside the concurrency gate', async () => {
    await seedHeartbeat(nowSec() - 120);
    let releaseMeta!: () => void;
    const metaGate = new Promise<void>(resolve => { releaseMeta = resolve; });
    let metaStarted = false;
    const slowDb = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.includes('FROM report_index_meta')) return statement;
            return { all: async () => { metaStarted = true; await metaGate; return statement.all(); } };
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const w = await newWatcher({ DB: slowDb });
    await w.post('/start');
    await waitFor(() => metaStarted);
    // A slow heartbeat read must not hold the gate (30 s there resets the object).
    const gate = await Promise.race([
      w.state.blockConcurrencyWhile(async () => 'free'),
      new Promise(resolve => setTimeout(() => resolve('held'), 200)),
    ]);
    releaseMeta();
    await settle(w.pending);
    expect(gate).toBe('free');
  });

  it('an alarm during a slow plan does not start a second plan', async () => {
    await seedHeartbeat(nowSec() - 120);
    let releaseMeta!: () => void;
    const metaGate = new Promise<void>(resolve => { releaseMeta = resolve; });
    let metaReads = 0;
    const slowDb = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.includes('FROM report_index_meta')) return statement;
            return { all: async () => { metaReads += 1; await metaGate; return statement.all(); } };
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const w = await newWatcher({ DB: slowDb });
    await w.post('/start');
    await waitFor(() => metaReads === 1);
    // The plan is still reading; the socket is open and not yet planned.
    await w.watcher.alarm();
    await new Promise(resolve => setTimeout(resolve, 50));
    releaseMeta();
    await settle(w.pending);
    expect(metaReads).toBe(1);
    expectOnlyUnseenTail(w.data.get('report-catchup-windows'), nowSec() - 1);
  });

  it('counts sexual-quarantine hide triggers toward the burst alert', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alerts = () => errors.mock.calls.filter(call => String(call[0]).startsWith('[ALERT] [report-index]'));
    vi.mocked(createQuarantineIO).mockImplementation(() => ({
      snapshot: vi.fn(async (id: string) => ({ event: { id }, assets: [] })),
      eventHold: vi.fn(async () => {}),
      mediaHold: vi.fn(async () => {}),
      verify: vi.fn(async () => true),
      restorationStatus: vi.fn(async () => 'visible' as const),
      review: vi.fn(async () => {}),
      recordDecision: vi.fn(async () => {}),
    }) as unknown as ReturnType<typeof createQuarantineIO>);
    const now = nowSec();
    await seedHeartbeat(now - 120);
    // Six videos each reach the adult threshold (two reporters) and five get an
    // immediate legacy hide: eleven automated hides, five of them legacy. A
    // third reporter on an already-triggered video adds no new hide.
    const reporterTwo = generateSecretKey();
    const reporterThree = generateSecretKey();
    const adult = (target: string, key: Uint8Array, at: number) =>
      finalizeEvent({ kind: 1984, created_at: at, content: '', tags: [['e', target], ['report', 'NS-sexualContent'], ['client', 'diVine']] }, key);
    const adultTargets = [1, 2, 3, 4, 5, 6].map(i => hex(0x5000 + i));
    relay.corpus = [
      ...adultTargets.flatMap((t, i) => [adult(t, reporterKey, now - 90 + i), adult(t, reporterTwo, now - 80 + i)]),
      adult(adultTargets[0], reporterThree, now - 70),
      ...[1, 2, 3, 4, 5].map(i => minorsReport(hex(0x6000 + i), now - 60 + i)),
    ];

    const w = await newWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL, SEXUAL_QUARANTINE_ENABLED: 'true' });
    await w.post('/start');
    await settle(w.pending);

    expect(nip86.filter(c => c.method === 'banevent')).toHaveLength(5);
    expect(alerts()).toHaveLength(1);
    expect(String(alerts()[0][0])).toContain('11');
  });
  it('a relay CLOSED on the live subscription drops the socket, so the heartbeat stops and a reconnect catches up', async () => {
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    await w.watcher.alarm();
    // Pretend the last stamp was long ago, to see whether the dead socket stamps.
    const stale = nowSec() - 500;
    await seedHeartbeat(stale);
    const live = relay.live!;
    live.socket.emit('message', { data: JSON.stringify(['CLOSED', live.subId, 'error: shutting down']) });
    await settle(w.pending);
    expect(relay.sockets[0].readyState).toBe(FakeSocket.CLOSED);

    // The alarm reconnects and does not stamp for the dead period.
    await w.watcher.alarm();
    const after = await DB.prepare("SELECT value FROM report_index_meta WHERE key = 'watcher_last_alive_at'").first<{ value: number }>();
    expect(after?.value).toBe(stale);
    await settle(w.pending);
    // A new live subscription, on a new socket.
    expect(relay.live?.socket).not.toBe(live.socket);
    expect(relay.live?.socket.readyState).toBe(FakeSocket.OPEN);
    // The new connection plans its gap from the unchanged heartbeat.
    expect(relay.queries.at(-1)).toMatchObject({ since: stale - 600 });
  });

  it('a CLOSED for another subscription id leaves the live socket open', async () => {
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    relay.live!.socket.emit('message', { data: JSON.stringify(['CLOSED', 'some-other-sub', 'error: unrelated']) });
    await settle(w.pending);
    expect(relay.live!.socket.readyState).toBe(FakeSocket.OPEN);
  });

  it('the heartbeat waits for the live subscription\'s EOSE, then stamps', async () => {
    const readHeartbeat = async () =>
      (await DB.prepare("SELECT value FROM report_index_meta WHERE key = 'watcher_last_alive_at'").first<{ value: number }>())?.value;
    relay.liveReply = 'none';
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    // Connected and planned, but the relay has not acknowledged the REQ.
    expect(await (await w.post('/internal/report-catchup')).json()).toMatchObject({ intakeReady: false });
    const stale = nowSec() - 500;
    await seedHeartbeat(stale);
    await w.watcher.alarm();
    expect(await readHeartbeat()).toBe(stale);

    const live = relay.live!;
    live.socket.emit('message', { data: JSON.stringify(['EOSE', live.subId]) });
    await settle(w.pending);
    await w.watcher.alarm();
    expect(await readHeartbeat()).toBeGreaterThan(stale);
    const pass = await (await w.post('/internal/report-catchup')).json() as { generation: string };
    expect(pass).toMatchObject({ complete: true, intakeReady: true, generation: expect.any(String) });
    const coverage = async () => (await w.watcher.fetch(new Request('https://do/internal/report-coverage'))).json();
    expect(await coverage()).toMatchObject({ generation: pass.generation });
    await w.post('/stop');
    expect(await coverage()).toMatchObject({ generation: null, status: { running: false } });
  });

  it('an EOSE on a replaced socket does not let the new socket stamp the heartbeat', async () => {
    const readHeartbeat = async () =>
      (await DB.prepare("SELECT value FROM report_index_meta WHERE key = 'watcher_last_alive_at'").first<{ value: number }>())?.value;
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    const old = relay.live!;
    // The new socket's REQ is never acknowledged.
    relay.liveReply = 'none';
    (w.watcher as unknown as { connectToRelay(): void }).connectToRelay();
    await settle(w.pending);
    expect(relay.live!.socket).not.toBe(old.socket);
    const stale = nowSec() - 500;
    await seedHeartbeat(stale);
    await w.watcher.alarm();
    expect(await readHeartbeat()).toBe(stale);

    // A late EOSE from the replaced socket counts for nothing either.
    old.socket.readyState = FakeSocket.OPEN;
    old.socket.emit('message', { data: JSON.stringify(['EOSE', old.subId]) });
    await settle(w.pending);
    await w.watcher.alarm();
    expect(await readHeartbeat()).toBe(stale);
    await w.post('/stop');
  });

  it('a report filed while the live subscription never acknowledged is caught up after the socket drops', async () => {
    const T0 = nowSec();
    await seedHeartbeat(T0 - 60);
    // The relay accepts the socket and the REQ but never answers the REQ.
    relay.liveReply = 'none';
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    // Filed during the stall: the dead live subscription never delivers it.
    const target = hex(0xe05e);
    relay.corpus = [minorsReport(target, T0 + 30)];
    // 25 minutes on, the socket is still open and the health alarm runs. It
    // must not move the heartbeat past the report.
    const real = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + 1_500_000);
    await w.watcher.alarm();
    // The socket finally drops; the reconnect's subscription is healthy.
    relay.liveReply = 'eose';
    relay.sockets[0].close();
    await w.watcher.alarm();
    await settle(w.pending);
    clock.mockRestore();
    expect(bansFor(target)).toHaveLength(1);
  });

  it('a window a connect adds while a pass saves its cursor is not lost', async () => {
    const base = nowSec() - 3000;
    const first: CatchUpWindow = { since: base - 100, until: base };
    const added: CatchUpWindow = { since: base + 500, until: base + 600 };
    const r1 = minorsReport(hex(0x7001), base - 50);
    const r2 = minorsReport(hex(0x7002), base + 550);
    relay.corpus = [r1, r2];
    const s = makeState();
    await s.storage.put('report-catchup-windows', [first]);
    let reads = 0;
    let connect: Promise<unknown> | undefined;
    s.setOnGet(async (key) => {
      if (key !== 'report-catchup-windows') return;
      reads += 1;
      // Read 1 is the pass's own; read 2 is its first cursor save. A connect
      // adds a window between that save's read and its write.
      if (reads !== 2) return;
      connect = s.storage.transaction(async (tx) => {
        const windows = (await tx.get<CatchUpWindow[]>('report-catchup-windows')) ?? [];
        await tx.put('report-catchup-windows', [...windows, added]);
      });
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    const handled: string[] = [];

    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true,
      handle: async (report: SignedReport) => { handled.push(report.id); },
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => Date.now(),
    });
    await connect;

    expect(handled.sort()).toEqual([r1.id, r2.id].sort());
    expect(await s.storage.get('report-catchup-windows')).toEqual([]);
  });

  it('a stopped period a connect adds while a pass prunes is not lost', async () => {
    const base = nowSec() - 3000;
    const done: CatchUpWindow = { since: base - 100, until: base };
    const kept: CatchUpWindow = { since: base + 500, until: base + 600 };
    // The empty first window completes on query 0; the second fails on query 1.
    relay.closeQueries = new Set([1]);
    const oldPeriod = { after: base - 2000, until: base - 1900 };
    const newPeriod = { after: base + 510, until: base + 520 };
    const s = makeState();
    await s.storage.put('report-catchup-windows', [done, kept]);
    await s.storage.put('report-catchup-stopped-periods', [oldPeriod]);
    let connect: Promise<unknown> | undefined;
    s.setOnGet(async (key) => {
      if (key !== 'report-catchup-stopped-periods' || connect) return;
      // The pass's end-of-pass prune is reading; a connect adds a period.
      connect = s.storage.transaction(async (tx) => {
        const periods = (await tx.get<unknown[]>('report-catchup-stopped-periods')) ?? [];
        await tx.put('report-catchup-stopped-periods', [...periods, newPeriod]);
      });
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true, handle: async () => {},
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => Date.now(),
    });
    await connect;

    // The old period is pruned; the new one survives.
    expect(await s.storage.get('report-catchup-stopped-periods')).toEqual([newPeriod]);
  });

  it('a pass dropping a window while a connect plans does not bring the window back', async () => {
    const now = nowSec();
    const heartbeat = now - 120;
    await seedHeartbeat(heartbeat);
    const old: CatchUpWindow = { since: now - 90_000, until: now - 89_000 };
    const w = await newWatcher();
    w.data.set('report-catchup-windows', [old]);
    // Hold the connect's own pass, so only the plan writes.
    w.data.set('report-catchup-last-attempt', Date.now());
    let pass: Promise<unknown> | undefined;
    w.setOnGet(async (key) => {
      if (key !== 'report-catchup-stopped-periods' || pass) return;
      // The plan has read the windows; a running pass finishes the old one.
      pass = w.storage.transaction(async (tx) => {
        const windows = (await tx.get<CatchUpWindow[]>('report-catchup-windows')) ?? [];
        await tx.put('report-catchup-windows', windows.filter(x => x.since !== old.since));
      });
      await new Promise(resolve => setTimeout(resolve, 20));
    });

    await w.post('/start');
    await settle(w.pending);
    await pass;

    const windows = w.data.get('report-catchup-windows') as CatchUpWindow[];
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ since: heartbeat - 600 });
  });

  // Stopped at now - 400, started at now - 300 while the relay is unreachable
  // (so that start never planned), stopped again at now - 100, then started
  // and connected now.
  async function stopUnconnectedStartStop(corpus: NostrEvent[]) {
    const now = nowSec();
    await seedHeartbeat(now - 500);
    const w = await newWatcher();
    w.data.set('report-watcher-deliberate-stop', now - 400);
    relay.autoOpen = false;
    let clock = shiftClock(-300_000);
    await w.post('/start');
    clock.mockRestore();
    clock = shiftClock(-100_000);
    await w.post('/stop');
    clock.mockRestore();
    relay.corpus = corpus;
    relay.autoOpen = true;
    await w.post('/start');
    await settle(w.pending);
    return w;
  }

  it('a stop after a start that never connected ends the first stopped period two minutes after that start', async () => {
    const now = nowSec();
    // The time it ran without a relay, past the first start's margin, was an
    // outage; only the two stopped periods are index-only.
    const stoppedFirst = hex(0x9204);
    const outage = hex(0x9203);
    const stoppedSecond = hex(0x9205);
    await stopUnconnectedStartStop([minorsReport(stoppedFirst, now - 350), minorsReport(outage, now - 150), minorsReport(stoppedSecond, now - 50)]);
    expect(bansFor(outage)).toHaveLength(1);
    expect(bansFor(stoppedFirst)).toHaveLength(0);
    expect(bansFor(stoppedSecond)).toHaveLength(0);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(3);
  });

  it('a report filed during the first stop by a fast phone, dated just after that unconnected start, gets no automation', async () => {
    const now = nowSec();
    const fast = hex(0x9206);
    // Dated 30 s after the first start.
    await stopUnconnectedStartStop([minorsReport(fast, now - 270)]);
    expect(bansFor(fast)).toHaveLength(0);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(1);
  });

  it('runs a window a connect adds during the pass in the same invocation', async () => {
    const base = nowSec() - 3000;
    const first: CatchUpWindow = { since: base - 100, until: base };
    const added: CatchUpWindow = { since: base + 500, until: base + 600 };
    const r1 = minorsReport(hex(0x7101), base - 50);
    const r2 = minorsReport(hex(0x7102), base + 550);
    relay.corpus = [r1, r2];
    const s = makeState();
    await s.storage.put('report-catchup-windows', [first]);
    relay.beforeAnswer = async (n) => {
      if (n !== 0) return;
      await s.storage.transaction(async (tx) => {
        const windows = (await tx.get<CatchUpWindow[]>('report-catchup-windows')) ?? [];
        await tx.put('report-catchup-windows', [...windows, added]);
      });
    };
    const handled: string[] = [];

    const result = await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true,
      handle: async (report: SignedReport) => { handled.push(report.id); },
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => Date.now(),
    });

    expect(handled.sort()).toEqual([r1.id, r2.id].sort());
    expect(result).toMatchObject({ ran: true, complete: true });
    expect(await s.storage.get('report-catchup-windows')).toEqual([]);
  });

  it('a finished pass holds the next one for 30 seconds, not 270', async () => {
    const base = nowSec() - 3000;
    const r1 = minorsReport(hex(0x7201), base - 50);
    const r2 = minorsReport(hex(0x7202), base + 550);
    relay.corpus = [r1, r2];
    const s = makeState();
    await s.storage.put('report-catchup-windows', [{ since: base - 100, until: base }]);
    const handled: string[] = [];
    let clock = Date.now();
    const deps = {
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true,
      handle: async (report: SignedReport) => { handled.push(report.id); },
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => clock,
    };
    expect(await runPendingCatchUp(deps)).toMatchObject({ ran: true, complete: true });

    // Back-to-back connects add windows; inside the floor they wait.
    await s.storage.put('report-catchup-windows', [{ since: base + 500, until: base + 600 }]);
    clock += 10_000;
    expect(await runPendingCatchUp(deps)).toMatchObject({ ran: false });
    clock += CATCHUP_SUCCESS_INTERVAL_MS - 10_000 - 1;
    expect(await runPendingCatchUp(deps)).toMatchObject({ ran: false });
    clock += 1;
    expect(await runPendingCatchUp(deps)).toMatchObject({ ran: true, complete: true });
    expect(handled.sort()).toEqual([r1.id, r2.id].sort());
    expect(CATCHUP_SUCCESS_INTERVAL_MS).toBe(30_000);
  });

  it('stepping past a flooded second at the window start drops the window without another query', async () => {
    const second = nowSec() - 3000;
    relay.corpus = Array.from({ length: 501 }, (_, i) => signed([['e', hex(0x40000 + i)], ['report', 'spam']], second));
    const s = makeState();
    await s.storage.put('report-catchup-windows', [{ since: second, until: second }]);
    const alert = vi.fn(async () => {});

    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true, handle: async () => {},
      isRunning: () => true, alert, nowMs: () => Date.now(),
    });

    expect(relay.queries).toHaveLength(1);
    expect(await s.storage.get('report-catchup-windows')).toEqual([]);
    expect(alert).toHaveBeenCalledTimes(1);
  }, 60_000);
  it('a relay that closes every live subscription gets growing reconnect delays', async () => {
    const w = await newWatcher();
    relay.liveReply = 'closed';
    await w.post('/start');
    await settle(w.pending);
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      delays.push((await w.storage.getAlarm())! - Date.now());
      await w.watcher.alarm();
      await settle(w.pending);
    }
    expect(delays[1]).toBeGreaterThan(delays[0] + 500);
    expect(delays[2]).toBeGreaterThan(delays[1] + 1000);
  });

  it('a live subscription that reaches EOSE resets the reconnect backoff', async () => {
    const w = await newWatcher();
    relay.liveReply = 'closed';
    await w.post('/start');
    await settle(w.pending);
    for (let i = 0; i < 2; i++) {
      await w.watcher.alarm();
      await settle(w.pending);
    }
    // Healthy now: the next subscription reaches EOSE, then the socket drops.
    relay.liveReply = 'eose';
    await w.watcher.alarm();
    await settle(w.pending);
    relay.live!.socket.close();
    const delay = (await w.storage.getAlarm())! - Date.now();
    expect(delay).toBeLessThanOrEqual(1000);
  });

  it('an EOSE for another subscription id does not reset the backoff', async () => {
    const w = await newWatcher();
    relay.liveReply = 'closed';
    await w.post('/start');
    await settle(w.pending);
    await w.watcher.alarm();
    await settle(w.pending);
    // This connection's live REQ gets no answer; a stray EOSE arrives instead.
    relay.liveReply = 'none';
    await w.watcher.alarm();
    await settle(w.pending);
    relay.live!.socket.emit('message', { data: JSON.stringify(['EOSE', 'some-other-sub']) });
    await settle(w.pending);
    relay.live!.socket.close();
    const delay = (await w.storage.getAlarm())! - Date.now();
    expect(delay).toBeGreaterThan(2000);
  });

  it('a stale socket\'s late close neither drops the tracked socket nor schedules a reconnect', async () => {
    const w = await newWatcher();
    // No EOSE, so nothing resets the attempt count behind the test's back.
    relay.liveReply = 'none';
    await w.post('/start');
    await settle(w.pending);
    const stale = relay.live!.socket;
    (w.watcher as unknown as { connectToRelay(): void }).connectToRelay();
    await settle(w.pending);
    const tracked = relay.live!.socket;
    expect(tracked).not.toBe(stale);

    stale.emit('close', { code: 1006, reason: 'late' });
    expect((w.watcher as unknown as { ws: unknown }).ws).toBe(tracked);
    const status = await (await w.watcher.fetch(new Request('https://do/status'))).json() as { status: { reconnectAttempts: number; connected: boolean } };
    expect(status.status).toMatchObject({ reconnectAttempts: 0, connected: true });
    // Still the health-check alarm from /start, not a reconnect a second out.
    expect((await w.storage.getAlarm())! - Date.now()).toBeGreaterThan(5000);
  });

  it('an orphan socket\'s event after a stop runs nothing', async () => {
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    const orphan = relay.live!;
    await w.post('/stop');
    const target = hex(0x7301);
    const report = minorsReport(target, nowSec());
    orphan.socket.emit('message', { data: JSON.stringify(['EVENT', orphan.subId, report]) });
    await settle(w.pending);
    expect(bansFor(target)).toHaveLength(0);
    expect(await allRows(`SELECT report_id FROM report_arrivals WHERE report_id = '${report.id}'`)).toEqual([]);
    expect(await allRows(`SELECT report_id FROM report_index WHERE report_id = '${report.id}'`)).toEqual([]);
  });

  it('a stale socket\'s event while running is ignored; the tracked socket handles it', async () => {
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    const stale = relay.live!;
    (w.watcher as unknown as { connectToRelay(): void }).connectToRelay();
    await settle(w.pending);
    const target = hex(0x7302);
    const report = minorsReport(target, nowSec());
    stale.socket.emit('message', { data: JSON.stringify(['EVENT', stale.subId, report]) });
    await settle(w.pending);
    expect(bansFor(target)).toHaveLength(0);
    relay.pushLive(report);
    await settle(w.pending);
    expect(bansFor(target)).toHaveLength(1);
  });

  it('a stale socket\'s CLOSED leaves the tracked socket open', async () => {
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);
    const stale = relay.live!;
    (w.watcher as unknown as { connectToRelay(): void }).connectToRelay();
    await settle(w.pending);
    const tracked = relay.live!.socket;
    stale.socket.emit('message', { data: JSON.stringify(['CLOSED', stale.subId, 'error: late']) });
    await settle(w.pending);
    expect(tracked.readyState).toBe(FakeSocket.OPEN);
    expect((w.watcher as unknown as { ws: unknown }).ws).toBe(tracked);
  });

  it('a stop mid-page handles no further report, and the next pass re-reads the page', async () => {
    const base = nowSec() - 2000;
    const window: CatchUpWindow = { since: base - 100, until: base };
    const firstTarget = hex(0x9101);
    const secondTarget = hex(0x9102);
    const second = minorsReport(secondTarget, base - 20);
    // One page, newest first: the first report, then the second.
    relay.corpus = [minorsReport(firstTarget, base - 10), second];

    const w = await newWatcher();
    w.data.set('report-catchup-windows', [window]);
    // The stop lands while catch-up hides the first report on the page.
    onBan = async (params) => { if (params[0] === firstTarget) await w.post('/stop'); };
    await w.post('/start');
    await settle(w.pending);

    expect(bansFor(firstTarget)).toHaveLength(1);
    expect(bansFor(secondTarget)).toHaveLength(0);
    expect(await allRows(`SELECT report_id FROM report_index WHERE report_id = '${second.id}'`)).toEqual([]);
    // The cursor was not saved past the report left unhandled.
    expect(w.data.get('report-catchup-windows')).toEqual([window]);

    // The halted pass counts as a finished one for the 30-second floor, so an
    // immediate start waits: a stop/start loop cannot bypass the throttle.
    expect(w.data.has('report-catchup-last-ok')).toBe(true);
    onBan = undefined;
    await w.post('/start');
    await settle(w.pending);
    expect(bansFor(secondTarget)).toHaveLength(0);
    // Past the floor, the next pass (the cron here) re-reads the page: the
    // second report is handled, the first is skipped as seen.
    shiftClock(CATCHUP_SUCCESS_INTERVAL_MS + 1000);
    await w.post('/internal/report-catchup');
    await settle(w.pending);
    expect(bansFor(firstTarget)).toHaveLength(1);
    expect(bansFor(secondTarget)).toHaveLength(1);
  });

  it('the stopped period ends at /start plus its margin: a report filed later, while the relay was unreachable, gets automation', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 300);
    const stopAt = now - 200;
    const stoppedTarget = hex(0x9201);
    const marginTarget = hex(0x9203);
    const outageTarget = hex(0x9202);
    relay.corpus = [
      minorsReport(stoppedTarget, now - 100),
      // In the two minutes after the start: index-only for catch-up finds.
      minorsReport(marginTarget, now + 30),
      // Later in the outage after the start.
      minorsReport(outageTarget, now + 150),
    ];
    const w = await newWatcher();
    w.data.set('report-watcher-deliberate-stop', stopAt);
    relay.autoOpen = false;
    await w.post('/start');
    const startedAt = w.data.get('report-watcher-start-after-stop') as number;
    // The relay is unreachable for 200 s after the start. (Catch-up's own
    // sockets open as usual.)
    relay.autoOpen = true;
    shiftClock(200_000);
    relay.sockets[0].open();
    await settle(w.pending);

    expect(bansFor(outageTarget)).toHaveLength(1);
    expect(bansFor(marginTarget)).toHaveLength(0);
    expect(bansFor(stoppedTarget)).toHaveLength(0);
    // Anchored at the start, not the late connect: nothing after it is index-only.
    expect(w.data.get('report-catchup-stopped-periods')).toEqual([{ after: stopAt - 1, until: startedAt + 120 }]);
    expect(w.data.has('report-watcher-deliberate-stop')).toBe(false);
    expect(w.data.has('report-watcher-start-after-stop')).toBe(false);
  });

  it('treats a report filed in the exact stop second as index-only while handling the second before stop', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const stopAt = now - 30;
    const beforeStopTarget = hex(0x92a1);
    const exactStopTarget = hex(0x92a2);
    const exactStopPubkey = getPublicKey(generateSecretKey());
    const exactEvent = minorsReport(exactStopTarget, stopAt);
    const exactUnderage = underageReport(exactStopPubkey, stopAt);
    relay.corpus = [
      minorsReport(beforeStopTarget, stopAt - 1),
      exactEvent,
      exactUnderage,
    ];

    const w = await newWatcher();
    w.data.set('report-watcher-deliberate-stop', stopAt);
    await w.post('/start');
    await settle(w.pending);

    expect(bansFor(beforeStopTarget)).toHaveLength(1);
    expect(bansFor(exactStopTarget)).toHaveLength(0);
    expect(await allRows(`SELECT pubkey FROM age_review_cases WHERE pubkey = '${exactStopPubkey}'`)).toEqual([]);
    expect(await allRows(`SELECT report_id FROM report_index WHERE report_id IN ('${exactEvent.id}', '${exactUnderage.id}')`)).toHaveLength(2);
    expect(await allRows(`SELECT report_id FROM report_arrivals WHERE report_id IN ('${exactEvent.id}', '${exactUnderage.id}')`)).toHaveLength(2);
  });

  it('after a stop, a report caught up only in the margin after the connect is indexed without automation', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const w = await newWatcher();
    w.data.set('report-watcher-deliberate-stop', now - 60);
    // Filed during the stop by a phone 20 s fast: dated after the connect, so
    // it arrived before the live subscription and only catch-up finds it.
    const target = hex(0x9301);
    const fast = minorsReport(target, now + 20);
    relay.corpus = [fast];
    // Hold the connect's own pass; the cron's pass five minutes on finds it.
    w.data.set('report-catchup-last-attempt', Date.now());
    await w.post('/start');
    await settle(w.pending);
    w.data.delete('report-catchup-last-attempt');
    shiftClock(300_000);
    await w.post('/internal/report-catchup');
    await settle(w.pending);

    expect(await allRows(`SELECT report_id FROM report_index WHERE report_id = '${fast.id}'`)).toHaveLength(1);
    expect(bansFor(target)).toHaveLength(0);
  });

  it('a report filed just before a reconnect by a fast phone is found on a later pass and gets automation', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const target = hex(0x9401);
    // Filed during the outage by a phone 20 s fast. The relay will not return
    // it until its own clock passes created_at.
    relay.corpus = [minorsReport(target, now + 20)];
    const w = await newWatcher();
    await w.post('/start');
    await settle(w.pending);

    expect(bansFor(target)).toHaveLength(0);
    // Only the part of the window the relay could not show yet stays pending.
    const kept = w.data.get('report-catchup-windows') as CatchUpWindow[];
    expect(kept).toHaveLength(1);
    expect(kept[0].since).toBeGreaterThan(now - 10);
    expect(kept[0].until).toBeGreaterThanOrEqual(now + 120);

    shiftClock(300_000);
    await w.post('/internal/report-catchup');
    await settle(w.pending);
    expect(bansFor(target)).toHaveLength(1);
    expect(w.data.get('report-catchup-windows')).toEqual([]);
  });

  it('keeps the part of a window the relay could not show, then drops the window once the clock passes its end', async () => {
    const now = nowSec();
    const window: CatchUpWindow = { since: now - 700, until: now + 120 };
    relay.corpus = [minorsReport(hex(0x9402), now - 30)];
    let clock = now * 1000;
    relay.now = () => Math.floor(clock / 1000);
    const s = makeState();
    await s.storage.put('report-catchup-windows', [window]);
    const handled: string[] = [];
    const deps = {
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true,
      handle: async (report: SignedReport) => { handled.push(report.id); },
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => clock,
    };

    expect(await runPendingCatchUp(deps)).toMatchObject({ ran: true, complete: false });
    expect(handled).toHaveLength(1);
    // Everything up to five seconds before the pass was visible; the rest is kept.
    expect(await s.storage.get('report-catchup-windows')).toEqual([{ since: now - 4, until: now + 120 }]);

    clock += 30_000;
    expect(await runPendingCatchUp(deps)).toMatchObject({ ran: true, complete: false });
    expect(relay.queries.at(-1)).toMatchObject({ since: now - 4, until: now + 120 });
    expect(await s.storage.get('report-catchup-windows')).toEqual([{ since: now + 26, until: now + 120 }]);

    clock += 300_000;
    expect(await runPendingCatchUp(deps)).toMatchObject({ ran: true, complete: true });
    expect(await s.storage.get('report-catchup-windows')).toEqual([]);
    expect(handled).toHaveLength(1);
  });

  it('a walk cut short below a window end the relay could not show keeps that end pending', async () => {
    const now = nowSec();
    const window: CatchUpWindow = { since: now - 700, until: now + 120 };
    // Two pages below the pass; the second page fails.
    relay.corpus = Array.from({ length: 501 }, (_, i) => signed([['e', hex(0x50000 + i)], ['report', 'spam']], now - 600 + i));
    relay.closeQueries = new Set([1]);
    const s = makeState();
    await s.storage.put('report-catchup-windows', [window]);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true, handle: async () => {},
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => now * 1000,
    });

    expect(await s.storage.get('report-catchup-windows')).toEqual([
      { since: now - 700, until: now - 599 },
      { since: now - 4, until: now + 120 },
    ]);
  }, 60_000);

  it('an outage window keeps automation when repeated stops push the pending list over the cap', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = nowSec();
    const firstHeartbeat = now - 12_000;
    // Filed during an outage that ran into the first stop.
    const outageTarget = hex(0x9701);
    const stoppedTarget = hex(0x9702);
    relay.corpus = [
      minorsReport(outageTarget, firstHeartbeat + 20),
      minorsReport(stoppedTarget, firstHeartbeat + 70),
    ];
    const w = await newWatcher();
    // Start at distinct times so the windows are disjoint. Hold each catch-up
    // pass to retain all eight windows until the final reconnect adds a ninth.
    for (let i = 0; i < CATCHUP_MAX_PENDING_WINDOWS; i += 1) {
      const heartbeat = firstHeartbeat + i * 1200;
      const clock = shiftClock((heartbeat + 100 - now) * 1000);
      w.data.set('report-catchup-last-attempt', Date.now());
      await seedHeartbeat(heartbeat);
      w.data.set('report-watcher-deliberate-stop', heartbeat + 50);
      await w.post('/start');
      await settle(w.pending);
      await w.post('/stop');
      clock.mockRestore();
    }
    const pending = (await w.storage.get<CatchUpWindow[]>('report-catchup-windows'))!;
    expect(pending).toHaveLength(CATCHUP_MAX_PENDING_WINDOWS);
    expect(relay.queries).toEqual([]);

    w.data.set('report-catchup-last-attempt', Date.now());
    await seedHeartbeat(now - 120);
    await w.post('/start');
    await settle(w.pending);

    const capped = (await w.storage.get<CatchUpWindow[]>('report-catchup-windows'))!;
    expect(capped).toHaveLength(CATCHUP_MAX_PENDING_WINDOWS);
    expect(capped[0]).toEqual({ since: firstHeartbeat - CATCHUP_OVERLAP_SECONDS, until: pending[1].until });
    w.data.delete('report-catchup-last-attempt');
    await w.post('/internal/report-catchup');
    await settle(w.pending);

    expect(bansFor(outageTarget)).toHaveLength(1);
    expect(bansFor(stoppedTarget)).toHaveLength(0);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(2);
  });

  it('a pass keeps a stopped period a frozen heartbeat can still reach, and the next connect runs no handler in it', async () => {
    const now = nowSec();
    // The relay dropped 3000 s ago and the heartbeat froze there. An earlier
    // stop's period lies after it, but more than ten minutes before now.
    const heartbeat = now - 3000;
    await seedHeartbeat(heartbeat);
    const period = { after: now - 2800, until: now - 2700 };
    const s = makeState();
    await s.storage.put('report-catchup-windows', [{ since: now - 100, until: now - 50 }]);
    await s.storage.put('report-catchup-stopped-periods', [period]);
    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true, handle: async () => {},
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => Date.now(),
    });
    expect(await s.storage.get('report-catchup-stopped-periods')).toEqual([period]);

    // The next connect plans from the frozen heartbeat and finds a report
    // filed in that stopped period: indexed, no automation.
    const target = hex(0x9801);
    relay.corpus = [minorsReport(target, now - 2750)];
    const w = await newWatcher();
    w.data.set('report-catchup-stopped-periods', await s.storage.get('report-catchup-stopped-periods'));
    await w.post('/start');
    await settle(w.pending);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(1);
    expect(bansFor(target)).toHaveLength(0);
  });

  it('a connect that consumes a stop drops stopped periods no window can reach any more', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const old = { after: now - 90_000, until: now - 89_000 };
    const w = await newWatcher();
    w.data.set('report-catchup-stopped-periods', [old]);
    w.data.set('report-watcher-deliberate-stop', now - 60);
    // Hold the pass, so only the plan prunes.
    w.data.set('report-catchup-last-attempt', Date.now());
    await w.post('/start');
    await settle(w.pending);
    const periods = w.data.get('report-catchup-stopped-periods') as Array<{ after: number; until: number }>;
    expect(periods.some(p => p.after === old.after)).toBe(false);
    expect(periods[0].after).toBe(now - 61);
  });

  it('a pass after /start but before the connect plans gives a report from the stop no automation', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 300);
    const beforeStop = hex(0x9a01);
    const duringStop = hex(0x9a02);
    relay.corpus = [minorsReport(beforeStop, now - 90), minorsReport(duringStop, now - 30)];
    const w = await newWatcher();
    // A window left pending from an earlier connect (its unseen tail, say).
    w.data.set('report-catchup-windows', [{ since: now - 700, until: now }]);
    w.data.set('report-watcher-deliberate-stop', now - 60);
    // Started, but the relay is unreachable: no connect has consumed the stop.
    relay.autoOpen = false;
    await w.post('/start');
    relay.autoOpen = true;
    // The cron's pass runs first.
    await w.post('/internal/report-catchup');
    await settle(w.pending);

    expect(bansFor(beforeStop)).toHaveLength(1);
    expect(bansFor(duringStop)).toHaveLength(0);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(2);
    // Still unconsumed: the stop is saved when a connect plans.
    expect(w.data.has('report-watcher-deliberate-stop')).toBe(true);
  });

  it('reads the stopped periods and the unconsumed stop in one transaction', async () => {
    const now = nowSec();
    const w = await newWatcher();
    w.data.set('report-watcher-deliberate-stop', now - 60);
    w.data.set('report-watcher-start-after-stop', now - 10);
    let consume: Promise<unknown> | undefined;
    w.setOnGet(async (key) => {
      if (key !== 'report-catchup-stopped-periods' || consume) return;
      // A connect's plan consumes the stop between the two reads.
      consume = w.storage.transaction(async (tx) => {
        await tx.put('report-catchup-stopped-periods', [{ after: now - 61, until: now + 110 }]);
        await tx.delete('report-watcher-deliberate-stop');
        await tx.delete('report-watcher-start-after-stop');
      });
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    const periods = await (w.watcher as unknown as { currentStoppedPeriods(): Promise<Array<{ after: number; until: number }>> }).currentStoppedPeriods();
    await consume;
    expect(periods).toEqual([{ after: now - 61, until: now + 110 }]);
  });

  it('keeps stopped periods the adult replay can still read while the sexual quarantine is active', async () => {
    const now = nowSec();
    const old = { after: now - 5000, until: now - 4900 };
    const run = async (env: Partial<ReportWatcherEnv>, replayState: Record<string, unknown>) => {
      relay.reset();
      await seedHeartbeat(now - 120);
      const w = await newWatcher(env);
      w.data.set('report-catchup-windows', [{ since: now - 200, until: now - 100 }]);
      w.data.set('report-catchup-stopped-periods', [old]);
      for (const [key, value] of Object.entries(replayState)) w.data.set(key, value);
      await w.post('/start');
      await settle(w.pending);
      await w.post('/stop');
      return w.data.get('report-catchup-stopped-periods');
    };
    // Catch-up alone cannot reach it any more.
    expect(await run({}, { 'sexual-replay-through': now - 6000 })).toEqual([]);
    // The replay's next run reads from 60 s before its last cursor.
    expect(await run({ SEXUAL_QUARANTINE_ENABLED: 'true' }, { 'sexual-replay-through': now - 6000 })).toEqual([old]);
    // Or from its open window's start.
    expect(await run({ SEXUAL_QUARANTINE_ENABLED: 'true' }, { 'sexual-replay-window': { from: now - 4950, through: now, until: now } })).toEqual([old]);
    // Activated earlier through storage, with no cursor: a day back.
    expect(await run({}, { 'sexual-quarantine-activated': true })).toEqual([old]);
    // Never activated and never run: a first activation would read a day back,
    // so the period is kept for that too.
    expect(await run({}, {})).toEqual([old]);
    // Not active, but the replay has run (an open window is a cursor): the
    // inactive replay holds nothing.
    expect(await run({}, { 'sexual-replay-window': { from: now - 4950, through: now, until: now } })).toEqual([]);
    // ... but not beyond the day.
    const ancient = { after: now - 90_000, until: now - 89_000 };
    relay.reset();
    await seedHeartbeat(now - 120);
    const w = await newWatcher();
    w.data.set('report-catchup-windows', [{ since: now - 200, until: now - 100 }]);
    w.data.set('report-catchup-stopped-periods', [ancient, old]);
    await w.post('/start');
    await settle(w.pending);
    expect(w.data.get('report-catchup-stopped-periods')).toEqual([old]);
    // A replay cursor already past it lets it go.
    expect(await run({ SEXUAL_QUARANTINE_ENABLED: 'true' }, { 'sexual-replay-through': now - 100 })).toEqual([]);
  });

  it('a pass never takes the pending list past eight windows when it splits off an unseen tail', async () => {
    const now = nowSec();
    const future = { since: now - 700, until: now + 120 };
    const older = Array.from({ length: 7 }, (_, i) => ({ since: now - 90_000 + i * 1000, until: now - 89_900 + i * 1000 }));
    // Two pages in the future window, walked first; the second page fails.
    relay.corpus = Array.from({ length: 501 }, (_, i) => signed([['e', hex(0x60000 + i)], ['report', 'spam']], now - 600 + i));
    relay.closeQueries = new Set([1]);
    const s = makeState();
    await s.storage.put('report-catchup-windows', [future, ...older]);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true, handle: async () => {},
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => now * 1000,
    });

    // No room for a ninth: the window keeps covering everything it had.
    expect(await s.storage.get('report-catchup-windows')).toEqual([future, ...older]);
  }, 60_000);

  it('a /stop during /start wins: no start time, no socket, no alarm', async () => {
    const now = nowSec();
    const w = await newWatcher();
    w.data.set('report-watcher-deliberate-stop', now - 60);
    let stop: Promise<Response> | undefined;
    w.setOnGet(async (key) => {
      if (key !== 'report-watcher-deliberate-stop' || stop) return;
      // Not awaited: its own transaction queues behind the start's.
      stop = w.post('/stop');
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    const started = await w.post('/start');
    await stop;
    w.setOnGet(undefined);
    await settle(w.pending);

    expect(await started.json()).toMatchObject({ message: 'Stopped while starting', status: { running: false } });
    expect(relay.sockets).toHaveLength(0);
    expect(await w.storage.getAlarm()).toBeNull();
    // The stop saw no start: the marker is the first one, and no period was saved.
    expect(w.data.get('report-watcher-deliberate-stop')).toBe(now - 60);
    expect(w.data.has('report-catchup-stopped-periods')).toBe(false);
  });

  it('raises the alert for a flooded second in an unseen tail once, from the pass that can see it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alerts = () => errors.mock.calls.filter(call => String(call[0]).startsWith('[ALERT] [report-index]'));
    const now = nowSec();
    // 501 reports in one second just before the pass, inside its unseen tail.
    const second = now - 2;
    relay.corpus = Array.from({ length: 501 }, (_, i) => signed([['e', hex(0x70000 + i)], ['report', 'spam']], second));
    const s = makeState();
    await s.storage.put('report-catchup-windows', [{ since: now - 700, until: now + 120 }]);
    let clock = now * 1000;
    const deps = {
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true, handle: async () => {},
      isRunning: () => true, alert: (text: string) => sendReportIndexAlert({}, text), nowMs: () => clock,
    };
    await runPendingCatchUp(deps);
    clock += 30_000;
    await runPendingCatchUp(deps);
    clock += 300_000;
    await runPendingCatchUp(deps);

    expect(alerts()).toHaveLength(1);
    expect(String(alerts()[0][0])).toContain(String(second));
  }, 90_000);

  it('a stop and a start during one catch-up page: the next report from that stop gets no automation', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 300);
    const firstTarget = hex(0x9b01);
    const secondTarget = hex(0x9b02);
    relay.corpus = [minorsReport(firstTarget, now - 20), minorsReport(secondTarget, now - 30)];
    const w = await newWatcher();
    // While catch-up hides the first report, a stop at now - 40 and a start at
    // now - 5 land; no connect has consumed that stop yet.
    onBan = async (params) => {
      if (params[0] !== firstTarget) return;
      w.data.set('report-watcher-deliberate-stop', now - 40);
      w.data.set('report-watcher-start-after-stop', now - 5);
    };
    await w.post('/start');
    await settle(w.pending);
    expect(bansFor(firstTarget)).toHaveLength(1);
    expect(bansFor(secondTarget)).toHaveLength(0);
  });

  it('a connect that consumes a stop keeps the periods the adult replay can still read', async () => {
    const now = nowSec();
    await seedHeartbeat(now - 120);
    const old = { after: now - 5000, until: now - 4900 };
    const w = await newWatcher({ SEXUAL_QUARANTINE_ENABLED: 'true' });
    w.data.set('report-catchup-stopped-periods', [old]);
    w.data.set('sexual-replay-through', now - 6000);
    w.data.set('report-watcher-deliberate-stop', now - 60);
    // Hold the pass, so only the plan prunes.
    w.data.set('report-catchup-last-attempt', Date.now());
    await w.post('/start');
    await settle(w.pending);
    const periods = w.data.get('report-catchup-stopped-periods') as Array<{ after: number; until: number }>;
    expect(periods[0]).toEqual(old);
    expect(periods).toHaveLength(2);
  });

  it('alerts once when a connect has to merge stopped periods at the cap', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alerts = () => errors.mock.calls.filter(call => String(call[0]).startsWith('[ALERT] [report-index]'));
    const now = nowSec();
    await seedHeartbeat(now - 120);
    // Eight stops still within reach.
    const eight = Array.from({ length: 8 }, (_, i) => ({ after: now - 700 + i * 50, until: now - 680 + i * 50 }));
    const w = await newWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL });
    w.data.set('report-catchup-stopped-periods', eight);
    w.data.set('report-watcher-deliberate-stop', now - 60);
    await w.post('/start');
    await settle(w.pending);

    expect(w.data.get('report-catchup-stopped-periods')).toHaveLength(8);
    expect(alerts()).toHaveLength(1);
    expect(String(alerts()[0][0])).toContain(`${eight[0].after}..${eight[1].until}`);
    expect(webhookPosts).toHaveLength(1);
    // The pass after it merges nothing more and says nothing more.
    shiftClock(CATCHUP_SUCCESS_INTERVAL_MS + 1000);
    await w.post('/internal/report-catchup');
    await settle(w.pending);
    expect(alerts()).toHaveLength(1);
  });

  it('alerts once when a stop after an unconnected start has to merge stopped periods at the cap', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alerts = () => errors.mock.calls.filter(call => String(call[0]).startsWith('[ALERT] [report-index]'));
    const now = nowSec();
    const eight = Array.from({ length: 8 }, (_, i) => ({ after: now - 9000 + i * 1000, until: now - 8900 + i * 1000 }));
    const w = await newWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL });
    w.data.set('report-catchup-stopped-periods', eight);
    w.data.set('report-watcher-deliberate-stop', now - 300);
    relay.autoOpen = false;
    await w.post('/start');
    await w.post('/stop');

    expect(w.data.get('report-catchup-stopped-periods')).toHaveLength(8);
    expect(alerts()).toHaveLength(1);
    expect(String(alerts()[0][0])).toContain(`${eight[0].after}..${eight[1].until}`);
    expect(webhookPosts).toHaveLength(1);
  });

  it('a pass splits off an unseen tail when that brings the pending list to exactly eight', async () => {
    const now = nowSec();
    const future = { since: now - 700, until: now + 120 };
    const older = Array.from({ length: 6 }, (_, i) => ({ since: now - 90_000 + i * 1000, until: now - 89_900 + i * 1000 }));
    // Two pages in the future window, walked first; the second page fails.
    relay.corpus = Array.from({ length: 501 }, (_, i) => signed([['e', hex(0x80000 + i)], ['report', 'spam']], now - 600 + i));
    relay.closeQueries = new Set([1]);
    const s = makeState();
    await s.storage.put('report-catchup-windows', [future, ...older]);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true, handle: async () => {},
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => now * 1000,
    });

    expect(await s.storage.get('report-catchup-windows')).toEqual([
      { since: now - 700, until: now - 599 }, { since: now - 4, until: now + 120 }, ...older,
    ]);
  }, 60_000);

  it('a step past a flooded second keeps walking while the pending list is full', async () => {
    const now = nowSec();
    const future = { since: now - 700, until: now + 120 };
    const older = Array.from({ length: 7 }, (_, i) => ({ since: now - 90_000 + i * 1000, until: now - 89_900 + i * 1000 }));
    // 501 reports in one second, and below it a report the walk only reaches
    // after stepping past that second.
    const flood = Array.from({ length: 501 }, (_, i) => signed([['e', hex(0x90000 + i)], ['report', 'spam']], now - 300));
    const below = minorsReport(hex(0x9c01), now - 400);
    relay.corpus = [...flood, below];
    const s = makeState();
    await s.storage.put('report-catchup-windows', [future, ...older]);
    const handled: string[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await runPendingCatchUp({
      db: DB, relayUrl: RELAY_URL, storage: s.storage, ...periodDeps(s.storage), claim: () => true,
      handle: async (report: SignedReport) => { handled.push(report.id); },
      isRunning: () => true, alert: vi.fn(async () => {}), nowMs: () => now * 1000,
    });

    expect(handled).toContain(below.id);
    // The walk finished: only the unseen tail is left of it.
    expect(await s.storage.get('report-catchup-windows')).toEqual([{ since: now - 4, until: now + 120 }]);
  }, 60_000);

  it('retains unrecorded reports for retry when a catch-up D1 write fails mid-page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const now = nowSec();
    const t1 = hex(0x9d01);
    const t2 = hex(0x9d02);
    const t3 = hex(0x9d03);
    relay.corpus = [
      minorsReport(t1, now - 100),
      minorsReport(t2, now - 200),
      minorsReport(t3, now - 300),
    ];
    let indexBatches = 0;
    const flakyDb = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'batch') {
          return async (stmts: D1PreparedStatement[]) => {
            indexBatches += 1;
            // Batch 1 = findUnseenReportIds, Batch 2 = r1 arrival+index, Batch 3 = r1 refs,
            // Batch 4 = r2 arrival+index -> fail before r2 or r3 are recorded.
            if (indexBatches === 4) throw new Error('synthetic D1 arrival write failure');
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const w = await newWatcher({ DB: flakyDb });
    w.data.set('report-catchup-windows', [{ since: now - 400, until: now - 50 }]);
    await w.post('/start');
    await settle(w.pending);

    expect(bansFor(t1)).toHaveLength(1);
    expect(bansFor(t2)).toHaveLength(0);
    expect(bansFor(t3)).toHaveLength(0);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(1);
    expect(w.data.get('report-catchup-windows')).toEqual([{ since: now - 400, until: now - 50 }]);

    // Failed pass holds for the attempt interval, then retries in the same
    // watcher instance and finishes the two unrecorded reports without
    // re-handling the already recorded one.
    const held = await w.post('/internal/report-catchup');
    expect(await held.json()).toMatchObject({ ran: false });
    const clock = shiftClock(CATCHUP_MIN_ATTEMPT_INTERVAL_MS + 1000);
    try {
      const retried = await w.post('/internal/report-catchup');
      expect(await retried.json()).toMatchObject({ ran: true, complete: true, handled: 2, autoHidden: 2 });
    } finally {
      clock.mockRestore();
    }
    expect(bansFor(t1)).toHaveLength(1);
    expect(bansFor(t2)).toHaveLength(1);
    expect(bansFor(t3)).toHaveLength(1);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(3);
    expect(w.data.get('report-catchup-windows')).toEqual([]);
  });

  it('releases the claims of a failed non-actionable batch so the retry records every report', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const now = nowSec();
    const targets = [hex(0x9c11), hex(0x9c12), hex(0x9c13)];
    relay.corpus = targets.map((t, i) => signed([['e', t], ['report', 'spam']], now - 100 - i));
    let batches = 0;
    const flakyDb = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'batch') {
          return async (stmts: D1PreparedStatement[]) => {
            batches += 1;
            // Batch 1 = findUnseenReportIds, batch 2 = the whole 3-report
            // arrival+index write: it fails before any report is recorded.
            if (batches === 2) throw new Error('synthetic D1 batch write failure');
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const w = await newWatcher({ DB: flakyDb });
    w.data.set('report-catchup-windows', [{ since: now - 400, until: now - 50 }]);
    await w.post('/start');
    await settle(w.pending);

    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(0);
    expect(w.data.get('report-catchup-windows')).toEqual([{ since: now - 400, until: now - 50 }]);

    const clock = shiftClock(CATCHUP_MIN_ATTEMPT_INTERVAL_MS + 1000);
    try {
      const retried = await w.post('/internal/report-catchup');
      expect(await retried.json()).toMatchObject({ ran: true, complete: true, handled: 3 });
    } finally {
      clock.mockRestore();
    }
    // A stranded claim would make the retry skip these as already handled.
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(3);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_arrivals').first<{ n: number }>())?.n).toBe(3);
    expect(w.data.get('report-catchup-windows')).toEqual([]);
  });

  it('sends an adult-alias report outside the default tiers through the full handler, not the index-only batch', async () => {
    const snapshot = vi.fn(async (id: string) => ({ event: { id }, assets: [] }));
    vi.mocked(createQuarantineIO).mockImplementation(() => ({
      snapshot,
      eventHold: vi.fn(async () => {}),
      mediaHold: vi.fn(async () => {}),
      verify: vi.fn(async () => true),
      restorationStatus: vi.fn(async () => 'visible' as const),
      review: vi.fn(async () => {}),
      recordDecision: vi.fn(async () => {}),
    }) as unknown as ReturnType<typeof createQuarantineIO>);
    const now = nowSec();
    const target = hex(0x9c21);
    const reporterTwo = generateSecretKey();
    const adult = (key: Uint8Array, at: number) =>
      finalizeEvent({ kind: 1984, created_at: at, content: '', tags: [['e', target], ['report', 'nudity'], ['client', 'diVine']] }, key);
    relay.corpus = [adult(reporterKey, now - 100), adult(reporterTwo, now - 90)];
    const w = await newWatcher({ SEXUAL_QUARANTINE_ENABLED: 'true' });
    w.data.set('report-catchup-windows', [{ since: now - 200, until: now - 50 }]);
    await w.post('/start');
    await settle(w.pending);

    // Only the handler admits a reported video to the quarantine; the
    // index-only batch records the reports and does nothing else.
    expect(snapshot).toHaveBeenCalledWith(target);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(2);
  });

  it('batches non-actionable catch-up reports within a small D1 query count', async () => {
    const now = nowSec();
    relay.corpus = Array.from(
      { length: 500 },
      (_, i) => signed([['e', hex(0x9e000 + i)], ['report', 'spam']], now - 600 + i),
    );
    let d1Queries = 0;
    let schemaPrewarmed = false;
    const countedDb = wrapCountingDb(DB, () => { if (schemaPrewarmed) d1Queries += 1; });
    const w = await newWatcher({ DB: countedDb });
    // Pre-warm schemaReady via one live report before measuring the 500-report page.
    await (w.watcher as unknown as { handleReportEvent(e: NostrEvent): Promise<void> }).handleReportEvent(
      signed([['e', hex(0x9dfff)], ['report', 'spam']], now - 700),
    );
    schemaPrewarmed = true;
    w.data.set('report-catchup-windows', [{ since: now - 650, until: now - 50 }]);
    await w.post('/start');
    await settle(w.pending);

    expect(d1Queries).toBeLessThan(30);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(501);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_arrivals').first<{ n: number }>())?.n).toBe(501);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index_refs').first<{ n: number }>())?.n).toBe(501);
    expect(w.data.get('report-catchup-windows')).toEqual([]);
  }, 60_000);

  it('stops within the per-invocation D1 query budget on a burst of actionable reports and finishes on the next pass', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = nowSec();
    const targets = Array.from({ length: 150 }, (_, i) => hex(0x9f000 + i));
    relay.corpus = targets.map((t, i) => minorsReport(t, now - 250 + i));
    let invocationQueries = 0;
    const boundedDb = wrapCountingDb(DB, () => {
      invocationQueries += 1;
      if (invocationQueries > 1000) throw new Error('Too many API requests by single Worker invocation');
    });
    const w = await newWatcher({ DB: boundedDb });
    w.data.set('report-catchup-windows', [{ since: now - 300, until: now - 50 }]);
    await w.post('/start');
    await settle(w.pending);

    const firstPass = await DB.prepare('SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM report_index')
      .first<{ n: number; oldest: number }>();
    expect(firstPass!.n).toBeGreaterThan(80);
    expect(firstPass!.n).toBeLessThan(150);
    expect(invocationQueries).toBeLessThan(CATCHUP_MAX_D1_QUERIES_PER_PASS + 120);
    // The reports have consecutive timestamps. Resume at the newest unrecorded report.
    const resumeWindow = { since: now - 300, until: firstPass!.oldest - 1 };
    expect(w.data.get('report-catchup-windows')).toEqual([resumeWindow]);

    // Next Worker invocation resets the per-invocation query counter and finishes the remainder.
    invocationQueries = 0;
    const nextQuery = relay.queries.length;
    const clock = shiftClock(CATCHUP_SUCCESS_INTERVAL_MS + 1000);
    try {
      const pass2 = await w.post('/internal/report-catchup');
      expect(await pass2.json()).toMatchObject({ ran: true, complete: true });
    } finally {
      clock.mockRestore();
    }
    expect(relay.queries[nextQuery]).toMatchObject(resumeWindow);
    expect(nip86.filter(c => c.method === 'banevent')).toHaveLength(150);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_index').first<{ n: number }>())?.n).toBe(150);
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_arrivals').first<{ n: number }>())?.n).toBe(150);
    expect(w.data.get('report-catchup-windows')).toEqual([]);
  }, 60_000);
});

describe('a report recorded but never processed', () => {
  // A report the listener recorded (arrival and index rows) and then never
  // finished handling, as when it is evicted between the two.
  async function seedUnprocessed(report: NostrEvent, firstSeenAt: number) {
    await DB.batch([
      DB.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind(report.id, firstSeenAt),
      ...reportIndexRowStatements(DB, [report as SignedReport], 'live', firstSeenAt),
    ]);
  }
  const processedAt = async (id: string) =>
    (await DB.prepare('SELECT processed_at FROM report_arrivals WHERE report_id = ?').bind(id).first<{ processed_at: number | null }>())?.processed_at;
  const cron = async (w: Awaited<ReturnType<typeof newWatcher>>) => {
    const response = await w.post('/internal/report-catchup');
    expect(response.status).toBe(200);
    return response.json() as Promise<{ ran: boolean }>;
  };
  const pastGrace = () => nowSec() - REPORT_PROCESSING_GRACE_SECONDS - 60;
  // The live handler stamps after its last await; poll D1 until it has.
  async function untilProcessed(id: string) {
    const deadline = Date.now() + 5000;
    while ((await processedAt(id)) == null) {
      if (Date.now() > deadline) throw new Error('report was never stamped processed');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }

  async function startedWatcher(overrides: Partial<ReportWatcherEnv> = {}) {
    const w = await newWatcher(overrides);
    await w.post('/start');
    await settle(w.pending);
    return w;
  }
  const attempts = async (id: string) =>
    (await DB.prepare('SELECT retry_attempts FROM report_arrivals WHERE report_id = ?').bind(id).first<{ retry_attempts: number }>())?.retry_attempts;
  // A row the retry already tried `count` times, the last at `lastAt`.
  const markTried = (id: string, count: number, lastAt: number) =>
    DB.prepare('UPDATE report_arrivals SET retry_attempts = ?, retry_last_at = ? WHERE report_id = ?').bind(count, lastAt, id).run();

  it('does not let reports still being handled hold back the ones behind them', async () => {
    const w = await startedWatcher();
    // A batch of live reports, all in flight: the first is in its ban, the
    // rest wait behind it.
    const live = Array.from({ length: REPORT_RETRY_BATCH_SIZE }, (_, i) => hex(0xd000 + i));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    onBan = async () => { await held; };
    for (const target of live) relay.pushLive(minorsReport(target, nowSec()));
    // They reach the ban gate in no fixed order; one is in its ban once any ban is sent.
    await waitFor(() => live.some(target => bansFor(target).length === 1));
    // Recorded just after them, so it sorts behind every one of them.
    const behind = minorsReport(hex(0xd100), nowSec() - 900);
    await seedUnprocessed(behind, nowSec() + 1);

    const clock = shiftClock((REPORT_PROCESSING_GRACE_SECONDS + 120) * 1000);
    let pass: Promise<unknown> | undefined;
    try {
      pass = cron(w);
      const deadline = Date.now() + 2000;
      while ((await attempts(behind.id)) !== 1) {
        if (Date.now() > deadline) throw new Error('the report behind the in-flight ones was never tried');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    } finally {
      release();
      await pass;
      clock.mockRestore();
    }
    expect(bansFor(hex(0xd100))).toHaveLength(1);
  });

  it('tries no more than a batch, even when the extra rows it read past an in-flight report are all due', async () => {
    const w = await startedWatcher();
    // One live report in flight, too new to be due itself, makes the read
    // fetch one row more than a batch.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    onBan = async () => { await held; };
    const liveTarget = hex(0xd500);
    relay.pushLive(minorsReport(liveTarget, nowSec()));
    await waitFor(() => bansFor(liveTarget).length === 1);
    const due = Array.from({ length: REPORT_RETRY_BATCH_SIZE + 1 }, (_, i) => minorsReport(hex(0xd600 + i), nowSec() - 900));
    for (const [i, report] of due.entries()) await seedUnprocessed(report, pastGrace() - i);

    const pass = cron(w);
    try {
      // Once the first try is counted, the read (sized while the live report
      // was in flight) is done; the tries then queue behind the held ban.
      const deadline = Date.now() + 3000;
      const triedCount = async () => (await DB.prepare(
        `SELECT COUNT(*) AS n FROM report_arrivals WHERE retry_attempts > 0`,
      ).first<{ n: number }>())?.n ?? 0;
      while ((await triedCount()) < 1) {
        if (Date.now() > deadline) throw new Error('the retry never started');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    } finally {
      release();
      await pass;
    }
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM report_arrivals WHERE retry_attempts > 0').first<{ n: number }>())?.n)
      .toBe(REPORT_RETRY_BATCH_SIZE);
  });

  it('tries a report it has not tried before ahead of ones that keep failing', async () => {
    const w = await startedWatcher();
    const failing = Array.from({ length: REPORT_RETRY_BATCH_SIZE }, (_, i) => minorsReport(hex(0xd200 + i), nowSec() - 900));
    for (const [i, report] of failing.entries()) {
      await seedUnprocessed(report, pastGrace() - 100 - i);
      await markTried(report.id, 1, nowSec() - REPORT_RETRY_BACKOFF_SECONDS - 60);
    }
    const fresh = minorsReport(hex(0xd2ff), nowSec() - 900);
    await seedUnprocessed(fresh, pastGrace());

    await cron(w);
    expect(bansFor(hex(0xd2ff))).toHaveLength(1);
  });

  it('counts a try of a report whose stored copy cannot be read, so such reports cannot hold the batch', async () => {
    const w = await startedWatcher();
    const unreadable = Array.from({ length: REPORT_RETRY_BATCH_SIZE }, (_, i) => minorsReport(hex(0xd700 + i), nowSec() - 900));
    for (const [i, report] of unreadable.entries()) {
      await seedUnprocessed(report, pastGrace() - 100 - i);
      await DB.prepare(`UPDATE report_index SET event_json = '{' WHERE report_id = ?`).bind(report.id).run();
    }
    const behind = minorsReport(hex(0xd7ff), nowSec() - 900);
    await seedUnprocessed(behind, pastGrace());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await cron(w);
      expect(await attempts(unreadable[0].id)).toBe(1);
      // The unreadable ones now wait out their backoff, so the next cron reaches the one behind them.
      await cron(w);
    } finally {
      errors.mockRestore();
    }
    expect(bansFor(hex(0xd7ff))).toHaveLength(1);
  });

  it('waits out the backoff before trying a report again', async () => {
    const w = await startedWatcher();
    const target = hex(0xd300);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    await markTried(report.id, 1, nowSec() - 300);

    await cron(w);
    expect(bansFor(target)).toHaveLength(0);

    const clock = shiftClock(REPORT_RETRY_BACKOFF_SECONDS * 1000);
    try {
      await cron(w);
    } finally {
      clock.mockRestore();
    }
    expect(bansFor(target)).toHaveLength(1);
    expect(await attempts(report.id)).toBe(2);
  });

  it('retries a report whose stamp keeps failing, then gives up with one alert', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alerts = () => errors.mock.calls.filter(call => String(call[0]).startsWith('[ALERT] [report-index]'));
    // Every stamp write fails; everything else works.
    const stampFails = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => target.prepare(sql.startsWith('UPDATE report_arrivals SET processed_at = ? ')
            ? 'UPDATE report_arrivals SET processed_at = no_such_column'
            : sql);
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const w = await startedWatcher({ DB: stampFails });
    const target = hex(0xd400);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());

    const runAt = async (step: number) => {
      const clock = shiftClock(step * (REPORT_RETRY_BACKOFF_SECONDS + 60) * 1000);
      try {
        await cron(w);
      } finally {
        clock.mockRestore();
      }
    };
    for (let step = 0; step < REPORT_RETRY_MAX_ATTEMPTS; step++) {
      await runAt(step);
      expect(await attempts(report.id)).toBe(step + 1);
    }
    // The first attempt hid the target; later attempts only retried the stamp.
    expect(bansFor(target)).toHaveLength(1);
    expect(alerts()).toHaveLength(0);

    // Inside the backoff after the last try, that try may still be finishing:
    // no alert yet, and no further try.
    const early = shiftClock(((REPORT_RETRY_MAX_ATTEMPTS - 1) * (REPORT_RETRY_BACKOFF_SECONDS + 60) + 120) * 1000);
    try {
      await cron(w);
    } finally {
      early.mockRestore();
    }
    expect(alerts()).toHaveLength(0);
    expect(await attempts(report.id)).toBe(REPORT_RETRY_MAX_ATTEMPTS);

    await runAt(REPORT_RETRY_MAX_ATTEMPTS);
    expect(await attempts(report.id)).toBe(REPORT_RETRY_MAX_ATTEMPTS);
    expect(alerts()).toHaveLength(1);
    expect(String(alerts()[0][0])).toContain(report.id);

    await runAt(REPORT_RETRY_MAX_ATTEMPTS + 1);
    expect(alerts()).toHaveLength(1);
    expect(await processedAt(report.id)).toBeNull();
  }, 30_000);

  it('tries the give-up alert again if the configured webhook rejected it', async () => {
    const w = await startedWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL });
    const report = minorsReport(hex(0xd401), nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    await markTried(report.id, REPORT_RETRY_MAX_ATTEMPTS, nowSec() - REPORT_RETRY_BACKOFF_SECONDS - 60);
    const alertedAt = async () => (await DB.prepare('SELECT retry_alerted_at FROM report_arrivals WHERE report_id = ?')
      .bind(report.id).first<{ retry_alerted_at: number | null }>())?.retry_alerted_at;

    webhookStatus = 503;
    await cron(w);
    expect(webhookPosts).toHaveLength(1);
    expect(await alertedAt()).toBeNull();

    webhookStatus = 200;
    await cron(w);
    expect(webhookPosts).toHaveLength(2);
    expect(webhookPosts[1].text).toContain(report.id);
    expect(await alertedAt()).toEqual(expect.any(Number));

    await cron(w);
    expect(webhookPosts).toHaveLength(2);
  });

  it('processes due reports when the give-up webhook times out', async () => {
    const w = await startedWatcher({ SLACK_WEBHOOK_URL: WEBHOOK_URL });
    const abandoned = minorsReport(hex(0xd402), nowSec() - 900);
    await seedUnprocessed(abandoned, pastGrace());
    await markTried(abandoned.id, REPORT_RETRY_MAX_ATTEMPTS, nowSec() - REPORT_RETRY_BACKOFF_SECONDS - 60);
    const due = minorsReport(hex(0xd403), nowSec() - 900);
    await seedUnprocessed(due, pastGrace());

    const timeoutSignal = AbortSignal.abort(new DOMException('Webhook timed out', 'TimeoutError'));
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 5_000 ? timeoutSignal : timeout(ms));
    const fetchMock = vi.mocked(fetch);
    const fetchStub = fetchMock.getMockImplementation()!;
    let webhookSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) !== WEBHOOK_URL) return fetchStub(input, init);
      webhookSignal = init?.signal;
      webhookSignal?.throwIfAborted();
      return new Response(null, { status: 200 });
    });

    await cron(w);

    expect(webhookSignal).toBe(timeoutSignal);
    expect(await processedAt(due.id)).toEqual(expect.any(Number));
    expect(await DB.prepare('SELECT retry_alerted_at FROM report_arrivals WHERE report_id = ?').bind(abandoned.id)
      .first('retry_alerted_at')).toBeNull();
  });

  it('handles it on the next cron once the grace period has passed, and only once', async () => {
    const w = await startedWatcher();
    const target = hex(0xb1);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());

    await cron(w);
    expect(bansFor(target)).toHaveLength(1);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));

    // Past the backoff too, so only the processed stamp keeps it from a second run.
    const logs = freshLogs();
    const clock = shiftClock((REPORT_RETRY_BACKOFF_SECONDS + 60) * 1000);
    try {
      await cron(w);
    } finally {
      clock.mockRestore();
    }
    expect(retryRuns(logs)).toBe(0);
    expect(bansFor(target)).toHaveLength(1);
  });

  it('does not let reports already processed take a retry slot', async () => {
    const w = await startedWatcher();
    // Processed reports recorded before the unprocessed one, so they would sort first.
    for (let i = 0; i < REPORT_RETRY_BATCH_SIZE; i++) {
      const done = minorsReport(hex(0xc200 + i), nowSec() - 900);
      await seedUnprocessed(done, pastGrace() - 100 - i);
      await DB.prepare('UPDATE report_arrivals SET processed_at = ? WHERE report_id = ?').bind(nowSec(), done.id).run();
    }
    const target = hex(0xc2ff);
    await seedUnprocessed(minorsReport(target, nowSec() - 900), pastGrace());

    await cron(w);
    expect(bansFor(target)).toHaveLength(1);
  });

  it('stamps a stored copy whose id is not the report it is filed under, without running it', async () => {
    const w = await startedWatcher();
    const report = minorsReport(hex(0xc3), nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    const other = minorsReport(hex(0xc4), nowSec() - 900);
    await DB.prepare('UPDATE report_index SET event_json = ? WHERE report_id = ?').bind(JSON.stringify(other), report.id).run();
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await cron(w);
    expect(bansFor(hex(0xc3))).toHaveLength(0);
    expect(bansFor(hex(0xc4))).toHaveLength(0);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
    warnings.mockRestore();
  });

  it('does not run a stored copy whose signature no longer verifies', async () => {
    const w = await startedWatcher();
    const target = hex(0xc41);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    await DB.prepare('UPDATE report_index SET event_json = ? WHERE report_id = ?')
      .bind(JSON.stringify({ ...report, sig: '0'.repeat(128) }), report.id).run();

    await cron(w);

    expect(bansFor(target)).toHaveLength(0);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it('leaves it alone inside the grace period', async () => {
    const w = await startedWatcher();
    const target = hex(0xb2);
    const report = minorsReport(target, nowSec() - 120);
    await seedUnprocessed(report, nowSec() - 60);

    await cron(w);
    expect(bansFor(target)).toHaveLength(0);
    expect(await processedAt(report.id)).toBeNull();
  });

  it('stamps a live report once its handler has run, and does not retry a ban the relay rejected', async () => {
    const w = await startedWatcher();
    onBan = async () => { throw new Error('relay rejected the ban'); };
    const target = hex(0xb3);
    const report = minorsReport(target, nowSec());
    relay.pushLive(report);
    await untilProcessed(report.id);

    expect(await allRows(`SELECT action FROM moderation_decisions WHERE report_id = '${report.id}'`))
      .toEqual([{ action: 'auto_hide_failed' }]);
    const clock = shiftClock((REPORT_PROCESSING_GRACE_SECONDS + 60) * 1000);
    try {
      await cron(w);
    } finally {
      clock.mockRestore();
    }
    expect(bansFor(target)).toHaveLength(1);
  });

  it('finishes age review after a restart without resending a recorded failed ban', async () => {
    const w = await startedWatcher();
    const target = hex(0xb32);
    const pubkey = getPublicKey(generateSecretKey());
    const report = signed(
      [['e', target, 'sexual_minors'], ['p', pubkey], ['report', 'NS-underageUser'], ['client', 'diVine']],
      nowSec() - 900,
    );
    await seedUnprocessed(report, pastGrace());
    await DB.prepare(`INSERT INTO moderation_decisions (target_type, target_id, action, reason, moderator_pubkey, report_id)
      VALUES ('event', ?, 'auto_hide_failed', 'relay rejected the ban', 'automated', ?)`).bind(target, report.id).run();

    await cron(w);

    expect(bansFor(target)).toHaveLength(0);
    expect(await DB.prepare('SELECT report_id FROM age_review_cases WHERE pubkey = ?').bind(pubkey)
      .first('report_id')).toBe(report.id);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it('defers recovery if the recorded ban outcome cannot be read', async () => {
    let failLookup = true;
    const lookupFailsOnce = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (failLookup && sql.includes("WHERE report_id = ? AND target_type = 'event' AND target_id = ? AND action IN")) {
              failLookup = false;
              throw new Error('D1 unavailable');
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const w = await startedWatcher({ DB: lookupFailsOnce });
    const target = hex(0xb33);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());

    await cron(w);
    expect(await processedAt(report.id)).toBeNull();
    expect(bansFor(target)).toHaveLength(0);

    const clock = shiftClock((REPORT_RETRY_BACKOFF_SECONDS + 60) * 1000);
    try {
      await cron(w);
    } finally {
      clock.mockRestore();
    }
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
    expect(bansFor(target)).toHaveLength(1);
  });

  it('retries a failed live stamp without running moderation again', async () => {
    let failStamp = true;
    const stampFailsOnce = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (failStamp && sql.startsWith('UPDATE report_arrivals SET processed_at = ? ')) {
              failStamp = false;
              return target.prepare('UPDATE report_arrivals SET processed_at = no_such_column');
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const w = await startedWatcher({ DB: stampFailsOnce });
    onBan = async () => { throw new Error('relay rejected the ban'); };
    const target = hex(0xb31);
    const report = minorsReport(target, nowSec());
    relay.pushLive(report);
    await waitFor(() => !failStamp);
    await untilHandlerLeft(w, report.id);
    expect(await processedAt(report.id)).toBeNull();

    const logs = freshLogs();
    const clock = shiftClock((REPORT_PROCESSING_GRACE_SECONDS + 60) * 1000);
    try {
      await cron(w);
    } finally {
      clock.mockRestore();
    }
    // The recorded rejection alone would stop a second ban, so check the
    // handler did not run at all.
    expect(retryRuns(logs)).toBe(0);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
    expect(await attempts(report.id)).toBe(1);
    expect(bansFor(target)).toHaveLength(1);
  });

  it('does not hide again when the first run already hid the target before it was evicted', async () => {
    const w = await startedWatcher();
    const target = hex(0xb4);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    await DB.prepare(`INSERT INTO moderation_decisions (target_type, target_id, action, reason, moderator_pubkey, report_id, created_at)
      VALUES ('event', ?, 'auto_hidden', 'sexual_minors', 'automated', ?, datetime('now'))`).bind(target, report.id).run();

    await cron(w);
    expect(bansFor(target)).toHaveLength(0);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it.each(['auto_hidden', 'auto_hide_unresolved'])('preserves a raw allow on retry after %s', async (action) => {
    const w = await startedWatcher();
    const target = hex(0xb41);
    const createdAt = nowSec() - 900;
    const report = minorsReport(target, createdAt);
    await seedUnprocessed(report, pastGrace());
    await DB.prepare(`INSERT INTO moderation_decisions (target_type, target_id, action, reason, moderator_pubkey, report_id)
      VALUES ('event', ?, ?, 'sexual_minors', 'automated', ?)`).bind(target, action, report.id).run();
    if (action === 'auto_hide_unresolved') w.data.set(`event-visibility:${target}`, 'unresolved-hide');
    const allow = await w.watcher.fetch(new Request('https://do/event-visibility', {
      method: 'POST',
      body: JSON.stringify({ eventId: target, relayAction: 'allow' }),
    }));
    expect(await allow.json()).toMatchObject({ success: true });
    expect(nip86).toContainEqual({ method: 'allowevent', params: [target] });

    await cron(w);
    expect(bansFor(target)).toHaveLength(0);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));

    const distinctReport = minorsReport(target, createdAt + 1);
    await seedUnprocessed(distinctReport, pastGrace());
    await cron(w);
    expect(bansFor(target)).toHaveLength(1);
    expect(await processedAt(distinctReport.id)).toEqual(expect.any(Number));
  });

  it('finishes age review after a raw allow without banning again for a recorded hide', async () => {
    const w = await startedWatcher();
    const target = hex(0xb42);
    const pubkey = getPublicKey(generateSecretKey());
    const report = signed(
      [['e', target, 'sexual_minors'], ['p', pubkey], ['report', 'NS-underageUser'], ['client', 'diVine']],
      nowSec() - 900,
    );
    await seedUnprocessed(report, pastGrace());
    await DB.prepare(`INSERT INTO moderation_decisions (target_type, target_id, action, reason, moderator_pubkey, report_id)
      VALUES ('event', ?, 'auto_hidden', 'sexual_minors', 'automated', ?)`).bind(target, report.id).run();
    const allow = await w.watcher.fetch(new Request('https://do/event-visibility', {
      method: 'POST',
      body: JSON.stringify({ eventId: target, relayAction: 'allow' }),
    }));
    expect(await allow.json()).toMatchObject({ success: true });

    await cron(w);

    expect(bansFor(target)).toHaveLength(0);
    expect(await DB.prepare('SELECT report_id FROM age_review_cases WHERE pubkey = ?').bind(pubkey)
      .first('report_id')).toBe(report.id);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it('opens no second case while the account already has an active one', async () => {
    const w = await startedWatcher();
    const pubkey = getPublicKey(generateSecretKey());
    const report = underageReport(pubkey, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    // The active case came from another report, so only the active-case check stops intake.
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, report_id, suspected_age_band, state, allowed_resolution, created_via)
      VALUES (?, ?, ?, 'age_13_15', 'open_reported', 'parent_video_or_email', 'report')`).bind(crypto.randomUUID(), pubkey, hex(0xc5)).run();

    const logs = freshLogs();
    await cron(w);
    expect(await allRows(`SELECT id FROM age_review_cases WHERE pubkey = '${pubkey}'`)).toHaveLength(1);
    // Intake stopped at the active case, before any lookup for a new one.
    expect(logs.mock.calls.filter((call: unknown[]) => String(call[0]).includes('Active age review case already exists'))).toHaveLength(1);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it('opens no second case for a report whose case a moderator has since closed', async () => {
    // The first run opened this report's case and the listener stopped before
    // stamping it; a moderator closed the case before the retry. With no
    // active case on the account, only the report's link to its closed case
    // keeps intake from opening another.
    const w = await startedWatcher();
    const pubkey = getPublicKey(generateSecretKey());
    const report = underageReport(pubkey, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    const closedCase = crypto.randomUUID();
    await DB.prepare(`INSERT INTO age_review_cases (id, pubkey, reporter_pubkey, report_id, suspected_age_band, state,
      allowed_resolution, created_via, closed_at)
      VALUES (?, ?, ?, ?, 'age_13_15', 'cleared', 'parent_video_or_email', 'report', datetime('now'))`)
      .bind(closedCase, pubkey, report.pubkey, report.id).run();

    await cron(w);
    expect(await allRows(`SELECT id FROM age_review_cases WHERE pubkey = '${pubkey}'`)).toEqual([{ id: closedCase }]);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it('runs no automation for a report created while the listener was deliberately stopped', async () => {
    const w = await startedWatcher();
    const target = hex(0xb5);
    const createdAt = nowSec() - 900;
    const report = minorsReport(target, createdAt);
    await seedUnprocessed(report, pastGrace());
    w.data.set('report-catchup-stopped-periods', [{ after: createdAt - 10, until: createdAt + 10 }]);

    await cron(w);
    expect(bansFor(target)).toHaveLength(0);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it('marks an erased report processed without running the handler', async () => {
    const w = await startedWatcher();
    const target = hex(0xb6);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    // Erasure clears the copy too; the erased mark alone must be enough.
    await DB.prepare(`UPDATE report_index SET erased_at = ?, erased_reason = 'deleted' WHERE report_id = ?`)
      .bind(nowSec(), report.id).run();

    await cron(w);
    expect(bansFor(target)).toHaveLength(0);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it('does not use a report copy erased while an earlier retry is running', async () => {
    const w = await startedWatcher();
    const firstTarget = hex(0xb61);
    await seedUnprocessed(minorsReport(firstTarget, nowSec() - 900), pastGrace() - 1);
    const erasedTarget = hex(0xb62);
    const erased = minorsReport(erasedTarget, nowSec() - 900);
    await seedUnprocessed(erased, pastGrace());
    onBan = async ([target]) => {
      if (target === firstTarget) {
        await DB.prepare("UPDATE report_index SET erased_at = ?, erased_reason = 'deleted', event_json = NULL WHERE report_id = ?")
          .bind(nowSec(), erased.id).run();
      }
    };

    await cron(w);

    expect(bansFor(firstTarget)).toHaveLength(1);
    expect(bansFor(erasedTarget)).toHaveLength(0);
    expect(await processedAt(erased.id)).toEqual(expect.any(Number));
  });

  it('times each try when it starts, not when its batch started', async () => {
    const w = await startedWatcher();
    const slowTarget = hex(0xb63);
    await seedUnprocessed(minorsReport(slowTarget, nowSec() - 900), pastGrace() - 1);
    const later = minorsReport(hex(0xb64), nowSec() - 900);
    await seedUnprocessed(later, pastGrace());
    // The first report's handling takes ten minutes.
    let clock: ReturnType<typeof shiftClock> | undefined;
    let slowDoneAt = 0;
    onBan = async ([target]) => {
      if (target !== slowTarget) return;
      clock = shiftClock(600_000);
      slowDoneAt = nowSec();
    };

    try {
      await cron(w);
    } finally {
      clock?.mockRestore();
    }

    expect(slowDoneAt).toBeGreaterThan(0);
    expect(await DB.prepare('SELECT retry_last_at FROM report_arrivals WHERE report_id = ?').bind(later.id)
      .first<number>('retry_last_at')).toBeGreaterThanOrEqual(slowDoneAt);
  });

  const KEYCAST_URL = 'https://keycast.test';
  const keycastEnv = { KEYCAST_URL, KEYCAST_SERVICE_TOKEN: 'keycast-token' };
  const caseFor = (pubkey: string) =>
    DB.prepare('SELECT report_id FROM age_review_cases WHERE pubkey = ?').bind(pubkey).first('report_id');
  // Keycast's status endpoint. 'stall' never answers; the retry's time limit
  // is made to run out as soon as the request is waiting.
  function stubKeycast(initial: 'stall' | 'ok' | 'error') {
    const state = { answer: initial, calls: 0, signals: [] as Array<AbortSignal | undefined> };
    const limits: AbortController[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      if (ms !== REPORT_RETRY_KEYCAST_TIMEOUT_MS) return realTimeout(ms);
      const limit = new AbortController();
      limits.push(limit);
      return limit.signal;
    });
    const fetchMock = vi.mocked(fetch);
    const fetchStub = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith(KEYCAST_URL)) return fetchStub(input, init);
      state.calls += 1;
      const signal = init?.signal ?? undefined;
      state.signals.push(signal);
      if (state.answer === 'ok') return Response.json({ pubkey: url.split('/')[6], verified_minor: false });
      if (state.answer === 'error') return new Response('unavailable', { status: 500 });
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
        queueMicrotask(() => limits.at(-1)?.abort(new DOMException('timed out', 'TimeoutError')));
      });
    });
    return state;
  }

  it('bounds a stalled Keycast lookup in a retry, and tries that report again after the backoff', async () => {
    const w = await startedWatcher(keycastEnv);
    const pubkey = getPublicKey(generateSecretKey());
    const stalled = underageReport(pubkey, nowSec() - 900);
    await seedUnprocessed(stalled, pastGrace() - 1);
    const dueTarget = hex(0xb65);
    await seedUnprocessed(minorsReport(dueTarget, nowSec() - 900), pastGrace());
    const keycast = stubKeycast('stall');

    await cron(w);

    expect(keycast.calls).toBe(1);
    // The report behind it in the same batch still ran.
    expect(bansFor(dueTarget)).toHaveLength(1);
    expect(await processedAt(stalled.id)).toBeNull();
    expect(await attempts(stalled.id)).toBe(1);
    expect(await caseFor(pubkey)).toBeNull();

    // The catch-up slot is free again: the next cron handles a newly due report.
    const nextTarget = hex(0xb66);
    await seedUnprocessed(minorsReport(nextTarget, nowSec() - 900), pastGrace());
    await cron(w);
    expect(bansFor(nextTarget)).toHaveLength(1);
    expect(await attempts(stalled.id)).toBe(1);

    keycast.answer = 'ok';
    const clock = shiftClock((REPORT_RETRY_BACKOFF_SECONDS + 60) * 1000);
    try {
      await cron(w);
    } finally {
      clock.mockRestore();
    }
    expect(await caseFor(pubkey)).toBe(stalled.id);
    expect(await processedAt(stalled.id)).toEqual(expect.any(Number));
  }, 15_000);

  it('opens a case as before when Keycast answers a retry with an error', async () => {
    const w = await startedWatcher(keycastEnv);
    const pubkey = getPublicKey(generateSecretKey());
    const report = underageReport(pubkey, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    const keycast = stubKeycast('error');

    await cron(w);

    expect(keycast.calls).toBe(1);
    expect(await caseFor(pubkey)).toBe(report.id);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  // Production binds the Keycast token through the Secrets Store, whose get()
  // runs before the request. 'stall' never answers, 'late' fails once the
  // retry's time limit has run out, 'early' fails while time is left, and
  // 'slow' answers only after a retry's limit would have run out.
  function secretStoreToken(mode: 'stall' | 'late' | 'early' | 'slow') {
    const limits: AbortController[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      if (ms !== REPORT_RETRY_KEYCAST_TIMEOUT_MS) return realTimeout(ms);
      const limit = new AbortController();
      limits.push(limit);
      return limit.signal;
    });
    const timeOut = () => limits.at(-1)?.abort(new DOMException('timed out', 'TimeoutError'));
    const binding = {
      get: () => new Promise<string>((resolve, reject) => {
        if (mode === 'early') return reject(new Error('secrets store unavailable'));
        queueMicrotask(() => {
          timeOut();
          if (mode === 'late') reject(new Error('secrets store unavailable'));
          if (mode === 'slow') resolve('keycast-token');
        });
      }),
    };
    const fetchMock = vi.mocked(fetch);
    const fetchStub = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith(KEYCAST_URL)) return fetchStub(input, init);
      return Response.json({ pubkey: url.split('/')[6], verified_minor: false });
    });
    return { KEYCAST_URL, KEYCAST_SERVICE_TOKEN: binding };
  }

  it('bounds a stalled Secrets Store token lookup in a retry', async () => {
    const w = await startedWatcher(secretStoreToken('stall'));
    const pubkey = getPublicKey(generateSecretKey());
    const stalled = underageReport(pubkey, nowSec() - 900);
    await seedUnprocessed(stalled, pastGrace() - 1);
    const dueTarget = hex(0xb67);
    await seedUnprocessed(minorsReport(dueTarget, nowSec() - 900), pastGrace());

    await cron(w);

    // The report behind it in the same batch still ran.
    expect(bansFor(dueTarget)).toHaveLength(1);
    expect(await caseFor(pubkey)).toBeNull();
    expect(await processedAt(stalled.id)).toBeNull();
    expect(await attempts(stalled.id)).toBe(1);
  });

  it('treats a token lookup that fails after a retry ran out of time as no answer', async () => {
    const w = await startedWatcher(secretStoreToken('late'));
    const pubkey = getPublicKey(generateSecretKey());
    const report = underageReport(pubkey, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());

    await cron(w);

    expect(await caseFor(pubkey)).toBeNull();
    expect(await processedAt(report.id)).toBeNull();
    expect(await attempts(report.id)).toBe(1);
  });

  it('opens a case as before when the token lookup fails before a retry runs out of time', async () => {
    const w = await startedWatcher(secretStoreToken('early'));
    const pubkey = getPublicKey(generateSecretKey());
    const report = underageReport(pubkey, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());

    await cron(w);

    expect(await caseFor(pubkey)).toBe(report.id);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it('waits out a slow Secrets Store token lookup on the live path', async () => {
    await startedWatcher(secretStoreToken('slow'));
    const pubkey = getPublicKey(generateSecretKey());
    const report = underageReport(pubkey, nowSec());

    relay.pushLive(report);
    await untilProcessed(report.id);

    expect(await caseFor(pubkey)).toBe(report.id);
  });

  it('gives the live Keycast lookup no time limit', async () => {
    await startedWatcher(keycastEnv);
    const pubkey = getPublicKey(generateSecretKey());
    const keycast = stubKeycast('ok');
    const report = underageReport(pubkey, nowSec());

    relay.pushLive(report);
    await untilProcessed(report.id);

    expect(keycast.calls).toBe(1);
    expect(keycast.signals[0]).toBeUndefined();
    expect(await caseFor(pubkey)).toBe(report.id);
  });

  it('retains deferred intake after a failed case write and retries only that step', async () => {
    const w = await startedWatcher(keycastEnv);
    stubKeycast('ok');
    const pubkey = getPublicKey(generateSecretKey());
    const report = underageReport(pubkey, nowSec() - 900);
    const firstSeenAt = pastGrace();
    await seedUnprocessed(report, firstSeenAt);
    w.data.set('today-index-gap:' + report.id, { firstSeenAt, processedAt: null, ageDeferred: true });
    await DB.prepare(`CREATE TRIGGER fail_case BEFORE INSERT ON age_review_cases
      BEGIN SELECT RAISE(ABORT, 'case insert failed'); END`).run();
    try {
      await cron(w);
      expect(await processedAt(report.id)).toBeNull();
      expect(w.data.has('today-index-gap:' + report.id)).toBe(true);
    } finally { await DB.prepare('DROP TRIGGER fail_case').run(); }
    const clock = shiftClock((REPORT_RETRY_BACKOFF_SECONDS + 60) * 1000);
    try { await cron(w); } finally { clock.mockRestore(); }
    expect(await caseFor(pubkey)).toBe(report.id);
    expect(w.data.has('today-index-gap:' + report.id)).toBe(false);
  });

  it('keeps a deferred report retryable when the restart walk finds it first', async () => {
    const now = nowSec();
    const pubkey = getPublicKey(generateSecretKey());
    const target = hex(0xb71);
    stubKeycast('ok');
    const live = signed([['e', target, 'sexual_minors'], ['p', pubkey], ['report', 'NS-underageUser'],
      ['client', 'diVine']], now - 900);
    const w = await newWatcher(keycastEnv);
    w.data.set('today-index-gap:' + live.id, { firstSeenAt: now - 800, processedAt: null, ageDeferred: true });
    w.data.set('report-catchup-windows', [{ since: now - 1000, until: now - 600 }]);
    relay.corpus = [live];
    const realQuery = relayProfile.queryRelay;
    vi.spyOn(relayProfile, 'queryRelay').mockImplementation(async (filter, ...args) =>
      'ids' in filter ? { success: false } : realQuery(filter, ...args));
    await w.post('/start');
    await settle(w.pending);
    await cron(w);
    expect(await caseFor(pubkey)).toBe(live.id);
    expect(await processedAt(live.id)).toEqual(expect.any(Number));
    expect(bansFor(target)).toHaveLength(0);
    expect(w.data.has('today-index-gap:' + live.id)).toBe(false);
  });

  it.each([false, true])('leaves a live report for retry during concurrent age intake (lost response=%s)', async lost => {
    let loseNext = false;
    const flaky = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'batch' && loseNext) {
          loseNext = false;
          return async (statements: D1PreparedStatement[]) => {
            await target.batch(statements);
            throw new Error('lost committed response');
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const w = await startedWatcher({ ...keycastEnv, DB: flaky });
    const pubkey = getPublicKey(generateSecretKey());
    const retried = underageReport(pubkey, nowSec() - 900);
    await seedUnprocessed(retried, pastGrace());
    // The retry's Keycast lookup waits until the test runs its time limit out.
    const limits: AbortController[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      if (ms !== REPORT_RETRY_KEYCAST_TIMEOUT_MS) return realTimeout(ms);
      const limit = new AbortController();
      limits.push(limit);
      return limit.signal;
    });
    let keycastAnswers = false;
    let retryWaiting = false;
    const fetchMock = vi.mocked(fetch);
    const fetchStub = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith(KEYCAST_URL)) return fetchStub(input, init);
      if (keycastAnswers) return Response.json({ pubkey: url.split('/')[6], verified_minor: false });
      retryWaiting = true;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });

    const pass = cron(w);
    await waitFor(() => retryWaiting);
    // A live report for the same account, which also asks for a hide.
    const target = hex(0xb69);
    const live = signed(
      [['e', target, 'sexual_minors'], ['p', pubkey], ['report', 'NS-underageUser'], ['client', 'diVine']],
      nowSec(),
    );
    loseNext = lost;
    relay.pushLive(live);
    await waitFor(() => bansFor(target).length === 1);
    await untilHandlerLeft(w, live.id);
    expect(loseNext).toBe(false);
    if (lost) expect(w.data.has('today-index-gap:' + live.id)).toBe(true);
    limits.at(-1)?.abort(new DOMException('timed out', 'TimeoutError'));
    await pass;

    expect(await caseFor(pubkey)).toBeNull();
    expect(await processedAt(retried.id)).toBeNull();
    expect(await processedAt(live.id)).toBeNull();

    keycastAnswers = true;
    const clock = shiftClock((REPORT_RETRY_BACKOFF_SECONDS + 60) * 1000);
    try {
      await cron(w);
    } finally {
      clock.mockRestore();
    }
    expect(await caseFor(pubkey)).toEqual(expect.any(String));
    expect(await processedAt(live.id)).toEqual(expect.any(Number));
    expect(await processedAt(retried.id)).toEqual(expect.any(Number));
    // Its hide already ran live and is not sent again.
    expect(bansFor(target)).toHaveLength(1);
    expect(w.data.has('today-index-gap:' + live.id)).toBe(false);
  });

  it('a live report left for a retry after its claim was evicted keeps the claim list within its cap', async () => {
    const w = await startedWatcher(keycastEnv);
    const watcher = w.watcher as unknown as {
      claimedReportIds: Map<string, string>;
      claimReport(id: string): boolean;
    };
    const pubkey = getPublicKey(generateSecretKey());
    const retried = underageReport(pubkey, nowSec() - 900);
    await seedUnprocessed(retried, pastGrace());
    const limits: AbortController[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      if (ms !== REPORT_RETRY_KEYCAST_TIMEOUT_MS) return realTimeout(ms);
      const limit = new AbortController();
      limits.push(limit);
      return limit.signal;
    });
    let keycastAnswers = false;
    let retryWaiting = false;
    const fetchMock = vi.mocked(fetch);
    const fetchStub = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith(KEYCAST_URL)) return fetchStub(input, init);
      if (keycastAnswers) return Response.json({ pubkey: url.split('/')[6], verified_minor: false });
      retryWaiting = true;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });

    const pass = cron(w);
    await waitFor(() => retryWaiting);
    const target = hex(0xb6a);
    // While the live handler is mid-flight, a flood of other reports evicts
    // its claim, and the list sits at its cap.
    onBan = async (params) => {
      if (params[0] !== target) return;
      for (let i = 0; i < CLAIMED_REPORT_IDS_CAP; i++) watcher.claimReport(hex(0x100000 + i));
    };
    const live = signed(
      [['e', target, 'sexual_minors'], ['p', pubkey], ['report', 'NS-underageUser'], ['client', 'diVine']],
      nowSec(),
    );
    relay.pushLive(live);
    await waitFor(() => bansFor(target).length === 1);
    await untilHandlerLeft(w, live.id);
    onBan = undefined;
    expect(watcher.claimedReportIds.size).toBeLessThanOrEqual(CLAIMED_REPORT_IDS_CAP);
    limits.at(-1)?.abort(new DOMException('timed out', 'TimeoutError'));
    await pass;
    expect(await processedAt(live.id)).toBeNull();

    // With no claim left, the next retry still runs the live report.
    keycastAnswers = true;
    const clock = shiftClock((REPORT_RETRY_BACKOFF_SECONDS + 60) * 1000);
    try {
      await cron(w);
    } finally {
      clock.mockRestore();
    }
    expect(await caseFor(pubkey)).toEqual(expect.any(String));
    expect(await processedAt(live.id)).toEqual(expect.any(Number));
    expect(bansFor(target)).toHaveLength(1);
  });

  it('marks a report with no stored copy processed without running the handler', async () => {
    const w = await startedWatcher();
    const report = minorsReport(hex(0xbb), nowSec() - 900);
    await DB.prepare('INSERT INTO report_arrivals (report_id, first_seen_at) VALUES (?, ?)').bind(report.id, pastGrace()).run();

    await cron(w);
    expect(nip86.filter(c => c.method === 'banevent')).toHaveLength(0);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });

  it('stamps what catch-up finds: a report it only records at once, and one it handles after handling', async () => {
    const now = nowSec();
    const base = now - 2000;
    const target = hex(0xb7);
    const spam = signed([['e', hex(0xb8)], ['report', 'spam']], base - 50);
    const minors = minorsReport(target, base - 40);
    relay.corpus = [spam, minors];
    const w = await newWatcher();
    w.data.set('report-catchup-windows', [{ since: base - 100, until: base }]);
    await w.post('/start');
    await settle(w.pending);

    expect(bansFor(target)).toHaveLength(1);
    expect(await processedAt(spam.id)).toEqual(expect.any(Number));
    expect(await processedAt(minors.id)).toEqual(expect.any(Number));
  });

  it('leaves the retry for the next cron when this one ran a catch-up pass', async () => {
    const w = await startedWatcher();
    const target = hex(0xb9);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    const base = nowSec() - 3000;
    w.data.set('report-catchup-windows', [{ since: base - 100, until: base }]);

    const clock = shiftClock(CATCHUP_MIN_ATTEMPT_INTERVAL_MS + 1000);
    try {
      expect(await cron(w)).toMatchObject({ ran: true });
      expect(bansFor(target)).toHaveLength(0);
      expect(await cron(w)).toMatchObject({ ran: false });
      expect(bansFor(target)).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('handles at most a batch per cron', async () => {
    const w = await startedWatcher();
    const targets = Array.from({ length: REPORT_RETRY_BATCH_SIZE + 1 }, (_, i) => hex(0xc000 + i));
    for (const [i, target] of targets.entries()) await seedUnprocessed(minorsReport(target, nowSec() - 900), pastGrace() - i);

    await cron(w);
    expect(nip86.filter(c => c.method === 'banevent')).toHaveLength(REPORT_RETRY_BATCH_SIZE);
    await cron(w);
    expect(nip86.filter(c => c.method === 'banevent')).toHaveLength(REPORT_RETRY_BATCH_SIZE + 1);
  });

  it('stops retrying when the listener is stopped partway through', async () => {
    const w = await startedWatcher();
    const first = hex(0xbc);
    const second = hex(0xbd);
    await seedUnprocessed(minorsReport(first, nowSec() - 900), pastGrace() - 1);
    await seedUnprocessed(minorsReport(second, nowSec() - 900), pastGrace());
    onBan = async (params) => { if (params[0] === first) await w.post('/stop'); };

    await cron(w);
    expect(bansFor(first)).toHaveLength(1);
    expect(bansFor(second)).toHaveLength(0);
  });

  it('keeps a report marked in flight when a second copy of it arrives during its handling', async () => {
    const w = await startedWatcher();
    const target = hex(0xbe);
    const report = minorsReport(target, nowSec());
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    onBan = async () => { await held; };
    relay.pushLive(report);
    await waitFor(() => bansFor(target).length === 1);
    // The second copy is turned away by the claim, and must not clear the
    // first copy's in-flight mark on its way out.
    relay.pushLive(report);
    await new Promise(resolve => setTimeout(resolve, 20));

    const clock = shiftClock((REPORT_PROCESSING_GRACE_SECONDS + 60) * 1000);
    try {
      const outcome = await Promise.race([
        cron(w).then(() => 'returned'),
        new Promise(resolve => setTimeout(() => resolve('waited on the live handling'), 2000)),
      ]);
      expect(outcome).toBe('returned');
      expect(await attempts(report.id)).toBe(0);
    } finally {
      clock.mockRestore();
      release();
    }
    await untilProcessed(report.id);
  });

  it('skips a report the listener is still handling', async () => {
    const w = await startedWatcher();
    const target = hex(0xba);
    const report = minorsReport(target, nowSec());
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    onBan = async () => { await held; };
    relay.pushLive(report);
    await waitFor(() => bansFor(target).length === 1);

    // The live handling is still in its ban; past the grace period the cron
    // finds the report unstamped, but its handler is still running, so the
    // cron skips it rather than queue up behind the live handling.
    const clock = shiftClock((REPORT_PROCESSING_GRACE_SECONDS + 60) * 1000);
    try {
      const outcome = await Promise.race([
        cron(w).then(() => 'returned'),
        new Promise(resolve => setTimeout(() => resolve('waited on the live handling'), 2000)),
      ]);
      expect(outcome).toBe('returned');
      // Skipped before its try was counted.
      expect(await attempts(report.id)).toBe(0);
    } finally {
      clock.mockRestore();
      release();
    }
    await untilProcessed(report.id);
    expect(bansFor(target)).toHaveLength(1);
  });

  it('does not run a report alongside a live copy that arrives while the retry is counting its try', async () => {
    const count = countHeldDb();
    // A fresh instance (as after a restart): nothing is claimed in memory.
    const w = await startedWatcher({ DB: count.db });
    const target = hex(0xbf);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    let releaseBan!: () => void;
    const banHeld = new Promise<void>((resolve) => { releaseBan = resolve; });
    onBan = async () => { await banHeld; };

    const pass = cron(w);
    try {
      await waitFor(() => count.started);
      // A copy of the same report arrives live (a republish, say) and is in its ban.
      relay.pushLive(report);
      await waitFor(() => bansFor(target).length === 1);
      count.release();
      const outcome = await Promise.race([
        pass.then(() => 'returned'),
        new Promise(resolve => setTimeout(() => resolve('ran alongside the live handling'), 2000)),
      ]);
      expect(outcome).toBe('returned');
      expect(bansFor(target)).toHaveLength(1);
    } finally {
      count.release();
      releaseBan();
      await pass;
    }
    await untilProcessed(report.id);
  });

  // The retry's count write waits until the test lets it go: before it
  // reaches D1, or with afterWrite, after it has landed.
  function countHeldDb({ afterWrite = false } = {}) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const state = { started: false, release, db: DB as D1Database };
    state.db = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.startsWith('UPDATE report_arrivals SET retry_attempts = retry_attempts + 1')) return statement;
            return {
              bind: (...values: unknown[]) => ({
                first: async () => {
                  const result = afterWrite ? await statement.bind(...values).first() : undefined;
                  state.started = true;
                  await held;
                  return afterWrite ? result : statement.bind(...values).first();
                },
              }),
            };
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return state;
  }
  // Until no handler for this report is running in the listener. The live
  // handler clears its in-flight mark after its stamp, which a test can see in
  // D1 first, so polling the stamp alone leaves the mark to timing.
  async function untilHandlerLeft(w: Awaited<ReturnType<typeof newWatcher>>, id: string) {
    const inFlight = (w.watcher as unknown as { inFlightReportIds: Map<string, number> }).inFlightReportIds;
    await waitFor(() => !inFlight.has(id));
  }
  // console.log is already spied (and silenced) for every test; start this count from zero.
  const freshLogs = () => {
    const logs = vi.spyOn(console, 'log');
    logs.mockClear();
    return logs;
  };
  const retryRuns = (logs: ReturnType<typeof freshLogs>) =>
    logs.mock.calls.filter((call: unknown[]) => call[0] === '[ReportWatcher] Processing a report that was recorded but never processed').length;

  it('does not run a report that a live copy finished while the retry was counting its try', async () => {
    const count = countHeldDb();
    // A fresh instance (as after a restart): nothing is claimed in memory.
    const w = await startedWatcher({ DB: count.db });
    const target = hex(0xc0);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    const logs = freshLogs();

    const pass = cron(w);
    try {
      await waitFor(() => count.started);
      // A copy of the same report arrives live and is handled to the end.
      relay.pushLive(report);
      await untilProcessed(report.id);
      // The live handler has left (its in-flight mark is cleared) before the count lands.
      await untilHandlerLeft(w, report.id);
    } finally {
      count.release();
      await pass;
    }
    expect(retryRuns(logs)).toBe(0);
    expect(await attempts(report.id)).toBe(0);
    expect(bansFor(target)).toHaveLength(1);
  });

  it('does not run a report once the listener is stopped while the retry is counting its try', async () => {
    const count = countHeldDb();
    const w = await startedWatcher({ DB: count.db });
    const target = hex(0xc1);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());

    const pass = cron(w);
    try {
      await waitFor(() => count.started);
      await w.post('/stop');
    } finally {
      count.release();
      await pass;
    }
    expect(bansFor(target)).toHaveLength(0);
    expect(await processedAt(report.id)).toBeNull();
    // The try never ran, so it is given back and does not count toward giving up.
    expect(await attempts(report.id)).toBe(0);

    // Nor does the claim it took stay: a live copy after the next start is handled.
    await w.post('/start');
    await settle(w.pending);
    relay.pushLive(report);
    await untilProcessed(report.id);
    expect(bansFor(target)).toHaveLength(1);
  });

  it('does not run a report that a live copy claimed and finished after the retry counted its try', async () => {
    const count = countHeldDb({ afterWrite: true });
    // A fresh instance (as after a restart): nothing is claimed in memory.
    const w = await startedWatcher({ DB: count.db });
    const target = hex(0xc6);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    // The live ban fails, so no hide is on record for a second run to find.
    onBan = async () => { throw new Error('relay rejected the ban'); };
    const logs = freshLogs();

    const pass = cron(w);
    try {
      // The retry's count has landed; a live copy now claims the report and
      // is handled to the end before the retry goes on.
      await waitFor(() => count.started);
      relay.pushLive(report);
      await untilProcessed(report.id);
      await untilHandlerLeft(w, report.id);
    } finally {
      count.release();
      await pass;
    }
    // The recorded rejection alone would stop a second ban, so check the
    // retry did not run the handler at all.
    expect(retryRuns(logs)).toBe(0);
    expect(bansFor(target)).toHaveLength(1);
  });

  it('runs a report again in the same instance when its own earlier try died partway', async () => {
    // The retry's first try cannot record the report, so its handler throws
    // before any side effect; the next try, past the backoff, runs it.
    let recordFails = false;
    const recordFailsOnce = new Proxy(DB, {
      get(target, prop) {
        if (prop === 'batch') {
          return async (statements: D1PreparedStatement[]) => {
            if (recordFails) {
              recordFails = false;
              throw new Error('D1 unavailable');
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const w = await startedWatcher({ DB: recordFailsOnce });
    const target = hex(0xc7);
    const report = minorsReport(target, nowSec() - 900);
    await seedUnprocessed(report, pastGrace());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    recordFails = true;
    await cron(w);
    expect(await attempts(report.id)).toBe(1);
    expect(bansFor(target)).toHaveLength(0);

    const clock = shiftClock((REPORT_RETRY_BACKOFF_SECONDS + 60) * 1000);
    try {
      await cron(w);
    } finally {
      clock.mockRestore();
      errors.mockRestore();
    }
    expect(bansFor(target)).toHaveLength(1);
    expect(await processedAt(report.id)).toEqual(expect.any(Number));
  });
});
