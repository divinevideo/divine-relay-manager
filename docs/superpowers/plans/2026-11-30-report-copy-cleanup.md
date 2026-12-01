# Report Copy Cleanup (Light) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Once a day, look up stored report copies by exact id on the relay; stamp the ones still served, mark the absent ones by why (reporter banned, suspended, or unknown), and erase unknown ones after 30 days with no confirmed sighting.

**Architecture:** A pure planner (`planChunk`) decides seen / mark / erase for one relay chunk from plain inputs. A D1 runner walks live rows in `rowid` order from a stored cursor (a weekly rotation, wrapping at the end), looks each chunk up through an injected `CleanupIo`, and writes each chunk's plan in one `db.batch`. It reads both NIP-86 lists before the first lookup and again before any erasure. A small live IO module wires `queryRelay` and `callNip86Rpc`. The five-minute cron calls it after the timed-suspension tick and before catch-up, gated to once per 24 hours by an atomic meta claim.

**Tech Stack:** Cloudflare Workers, D1, nostr-tools `verifyEvent`, Vitest (unit) and Miniflare D1 (`*.d1.test.ts`).

**Spec:** `docs/superpowers/specs/2026-11-30-report-copy-cleanup-design.md` (parent: `docs/superpowers/specs/2026-11-24-report-index-design.md`).

## Global Constraints

> The task bodies below record the original implementation plan. The constraints here and the design spec describe the current weekly rotation, first-miss guard and fresh list checks before erasure.

- Gate key: `report_index_meta` key `cleanup_last_attempt_at`, stamped before the run, once per 24 hours.
- Rows checked: `erased_at IS NULL`, walked in `rowid` order starting after the cursor in `report_index_meta` key `cleanup_cursor_rowid` (in `META_KEYS`), wrapping to the start at the end and stopping at the cursor's starting point, so no row is checked twice in a run. Per-run limit `max(REPORT_CLEANUP_MIN_ROWS_PER_RUN (2,500), ceil(live / 7))`, `live` counted at the start of the run (`cleanupRowLimit`). The cursor moves in the same `db.batch` as each confirmed chunk's writes; an unconfirmed chunk or a throw leaves it at the last committed chunk. No ordering by reason or age.
- Lookup filter: `{ ids: [...], kinds: [1984], limit: n }` with `n` = the chunk's id count, chunks of 250, through `queryRelay`. A chunk counts only on `success: true` (EOSE). Returned events are signature-verified and kind-checked.
- Any unconfirmed chunk ends the run with no marks or erasures for that chunk's rows.
- Seen: `last_seen_at = now`, `hidden_reason = NULL`. Erased rows are never restored.
- Lists: read `listbannedpubkeys` and `listsuspendedpubkeys` before the first lookup and after the lookup for any chunk that would erase. Match reporter pubkeys exactly across all lists read so far. If either list becomes unreadable, skip marks and erasures for the rest of the run. Continue stamping seen rows.
- Reasons: `reporter_banned` wins over `reporter_suspended`; otherwise `unknown`.
- Erase only when an earlier check already marked the row `unknown`, the row is still absent after the fresh list checks, and `coalesce(last_seen_at, indexed_at)` is over 30 days old. Set `erased_at = now`, `erased_reason = 'unknown_expired'`, `event_json = NULL` and `reporter_pubkey = ''`. Clear the target lookup columns and delete the row's `report_index_refs`. Index writers skip refs for erased rows. Banned and suspended rows are kept.
- No mass-absence stop, no alert, no relay-cap heuristic. One log line per run, including `unmarked`, `live` and `rotating` (limit below `live`); no report bodies, ids or pubkeys in any log.
- Relay reads: patient timeout (`RELAY_WALK_PAGE_TIMEOUT_MS`, 15 s), no retries.
- D1: at most 100 bound parameters per statement.
- No schema change: every column and the meta table already exist (`worker/src/db.ts:494-512`, migration 0022).
- Repo rules: no em dashes in prose or comments, ABOUTME header lines on new files, implementers stage and the controller commits.

## Decisions (controller rulings 2026-11-30; recorded in the spec's "Calls I made")

- **Chunk size 250, per-run floor 2,500 rows (about 10 point reads until the table passes 17,500 live rows).** The 2026-11-30 baseline against production, with `limit` = ids per chunk, got 248 and 249 events from chunks of 250 and 53 from 53, so the production per-REQ cap is at least 249 (funnelcake default `max_limit` 5,000, `crates/relay/src/config.rs:236`; no `MAX_LIMIT` override in `divine-iac-coreconfig`). No heuristic on returned counts.
- **Weekly rotation (Matt's decision 2026-11-30).** Every live row, kept rows included, is checked about weekly, or daily when there are at most 2,500 live rows. In a healthy rotation, disposal is usually within about 37 days of the last confirmed sighting. The first-miss guard can add another check when the row is already past the age threshold. After healthy checks a false absence has to persist for about 23 days to erase a served report. Two false misses can suffice after a long gap without a confirmed sighting. `rotating` and `live` replace `capped` in the log line.
- **A failed or unreadable list read stops marks and erasures for the rest of the run.** Seen rows are still stamped.
- **Extra log field `unmarked`:** absent rows left unmarked because the lists could not be read.
- **Atomic daily-gate claim** (one upsert with a `WHERE`), so overlapping cron invocations cannot both run.
- **Extra list reads happen only when a chunk could erase a row.** The first read happens only when there is at least one row to check.
- **`unconfirmed_chunks` is 0 or 1,** because the first unconfirmed chunk ends the run.

## Review Focus

1. The relay returns an event we did not ask for, of another kind, with a bad signature, or twice: none of these may count as a sighting, and a duplicate counts once (Task 1 `servedIdsFrom` tests).
2. A list entry in another case, or a non-hex legacy string: it is a readable value that never matches a stored lowercase pubkey, so it neither explains an absence nor makes the list unreadable (Task 1 `parsePubkeyList` and `planChunk` tests).
3. Two cron invocations reaching the gate in the same second: exactly one claims the run (Task 2 claim test).
4. More live rows than the per-run limit: successive runs together check every live row, kept rows included, none twice in a run; the cursor wraps and stops where the run began; an unconfirmed chunk, a throw or a failed batch leaves the cursor at the last committed chunk; erased rows are never selected or counted; the log says `rotating=true` (weekly rotation D1 tests).
5. A cron test double whose `run()` result has no `meta`: the claim must read `meta?.changes` and treat it as not claimed, so existing `scheduled()` tests with mock DBs never reach the relay (Task 3).

---

### Task 1: Pure planner, event and list parsing, log line

**Files:**
- Create: `worker/src/report-cleanup.ts`
- Test: `worker/src/report-cleanup.test.ts`

**Interfaces:**
- Consumes: `HiddenReason` from `worker/src/report-index.ts:9`; `verifyEvent` from `nostr-tools` (as `worker/src/relay-walk.ts:4,57`).
- Produces (all exported from `report-cleanup.ts`):

```ts
export const REPORT_CLEANUP_INTERVAL_SECONDS = 86_400;
export const REPORT_CLEANUP_MAX_ROWS_PER_RUN = 2_500;
export const REPORT_CLEANUP_IDS_PER_CHUNK = 250;      // spec: 250 (baseline-confirmed in production)
export const REPORT_CLEANUP_ERASE_AFTER_SECONDS = 30 * 86_400;

export type AbsentReason = 'reporter_banned' | 'reporter_suspended' | 'unknown';
export interface CleanupRow {
  report_id: string; reporter_pubkey: string; hidden_reason: HiddenReason | null;
  last_seen_at: number | null; indexed_at: number;
}
export interface PubkeyLists { banned: ReadonlySet<string>; suspended: ReadonlySet<string> }
export interface CleanupCounts {
  seen: number; cleared: number; newlyAbsent: number;
  banned: number; suspended: number; unknown: number; unmarked: number; erased: number;
}
export interface CleanupSummary extends CleanupCounts { checked: number; unconfirmedChunks: number; capped: boolean }
export interface ChunkPlan {
  seen: string[];                                            // every served row
  mark: Array<{ reportId: string; reason: AbsentReason }>;   // absent rows whose hidden_reason changes, minus erase rows
  erase: string[];
  counts: CleanupCounts;
}

export function planChunk(rows: readonly CleanupRow[], served: ReadonlySet<string>,
  lists: PubkeyLists | null, nowSec: number): ChunkPlan;
export function servedIdsFrom(events: readonly unknown[], asked: ReadonlySet<string>): Set<string>;
export function parsePubkeyList(result: unknown): Set<string> | null;
export function formatCleanupLog(summary: CleanupSummary): string;
```

Count semantics (the tests pin these): `seen` = served rows; `cleared` = served rows whose `hidden_reason` was not null; `newlyAbsent` = absent rows whose `hidden_reason` was null (counted even when lists are null); `banned`/`suspended`/`unknown` = every absent row by its reason this run (0 when lists are null); `unmarked` = absent rows when lists are null; `erased` = the subset of `unknown` erased.

- [ ] **Step 1: Write the failing tests** in `worker/src/report-cleanup.test.ts`. Build rows with a helper `row(over: Partial<CleanupRow>)` (defaults: lowercase 64-hex id and pubkey, `hidden_reason: null`, `last_seen_at: null`, `indexed_at: NOW - 86_400`). Signed events come from `finalizeEvent` with `generateSecretKey()`.

```ts
describe('planChunk', () => {
  it('stamps served rows and counts cleared only for rows that had a hidden_reason', () => {
    // two served rows, one with hidden_reason 'unknown'
    expect(plan.seen).toEqual([a.report_id, b.report_id]);
    expect(plan.counts).toMatchObject({ seen: 2, cleared: 1 });
    expect(plan.mark).toEqual([]); expect(plan.erase).toEqual([]);
  });
  it('matches the reporter exactly: an uppercase list entry explains nothing', () => {
    // lists.banned = { r.reporter_pubkey.toUpperCase() }, r absent
    expect(plan.mark).toEqual([{ reportId: r.report_id, reason: 'unknown' }]);
  });
  it('banned wins over suspended', () => {
    // reporter on both lists
    expect(plan.mark).toEqual([{ reportId: r.report_id, reason: 'reporter_banned' }]);
    expect(plan.counts).toMatchObject({ banned: 1, suspended: 0 });
  });
  it('marks suspended when only on the suspended list', ...);           // reason 'reporter_suspended'
  it('does not re-mark a row whose reason is unchanged', () => {
    // absent, hidden_reason 'reporter_banned', still banned
    expect(plan.mark).toEqual([]); expect(plan.counts).toMatchObject({ banned: 1, newlyAbsent: 0 });
  });
  it('erases unknown only when over 30 days since coalesce(last_seen_at, indexed_at)', () => {
    const at = (indexed_at: number, last_seen_at: number | null) => row({ indexed_at, last_seen_at });
    const exact = at(NOW - REPORT_CLEANUP_ERASE_AFTER_SECONDS, null);        // not erased, marked unknown
    const over = at(NOW - REPORT_CLEANUP_ERASE_AFTER_SECONDS - 1, null);     // erased
    const seenRecently = at(NOW - 90 * 86_400, NOW - 86_400);                // not erased
    expect(plan.erase).toEqual([over.report_id]);
    expect(plan.mark.map(m => m.reportId)).toEqual([exact.report_id, seenRecently.report_id]);
    expect(plan.counts).toMatchObject({ unknown: 3, erased: 1 });
  });
  it('keeps banned and suspended rows past 30 days', ...);              // erase [], mark reasons set
  it('with unreadable lists marks and erases nothing but still stamps seen rows', () => {
    // lists null; one served row, one absent row past 30 days with hidden_reason null
    expect(plan.seen).toEqual([served.report_id]);
    expect(plan.mark).toEqual([]); expect(plan.erase).toEqual([]);
    expect(plan.counts).toMatchObject({ unmarked: 1, newlyAbsent: 1, unknown: 0, erased: 0 });
  });
});

describe('servedIdsFrom', () => {
  it('keeps a verified kind 1984 event whose id was asked for', ...);
  it('drops a bad signature, another kind, an id not asked for, and non-objects', () => {
    // tampered = { ...good, content: 'x' }; kind1 = signed kind 1; stranger = signed 1984 not in asked
    expect(servedIdsFrom([tampered, kind1, stranger, null, 'x'], asked)).toEqual(new Set());
  });
  it('counts a duplicate once', ...);                                   // [good, good] -> Set of 1
});

describe('parsePubkeyList', () => {
  it('accepts { pubkey } objects and bare strings, verbatim (no case folding)', () => {
    expect(parsePubkeyList([{ pubkey: 'AbC' }, 'def', { pubkey: 'legacy-not-hex', reason: 'r' }]))
      .toEqual(new Set(['AbC', 'def', 'legacy-not-hex']));
  });
  it('is unreadable when an entry has no string pubkey', () => {
    expect(parsePubkeyList([{ pubkey: 'a' }, { reason: 'x' }])).toBeNull();
    expect(parsePubkeyList([null])).toBeNull();
  });
  it('is unreadable when the result is not a list', () => { expect(parsePubkeyList({})).toBeNull(); });
});

describe('formatCleanupLog', () => {
  it('prints counts only, in a fixed order', () => {
    expect(formatCleanupLog({ checked: 10, seen: 7, cleared: 1, newlyAbsent: 2, banned: 1, suspended: 0,
      unknown: 2, unmarked: 0, erased: 1, unconfirmedChunks: 0, capped: true })).toBe(
      '[report-cleanup] checked=10 seen=7 cleared=1 newly_absent=2 banned=1 suspended=0 unknown=2 unmarked=0 erased=1 unconfirmed_chunks=0 capped=true');
  });
});
```

- [ ] **Step 2: Run, verify they fail**

Run: `cd worker && npx vitest run src/report-cleanup.test.ts`
Expected: FAIL, cannot resolve `./report-cleanup`.

- [ ] **Step 3: Implement `report-cleanup.ts` (pure part only, no D1 or IO imports)**

`planChunk` iterates `rows` in order, so `seen`, `mark` and `erase` keep row order. For an absent row with lists: reason = banned list has the exact `reporter_pubkey` ? `reporter_banned` : suspended list has it ? `reporter_suspended` : `unknown`; an `unknown` row with `nowSec - (last_seen_at ?? indexed_at) > REPORT_CLEANUP_ERASE_AFTER_SECONDS` goes to `erase` (not `mark`); otherwise it goes to `mark` only when the reason differs from `hidden_reason`. `servedIdsFrom` mirrors `isCandidate` in `relay-walk.ts:51-60` (object, `kind === 1984`, string id, `verifyEvent` inside try/catch) plus membership in `asked`. `parsePubkeyList` mirrors the entry rule in `readPubkeyBan` (`nip86.ts:343-349`) but returns the whole set. Add a file comment on why matching is exact (funnelcake enforces bans and suspensions byte-exact; see `readSuspensionEntry`), and on why chunk size is 250 (the production baseline returned up to 249 events per chunk of 250, so the relay cap is at least that).

- [ ] **Step 4: Run, verify they pass**

Run: `cd worker && npx vitest run src/report-cleanup.test.ts`
Expected: PASS.

- [ ] **Step 5: Mutation-check each guard, one at a time** (`cp src/report-cleanup.ts src/report-cleanup.ts.<agent>.bak`, mutate, run, restore from the copy, delete the backup). Each must turn exactly the named test red: drop `verifyEvent` (bad signature test); drop the kind check (another kind); drop the `asked` check (id not asked for); fold case in matching (exact-match test); swap banned/suspended order (banned wins); `>` to `>=` in the erase test (30-day boundary); erase without the lists-null check (unreadable lists test); count `cleared` for every served row (cleared test).

- [ ] **Step 6: Stage** `worker/src/report-cleanup.ts worker/src/report-cleanup.test.ts`. Controller commit subject: `feat(reports): plan the daily cleanup of stored report copies`.

---

### Task 2: D1 runner and the daily gate

**Files:**
- Modify: `worker/src/report-index.ts:186-190` (add `'cleanup_last_attempt_at'` to `META_KEYS`)
- Modify: `worker/src/report-cleanup.ts` (append the runner)
- Test: `worker/test/report-cleanup.d1.test.ts`

**Interfaces:**
- Consumes: Task 1 exports; `metaStatement`-style upsert on `report_index_meta`; `indexReports` (`report-index.ts:142`) in tests.
- Produces:

```ts
export interface CleanupIo {
  lookup(ids: readonly string[]): Promise<{ confirmed: boolean; events: readonly unknown[] }>;
  readLists(): Promise<PubkeyLists | null>;
}
export async function claimCleanupRun(db: D1Database, nowSec: number): Promise<boolean>;
export async function runReportCleanup(db: D1Database, io: CleanupIo, nowSec: number,
  opts?: { maxRows?: number; idsPerChunk?: number }): Promise<CleanupSummary>;
export async function maybeRunReportCleanup(db: D1Database, io: CleanupIo, nowSec: number): Promise<CleanupSummary | null>;
```

Behaviour:
- `claimCleanupRun`: one atomic statement, `INSERT INTO report_index_meta (key, value) VALUES ('cleanup_last_attempt_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE report_index_meta.value <= ?`, bound `(nowSec, nowSec - REPORT_CLEANUP_INTERVAL_SECONDS)`; returns `result.meta?.changes === 1`.
- `runReportCleanup`: `SELECT report_id, reporter_pubkey, hidden_reason, last_seen_at, indexed_at FROM report_index WHERE erased_at IS NULL ORDER BY CASE WHEN hidden_reason IN ('reporter_banned', 'reporter_suspended') THEN 1 ELSE 0 END, coalesce(last_seen_at, indexed_at), report_id LIMIT ?` bound to `maxRows + 1` (`maxRows` default `REPORT_CLEANUP_MAX_ROWS_PER_RUN`); more than `maxRows` rows back sets `capped = true` and the extra row is dropped. No rows: return a zero summary without calling `io`. Otherwise `io.readLists()` once, then per chunk (`idsPerChunk` default `REPORT_CLEANUP_IDS_PER_CHUNK`): `io.lookup(ids)`; not confirmed sets `unconfirmedChunks = 1` and breaks; else `planChunk(rows, servedIdsFrom(events, new Set(ids)), lists, nowSec)`, and that chunk's statements go in one `db.batch` (atomic per chunk; at 250 ids that is well under the 50-statement batch bound). `checked` sums the rows of confirmed chunks.
- Statements, each `... AND erased_at IS NULL` and with at most 98 ids per `IN` list:
  - seen: `UPDATE report_index SET last_seen_at = ?, hidden_reason = NULL WHERE erased_at IS NULL AND report_id IN (...)`
  - mark (grouped by reason): `UPDATE report_index SET hidden_reason = ? WHERE erased_at IS NULL AND report_id IN (...)`
  - erase: `UPDATE report_index SET hidden_reason = 'unknown', erased_at = ?, erased_reason = 'unknown_expired', event_json = NULL, reporter_pubkey = '' WHERE erased_at IS NULL AND report_id IN (...)` followed by `DELETE FROM report_index_refs WHERE report_id IN (...)` for the same ids. The refs delete scans the refs table (its key leads with `ref_type`); erasures are rare (3 of 553 in the baseline), so no new index. Say so in a comment.
- `maybeRunReportCleanup`: `claimCleanupRun` first; false returns null. Then `runReportCleanup`, then `console.log(formatCleanupLog(summary))`, return the summary. A throw after the claim propagates (the claim stands, so the next try is a day later).

- [ ] **Step 1: Write the failing tests** in `worker/test/report-cleanup.d1.test.ts`, Miniflare setup copied from `worker/test/report-index-schema.d1.test.ts:8-24`, `beforeEach` deleting from `report_index`, `report_index_refs`, `report_index_meta`. Helpers: `report(sk, content)` signs a kind 1984 with `['e', <64-hex>]` and `['p', <64-hex>]` tags; `seed(ev, { indexedAt, lastSeenAt?, hiddenReason? })` calls `indexReports(DB, [ev as SignedReport], 'live', indexedAt)` then sets the other columns; `fakeIo({ served, lists, unconfirmedCall?, lookupThrows? })` records each `lookup` call's ids and returns `{ confirmed: callIndex !== unconfirmedCall, events: served.filter(e => ids.includes(e.id)) }`. Default `lists` is empty sets.

```ts
it('stamps a served row and clears its hidden_reason', ...);
  // seeded hidden_reason 'unknown', served -> last_seen_at = NOW, hidden_reason null, summary.cleared 1

it('an unconfirmed chunk changes nothing for its rows and ends the run', async () => {
  // five rows, indexedAt ascending; idsPerChunk 2; rows 3-4 include one unknown row past 30 days
  // lookup call 0 confirmed serving row 1; call 1 unconfirmed but returns row 3's event
  const s = await runReportCleanup(DB, io, NOW, { idsPerChunk: 2 });
  expect(io.calls).toHaveLength(2);                       // row 5's chunk never requested
  // row 1 seen, row 2 marked 'unknown'; rows 3-4: last_seen_at, hidden_reason, erased_at, event_json unchanged
  expect(s).toMatchObject({ checked: 2, seen: 1, unknown: 1, erased: 0, unconfirmedChunks: 1 });
});

it('a failed list read marks and erases nothing but still stamps seen rows', ...);
  // lists null; one served row, one absent row past 30 days -> served stamped; absent row untouched; unmarked 1

it('erases an unknown row past 30 days: clears event_json, reporter_pubkey and its refs only', async () => {
  // old absent row A and a served row B that shares A's 'e' tag value
  // A: erased_at NOW, erased_reason 'unknown_expired', event_json null, reporter_pubkey '', hidden_reason 'unknown'
  // refs: none left for A; B's refs (including the shared value) still present
});

it('keeps a banned reporter row past 30 days, marked reporter_banned', ...);   // lists.banned has the exact pubkey

it('never restores an erased row, even when the relay serves it', async () => {
  // pre-erased row (erased_at set, event_json null) whose event the fake relay serves
  // its id is in no lookup call; row unchanged after the run
});

it('checks the oldest rows first and stops at the cap', async () => {
  // three rows: lastSeenAt 300, indexedAt 100 (null last_seen_at), lastSeenAt 200; maxRows 2
  expect(io.calls.flat()).toEqual([idIndexed100, idSeen200]);
  expect(summary.capped).toBe(true);
});

it('checks erasure-clock rows before kept rows when capped', async () => {
  // kept: 'reporter_banned' lastSeenAt 10, 'reporter_suspended' lastSeenAt 20 (oldest of all);
  // clock: hidden_reason 'unknown' lastSeenAt 300, never-hidden indexedAt 400; maxRows 2
  expect(io.calls.flat()).toEqual([idUnknown300, idNeverHidden400]);
  expect(summary.capped).toBe(true);
});

it('is not capped when live rows fit', ...);                           // maxRows 3, three rows -> capped false

it('claims the daily gate atomically', async () => {
  expect(await claimCleanupRun(DB, NOW)).toBe(true);
  expect(await claimCleanupRun(DB, NOW)).toBe(false);
  expect(await claimCleanupRun(DB, NOW + REPORT_CLEANUP_INTERVAL_SECONDS - 1)).toBe(false);
  expect(await claimCleanupRun(DB, NOW + REPORT_CLEANUP_INTERVAL_SECONDS)).toBe(true);
});

it('stamps the gate before running, so a failed run still waits a day', async () => {
  // one row; io.lookup throws
  await expect(maybeRunReportCleanup(DB, throwingIo, NOW)).rejects.toThrow();
  expect((await readMeta(DB)).cleanup_last_attempt_at).toBe(NOW);
  expect(await maybeRunReportCleanup(DB, okIo, NOW + 86_399)).toBeNull();
  expect(okIo.calls).toHaveLength(0);
  expect(await maybeRunReportCleanup(DB, okIo, NOW + 86_400)).not.toBeNull();
});

it('logs one line per run with counts only', async () => {
  // seed served, banned-absent and unknown-absent rows; spy console.log
  await maybeRunReportCleanup(DB, io, NOW);
  expect(log).toHaveBeenCalledTimes(1);
  const line = String(log.mock.calls[0][0]);
  expect(line).toMatch(/^\[report-cleanup\]( [a-z_]+=\d+)+ capped=(true|false)$/);
  for (const ev of seeded) for (const s of [ev.id, ev.pubkey, ev.content]) expect(line).not.toContain(s);
});
```

- [ ] **Step 2: Run, verify they fail**

Run: `cd worker && npx vitest run --config vitest.d1.config.ts test/report-cleanup.d1.test.ts`
Expected: FAIL, `runReportCleanup` / `claimCleanupRun` not exported. (Fresh worktree: `cd worker && npm ci --legacy-peer-deps` first, or every D1 test dies on missing `miniflare`.)

- [ ] **Step 3: Add the meta key and implement the runner** as specified above.

- [ ] **Step 4: Run, verify they pass**

Run: `cd worker && npx vitest run --config vitest.d1.config.ts test/report-cleanup.d1.test.ts`
Expected: PASS. Also run `cd worker && npm run test:d1`; on macOS a full run can fail ~33 unrelated tests with `EADDRNOTAVAIL` (port exhaustion), which is not a regression; CI Linux runs it clean.

- [ ] **Step 5: Mutation-check one guard at a time** (backup with `cp`, restore from the copy). Each must turn the named test red: drop `erased_at IS NULL` from the select (never restores; the erased id appears in a lookup); drop it from the seen update while keeping the select (no test should go red on its own; note it as belt-and-braces, not a gap); skip the `break` on an unconfirmed chunk (unconfirmed chunk test, call count 3); apply the plan for the unconfirmed chunk (unconfirmed test, rows 3-4 changed); drop the refs delete (erase test); drop `event_json = NULL` (erase test); claim after the run instead of before (gate-before-run test); drop the `WHERE` on the upsert (atomic claim test); `ORDER BY ... DESC` on the timestamp (oldest-first cap test); drop the `CASE` term (erasure-clock-first test); bind `maxRows` instead of `maxRows + 1` (the oldest-first cap test's `capped`; the not-capped test must stay green).

- [ ] **Step 6: Stage** the three files. Controller commit subject: `feat(reports): mark or erase stored report copies the relay stopped serving`.

---

### Task 3: Live IO and the cron wiring

**Files:**
- Create: `worker/src/report-cleanup-io.ts`
- Test: `worker/src/report-cleanup-io.test.ts`
- Modify: `worker/src/index.ts` (imports; scheduled block at ~1166-1182: the tick comment, then the new step after the tick inside `if (env.DB)`)
- Modify: `worker/src/index.test.ts` (~2761-2777 catch-up order test; ~2829 tick test name)

**Interfaces:**
- Consumes: `queryRelay`, `RELAY_WALK_PAGE_TIMEOUT_MS` (`relay-profile.ts:21,115`); `callNip86Rpc`, `Nip86Env` (`nip86.ts:118,24`); `CleanupIo`, `parsePubkeyList`, `maybeRunReportCleanup` from Task 1-2.
- Produces: `export function liveCleanupIo(env: Nip86Env): CleanupIo`.

Behaviour: `lookup(ids)` calls `queryRelay({ ids: [...ids], kinds: [1984], limit: ids.length }, env.RELAY_URL, { timeoutMs: RELAY_WALK_PAGE_TIMEOUT_MS })` once (no retry) and returns `{ confirmed: result.success === true, events: result.events ?? [] }`. `readLists()` reads both lists concurrently with `callNip86Rpc(method, [], env)` (default 15 s bound), each in its own try/catch (it throws on a missing key or unreadable body); a list is `result.success ? parsePubkeyList(result.result) : null`; either null makes the whole answer null. A thrown read logs `console.error('[report-cleanup] list read threw:', err instanceof Error ? err.name : typeof err)`, name only, as `suspended-content.ts:165` does.

- [ ] **Step 1: Write the failing tests.** In `report-cleanup-io.test.ts`, `vi.mock('./relay-profile', async (orig) => ({ ...await orig(), queryRelay: vi.fn() }))` and `vi.mock('./nip86', async (orig) => ({ ...await orig(), callNip86Rpc: vi.fn() }))`.

```ts
it('looks ids up once with kind 1984, limit = ids, and the patient page timeout', async () => {
  await liveCleanupIo(env).lookup([a, b]);
  expect(queryRelay).toHaveBeenCalledTimes(1);
  expect(queryRelay).toHaveBeenCalledWith({ ids: [a, b], kinds: [1984], limit: 2 }, env.RELAY_URL,
    { timeoutMs: RELAY_WALK_PAGE_TIMEOUT_MS });
});
it('an unconfirmed read is not confirmed even with events', async () => {
  vi.mocked(queryRelay).mockResolvedValue({ success: false, events: [ev], error: 'timed out' });
  expect(await liveCleanupIo(env).lookup([ev.id])).toEqual({ confirmed: false, events: [ev] });
});
it('reads both lists and returns them verbatim', ...);    // banned [{pubkey:'AA'}], suspended [{pubkey:'bb'}]
it.each([
  ['a failed read', { success: false, error: 'x' }],
  ['an unreadable entry', { success: true, result: [{ reason: 'no pubkey' }] }],
  ['a non-list result', { success: true, result: {} }],
])('lists are unreadable after %s on either list', ...);   // run once with the bad answer on each method
it('a thrown read makes the lists unreadable and logs no detail', ...);
  // callNip86Rpc rejects new Error('secret detail'); readLists() -> null; console.error args do not contain 'secret detail'
```

In `index.test.ts`, in the restart catch-up describe block (`index.test.ts:2724`): add `import * as reportCleanup from './report-cleanup';`, spy `maybeRunReportCleanup` to push `'cleanup'`, and change the expected order to `['/internal/sexual-quarantine-maintenance', 'tick', 'cleanup', '/internal/report-catchup']`. Add `it('a failing report cleanup does not stop catch-up')` with `mockRejectedValue`, asserting `'POST /internal/report-catchup'` is still in `paths`. Rename `'runs the tick last, after the retention scan has finished'` to `'runs the tick after the retention scan has finished'` (the tick is no longer last).

- [ ] **Step 2: Run, verify they fail**

Run: `cd worker && npx vitest run src/report-cleanup-io.test.ts src/index.test.ts -t "cleanup|catch-up|lists|looks ids"`
Expected: FAIL (module missing; order lacks `'cleanup'`).

- [ ] **Step 3: Implement `report-cleanup-io.ts` and wire the cron.** In `index.ts`, directly after the timed-suspension try/catch and still inside `if (env.DB)`:

```ts
// Once a day, look up stored report copies on the relay and mark or erase the
// ones it stopped serving. Last of the D1 jobs (only restart catch-up follows);
// the gate is claimed before the run, so a failure waits a day. Own try/catch.
try {
  await ensureSchemaOnce(env.DB);
  await maybeRunReportCleanup(env.DB, liveCleanupIo(env), Math.floor(Date.now() / 1000));
} catch (error) {
  console.error('[scheduled] Report copy cleanup failed:', error);
}
```

Change the tick's comment from "Last of the D1 jobs (only restart catch-up follows)" to say only the daily report-copy cleanup and restart catch-up follow it. Update the catch-up comment's list ("age-review deadlines, retention and the suspension tick") to include the cleanup.

- [ ] **Step 4: Run, verify they pass**

Run: `cd worker && npx vitest run src/report-cleanup-io.test.ts src/index.test.ts`
Expected: PASS.

- [ ] **Step 5: Mutation-check one guard at a time:** `confirmed: true` always (unconfirmed test); drop the try/catch on one list read (thrown-read test); treat a failed read as an empty list (failed-read case); move the cleanup after catch-up (order test).

- [ ] **Step 6: Run every gate and read the output** (check each exit code and that no `Errors` line appears):

```bash
cd worker && npm run typecheck && npx vitest run && npm run test:d1
cd .. && npm run typecheck && npx eslint . && npx vitest run --exclude src/App.login-prompt.test.tsx
```

Expected: all exit 0; `test:d1` failures, if any, only the known macOS `EADDRNOTAVAIL` set, with `test/report-cleanup.d1.test.ts` green when run alone.

- [ ] **Step 7: Stage** the four files. Controller commit subject: `feat(reports): run the report copy cleanup once a day from the cron`.

---

## Spec coverage check

| Spec line | Task |
|---|---|
| Daily gate, `cleanup_last_attempt_at`, stamped before the run | 2 (claim, gate tests), 3 (wiring) |
| After other D1 jobs, before catch-up | 3 (order test) |
| Live rows in a weekly rotation, with an atomic cursor per chunk | 2 (rotation tests added after the plan changed) |
| `ids` + kind 1984 lookup, `limit` = ids, chunks of 250, EOSE only, verified and kind-checked | 1 (`servedIdsFrom`), 3 (`lookup`) |
| Unconfirmed chunk: no marks or erasures for its rows | 2 |
| Seen: stamp, clear; erased never restored | 1, 2 |
| Initial lists and fresh reads before erasure, exact match, unreadable entry stops marks and erasures | 1 (parse), 2 (runner), 3 (live IO) |
| Banned wins, suspended, unknown | 1 |
| Erase after a prior `unknown` mark and over 30 days unseen: clear the report, target columns and refs; kept rows stay | 1 (plan), 2 (writes) |
| No mass-absence stop, no alert | nothing built (by design) |
| One counts-only summary, including unconfirmed chunk count, `unmarked`, `live`, and `rotating` | 1 (format), 2 (one summary, no ids) |
| List failure skips further marks and erasures and still stamps seen rows | 1 (planChunk), 2 (D1) |
