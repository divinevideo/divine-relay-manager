# Series Reports, PR 1: one queue item per list, series panel, episode banner

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reports on a Divine list (kind 30000 or 30005) group into one queue item per list address, across every republished version. A 30005 item shows a panel: a series lists its episodes, a plain video list lists all its videos, each with today's per-video actions. A video report that is an episode shows an "Episode N of ..." banner.

**Architecture:** One grouping rule lives in `shared/` (`getGroupTarget`), so the worker feed and the browser queue agree. Handled state reads decisions on the list address. Each report also counts old decisions recorded on its own version id. That merge happens row by row, so a Reopen on the address also cancels them. Actions taken inside a list item record a second decision on the address. The list's videos are read from the relay at view time. Whole-series take-down and age restrict are PR 2. This PR leaves a `seriesActions` slot in the panel for them.

**Tech Stack:** TypeScript, React 18, TanStack Query 5, Vitest, Cloudflare Workers + D1 (Miniflare in D1 tests), @nostrify.

**Spec:** `docs/superpowers/specs/2026-12-13-series-reports-design.md` (approved 2026-12-13). Executors read the spec and this plan.

## Global Constraints

- relay-manager is PUBLIC. No production ids, pubkeys, d tags, titles or moderation outcomes go in code, tests, fixtures, commit messages or PR text. Use synthetic hex (`'a1'.repeat(32)` and similar) and invented d tags.
- AGENTS.md "Integration Contracts": await critical effects, wrap non-critical ones in try/catch and log them, never fire-and-forget, and never duplicate a side-effect call (two targets get two explicit sequential calls).
- No production or staging access of any kind: no relay, API or D1 reads or writes, and no deploys. No `pkill` or `killall`.
- TDD in every task. Write the failing test first and run it to see it fail. Every guard's test must be able to fail: each test below names the production change that would turn it red ("Fails if"). Mutate one guard at a time, and restore from a `cp` backup, never `git checkout`.
- The three false greens (AGENTS.md). Bare `tsc --noEmit` checks nothing, so use root `npm run typecheck`. `cd worker && npx vitest run` skips `*.d1.test.ts`. The worker typecheck is a separate gate: `cd worker && npm run typecheck`. Root `npm run test` runs typecheck, eslint, vitest and a dev build.
- Any task touching D1 runs its D1 files with `cd worker && npx vitest run --config vitest.d1.config.ts <file>`. Run the named files, not the whole D1 suite: the full suite hits port exhaustion (EADDRNOTAVAIL) on macOS.
- `shared/` code has no runtime globals (no `console`, no `process`). `scripts/check-shared-isolation.mjs` enforces this.
- Group key format is `address:<kind>:<lowercase pubkey>:<d>`, exactly `reportTargetKey({ type: 'address', value })`.
- `getReportTarget` (e first, then p) does not change. Zendesk linkage, auto-hide, label and decision lookups about one version, and the pane's `context.target` keep using it.
- A series' episodes are only the list author's own kind-34236 addresses, `34236:<author lowercase>:<d>`, kept in the list's tag order. This is the app's rule (divine-mobile `curated_list.dart` `seriesEpisodes`).
- A plain video list (30005 without the series marker) shows all its videos: every `e` ref and every `a` ref naming kind 34235 or 34236, by any author, in tag order. Each video gets its normal per-video actions. A video by someone other than the list's author is marked `By another creator` (Ruling G).
- Episode marker: an `a` tag with `tag[3] === 'series'` whose value matches `^30005:([0-9a-f]{64}):.+$` (dotAll), where group 1 equals the video author's pubkey, lowercased (divine-mobile `video_event.dart` `_seriesCoordinateFromTags`).
- The series marker is a tag `['series', 'true']` on the version being shown.
- The panel shows at most 100 episodes, then a note giving the count it left out.
- Deploy order when this ships: worker first, then Pages. An old worker's `getHandlingRows` leaves out address rows (`worker/src/resolution-state.ts:49`), so a new frontend on an old worker never sees a series item as handled.
- Setup, once, in a fresh worktree: run `npm ci` at the repo root and `cd worker && npm ci --legacy-peer-deps`. Without miniflare, every D1 test fails.
- Commit messages follow Conventional Commits. They carry no Co-Authored-By and no AI attribution lines.

## Review Focus

1. **A `d` tag with `/`, `?`, `#`, `%` or spaces.** A decision write, the history read and a Reopen must reach the worker with exactly the address that was written. Today the client puts the id raw into `/api/decisions/<id>` (`src/lib/adminApi.ts:1312,1360`), and the worker reads the path without decoding it (`worker/src/index.ts:1030,1035`). Pinned in Task 3 (worker decodes) and Task 5 (client encodes).
2. **A malformed raw report.** A non-array tag, an `a` tag with a bad kind or pubkey, or a missing `tags` must not throw and must not drop the report. It falls back to e/p grouping (spec anti-goal "Losing a report"). `getReportedList` reads `tag[0]` with no guard (`shared/list-report.ts:49-50`). Pinned in Task 1 and Task 4.
3. **Reopen on a series item handled only by an old `event:<version>` decision.** The Reopen must bring its reports back. A merge of finished entries would keep them handled, so the merge is row by row. Pinned in Task 2 and Task 5.
4. **A series by a relay-banned author.** Its reports stay handled, as they are today through the post-author rule (`src/lib/reportResolution.ts:54` currently applies it to event targets only). Pinned in Task 5.
5. **A video the relay does not return, because it is banned or deleted.** The row says it couldn't be loaded, offers no actions, and never shows "not banned". Pinned in Task 9.

---

## File Structure

| File | Responsibility |
|------|----------------|
| `shared/list-report.ts` | Parse a list coordinate (`parseListAddress`), print it canonically (`listAddressValue`). `getReportedList` reuses both. |
| `shared/report-target.ts` | `ReportTarget` gains `'address'`. `VersionTarget` is getReportTarget's narrow type. `getGroupTarget` and `getVersionKey` are new. |
| `shared/handling.ts` | Accepts address rows. Version pairs and `versionedHandling`, the row-level merge of an address with one version. `handlingKeyOf`. |
| `worker/src/resolution-state.ts` | `getHandlingRows` returns address rows. |
| `worker/src/index.ts` | Decision routes accept, validate and decode address targets. |
| `worker/src/reports-needing-attention.ts` | Feed and resolved history group by `getGroupTarget` and read versioned handling. |
| `src/lib/consolidateReports.ts`, `src/lib/reportResolution.ts`, `src/lib/relatedReports.ts`, `src/lib/sensitiveSwitch.ts`, `src/lib/adminApi.ts`, `src/hooks/useAdminApi.ts` | Client grouping and handling, and address-safe decision calls. |
| `src/components/Reports.tsx` | Queue wiring: group target everywhere grouping is meant, row badge, deep link, pane props. |
| `src/lib/seriesDecision.ts` (new) | `recordOnSeries`, the second decision an action inside a list item writes on the address. |
| `src/components/EventActions.tsx`, `src/components/UserActions.tsx`, `src/components/ReportDetail.tsx` | Call `recordOnSeries` when a `seriesAddress` is given. Pane history and Reopen use the address. |
| `src/lib/series.ts` (new) | Pure series rules: marker, episode addresses, episode marker, episode number. |
| `src/hooks/useSeries.ts` (new) | Reads the newest list version and its episodes from the relay. |
| `src/components/SeriesPanel.tsx` (new) | The series or video-list panel, its episode rows and their actions. |
| `src/components/EpisodeBanner.tsx` (new) | "Episode N of ..." with an inline panel, or the quiet fallback line. |

---

### Task 1: List address parsing and the group target

**Files:**
- Modify: `shared/list-report.ts:44-61` (extract the parse from `getReportedList`)
- Modify: `shared/report-target.ts:6-9,28-45` (types, `getGroupTarget`, `getVersionKey`)
- Test: `shared/list-report.test.ts`, `shared/report-target.test.ts`

**Interfaces:**
- Produces:
  - `parseListAddress(coordinate: string): ReportedList | null`, with exactly today's validation: decimal kind 30000 or 30005, 64-hex pubkey in either case, split on the first two colons only
  - `listAddressValue(list: ReportedList): string`, giving `${kind}:${pubkey}:${d}` with the pubkey already lowercase
  - `type ReportTarget = { type: 'event' | 'pubkey' | 'address'; value: string }`
  - `type VersionTarget = { type: 'event' | 'pubkey'; value: string }`, now the return type of `getReportTarget` and `getWrittenReportTarget`
  - `getGroupTarget(event: { tags?: unknown }): ReportTarget | null`
  - `getVersionKey(event: { tags?: unknown }): string | undefined`, giving `reportTargetKey(getReportTarget(event))` only when the group target is an address and getReportTarget is an event, else undefined

- [ ] **Step 1: Write the failing tests**

In `shared/list-report.test.ts`:
```ts
describe('parseListAddress', () => {
  it('parses a series coordinate and lowercases the pubkey', () => {
    expect(parseListAddress(`30005:${'AB'.repeat(32)}:my:show`))
      .toEqual({ kind: 30005, pubkey: 'ab'.repeat(32), d: 'my:show' });
  });
  it.each(['30001:' + 'a'.repeat(64) + ':x', '3e4:' + 'a'.repeat(64) + ':x', '30005:zz:x', '30005'])(
    'rejects %s', c => expect(parseListAddress(c)).toBeNull());
});
it('listAddressValue round-trips a parsed coordinate', () => {
  const c = `30000:${'c'.repeat(64)}:a/b?c#d %e`;
  expect(listAddressValue(parseListAddress(c)!)).toBe(c);
});
```
Fails if `getReportedList`'s validation is not what `parseListAddress` runs, or if the d tag is cut at a third colon.

In `shared/report-target.test.ts`:
```ts
const PK = 'ab'.repeat(32), V1 = 'e1'.repeat(32);
const A = ['a', `30005:${PK.toUpperCase()}:show`];
describe('getGroupTarget', () => {
  it('groups a list report by its canonical address, whatever version e it names', () => {
    expect(getGroupTarget({ tags: [['e', V1], ['p', PK], A] }))
      .toEqual({ type: 'address', value: `30005:${PK}:show` });
  });
  it('groups an address-only report (no e or p) by the address', () => {
    expect(getGroupTarget({ tags: [A] })?.type).toBe('address');
  });
  it('falls back to getReportTarget when the a tag names no list', () => {
    expect(getGroupTarget({ tags: [['e', V1], ['a', `34236:${PK}:vid`]] })).toEqual({ type: 'event', value: V1 });
  });
  it('does not throw on non-array tags and still falls back', () => {
    expect(getGroupTarget({ tags: [null, 'x', ['e', V1], A.slice(0, 1)] as unknown })).toEqual({ type: 'event', value: V1 });
  });
  it('is null for a report with no tags array', () => expect(getGroupTarget({})).toBeNull());
});
describe('getVersionKey', () => {
  it('names the version for an address group with an e tag', () => {
    expect(getVersionKey({ tags: [['e', V1.toUpperCase()], A] })).toBe(`event:${V1}`);
  });
  it('is undefined for an address group with only p, and for a plain event report', () => {
    expect(getVersionKey({ tags: [['p', PK], A] })).toBeUndefined();
    expect(getVersionKey({ tags: [['e', V1]] })).toBeUndefined();
  });
});
```
Each test fails under one change:
- The address test fails if the pubkey is not lowercased.
- The fallback test fails if a non-list `a` tag groups.
- The non-array test fails if `getGroupTarget` hands raw tags to `getReportedList` unguarded (it throws).
- The `getVersionKey` tests fail if p-only reports get a version key.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run shared/list-report.test.ts shared/report-target.test.ts`
Expected: FAIL. `parseListAddress`, `listAddressValue`, `getGroupTarget` and `getVersionKey` are not exported.

- [ ] **Step 3: Implement**

- `parseListAddress` is the body of the current loop in `getReportedList`, `shared/list-report.ts:50-58`. `getReportedList` now calls it for each `a` tag whose `tag[1]` is a string.
- `getGroupTarget` filters `tags` to arrays first, then calls `getReportedList({ tags })`. If that finds a list, it returns `{ type: 'address', value: listAddressValue(list) }`. Otherwise it returns `getReportTarget(event)`.
- Change the return type of `getReportTarget` and `getWrittenReportTarget` to `VersionTarget`.
- Update the ABOUTME and the comment above `getReportTarget`: grouping now uses `getGroupTarget`, and `getReportTarget` names one version.

- [ ] **Step 4: Run tests and typechecks**

Run: `npx vitest run shared/ && npm run typecheck && (cd worker && npm run typecheck)`
Expected: PASS. Widening `ReportTarget` is meant to make tsc flag places that assumed `'event' | 'pubkey'`. If any appear here, fix them only where a `VersionTarget` was always meant: Zendesk linkage, `report-index.ts` row writes, `useReportContext`. Group-target call sites are Tasks 4, 6 and 7.

- [ ] **Step 5: Commit**

```bash
git add shared/list-report.ts shared/list-report.test.ts shared/report-target.ts shared/report-target.test.ts
git commit -m "feat(shared): group list reports by their address"
```

---

### Task 2: Address handling and the version merge

**Files:**
- Modify: `shared/handling.ts:14-21` (`HandlingRow` doc), `:65-131` (`handlingByTarget`; the filter at `:79`)
- Test: `shared/handling.test.ts`

**Interfaces:**
- Consumes: `getGroupTarget`, `getVersionKey`, `reportTargetKey` (Task 1)
- Produces:
  - `interface VersionPair { groupKey: string; versionKey: string }`
  - `versionPairOf(report: { tags?: unknown }): VersionPair | null`, built from getGroupTarget's key and `getVersionKey`
  - `versionPairsOf(reports: readonly { tags?: unknown }[]): VersionPair[]`, deduplicated
  - `versionedHandlingKey(pair: VersionPair): string`, which is `JSON.stringify([pair.groupKey, pair.versionKey])`. It is collision-free and never equal to a `type:value` key.
  - `versionedHandling(rows: readonly HandlingRow[], labels: readonly HandlingLabel[], pairs: Iterable<VersionPair>): Map<string, HandlingEntry>`, keyed by `versionedHandlingKey`
  - `handlingKeyOf(report: { tags?: unknown }): string | null`, which is the versioned key when the report has a pair, else the group key, else null
- `handlingByTarget` keeps its signature and now also keys `address:` rows.

- [ ] **Step 1: Write the failing tests**

```ts
const ADDR = `30005:${'ab'.repeat(32)}:show`, AKEY = `address:${ADDR}`;
const V1 = 'e1'.repeat(32), V2 = 'e2'.repeat(32);
const arow = (action: string, at: number) => row(action, at, { target_type: 'address', target_id: ADDR });
const vrow = (id: string, action: string, at: number) => row(action, at, { target_id: id });
const pair = (v: string) => ({ groupKey: AKEY, versionKey: `event:${v}` });

it('handlingByTarget keys a decision on a list address', () => {
  expect(handlingByTarget([arow('reviewed', 100)], []).get(AKEY)?.handledAt).toBe(100);
});
describe('versionedHandling', () => {
  it("counts the address's decisions and the version's own, newest wins", () => {
    const m = versionedHandling([vrow(V1, 'ban_event', 100), arow('reviewed', 150)], [], [pair(V1)]);
    expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBe(150);
  });
  it("does not count another version's decision", () => {
    const m = versionedHandling([vrow(V1, 'ban_event', 100)], [], [pair(V2)]);
    expect(m.get(versionedHandlingKey(pair(V2)))).toBeUndefined();
  });
  it("lets a reopen on the address cancel an older decision on the version", () => {
    const m = versionedHandling([vrow(V1, 'ban_event', 100), arow(REOPENED_ACTION, 200)], [], [pair(V1)]);
    expect(m.get(versionedHandlingKey(pair(V1)))).toBeUndefined();
  });
  it("counts a resolution label on the version", () => {
    const m = versionedHandling([], [{ type: 'event', value: V1, at: 120 }], [pair(V1)]);
    expect(m.get(versionedHandlingKey(pair(V1)))?.handledAt).toBe(120);
  });
});
it('handlingKeyOf picks the versioned key, the address key, or the event key', () => {
  const a = ['a', ADDR];
  expect(handlingKeyOf({ tags: [['e', V1], a] })).toBe(versionedHandlingKey(pair(V1)));
  expect(handlingKeyOf({ tags: [a] })).toBe(AKEY);
  expect(handlingKeyOf({ tags: [['e', V1]] })).toBe(`event:${V1}`);
});
```
Each test fails under one change:
- The `handlingByTarget` test fails if the filter at `shared/handling.ts:79` still drops `'address'`.
- The other-version test fails if the version merge goes group-wide.
- The reopen test fails if finished entries are merged instead of rows.
- The label test fails if labels are left out of the pair slots.
- The `handlingKeyOf` test fails if it ignores the version.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run shared/handling.test.ts`
Expected: FAIL. The new exports are missing, and the address row is dropped.

- [ ] **Step 3: Implement**

1. Pull the per-slot entry computation (`shared/handling.ts:103-129`) out into a private `entryOf(p: Pending): HandlingEntry | null`.
2. `handlingByTarget`: accept `row.target_type === 'address'` alongside event and pubkey.
3. `versionedHandling`: index the pairs by group key and by version key. Make one pass over `rows`, in written order, then one over `labels`. Each row or label whose key is a group key or a version key in some pair goes into that pair's `Pending` slot. Then run `entryOf` per slot. Labels stay e/p only; an address never carries a label.
4. Update the module comment. Say why the merge is by row: a reopen on either key cancels what came before it on both. Say why it is per report: each report counts only its own version, which reproduces the handled state it had when it was its own item. The worker's resolved-history page also sees only one page of reports.

- [ ] **Step 4: Run tests**

Run: `npx vitest run shared/handling.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add shared/handling.ts shared/handling.test.ts
git commit -m "feat(shared): count list-address decisions and each report's own version"
```

---

### Task 3: Worker decision routes take address targets

**Files:**
- Modify: `worker/src/resolution-state.ts:23-31,49` (`target_type IN ('event', 'pubkey', 'address')`)
- Modify: `worker/src/index.ts:1029-1049` (decode the path id, accept `targetType=address`), `:2694-2770` (`handleLogDecision`: validate and canonicalize an address), `:2987-2992` (`handleReopenTarget` type)
- Test: `worker/src/index.test.ts` (inside the existing `describe('DELETE /api/decisions/:id records a reopen (#324)')` at `:4011`, and a new sibling describe for POST and GET), `worker/test/resolution-state.d1.test.ts`

**Interfaces:**
- Consumes: `parseListAddress` and `listAddressValue` (Task 1)
- Produces:
  - `POST /api/decisions` with `targetType: 'address'` stores `listAddressValue(parseListAddress(targetId))` and answers 400 when the id does not parse
  - `GET` and `DELETE /api/decisions/<encodeURIComponent(id)>` decode the id
  - `DELETE` with `?targetType=address` writes one `reopened` row of type address
  - `/api/resolution-state` `handling_rows` include address rows

- [ ] **Step 1: Write the failing tests**

In `worker/src/index.test.ts`, following the file's existing D1-mock style for these routes:
- `it('records a reopen on a list address whose d tag needs encoding')`: DELETE `/api/decisions/${encodeURIComponent(`30005:${PK}:a/b?c#d %e`)}?targetType=address`. Assert the insert was bound with `('address', '30005:<pk>:a/b?c#d %e', 'reopened', ...)`. Fails if the route stops decoding, or if `'address'` falls into the both-types path (`index.ts:1043`).
- `it('stores an address decision canonically')`: POST `{ targetType: 'address', targetId: `30005:${PK.toUpperCase()}:show`, action: 'reviewed' }`. Assert the bound target id is `30005:<lowercase pk>:show`. Fails if the id is stored as written.
- `it('refuses an address that is not a list coordinate')`: POST `targetId: '1:abc:x'`, expect 400 and no insert. Fails if the validation is removed.
- `it('reads the decision history of an encoded address')`: GET with an encoded id. Assert `readDecisionsWithMessages` was asked for the decoded id. Fails if GET skips the decode.
- `it('answers 400 for a malformed percent-encoding')`: DELETE `/api/decisions/%E0%A4%A?targetType=address`. Fails if `decodeURIComponent` is not guarded.

In `worker/test/resolution-state.d1.test.ts`:
- `it('sends a handling row recorded on a list address')`: insert a decision row with `target_type='address'`. Expect it in `getHandlingRows`. Fails if `resolution-state.ts:49` keeps the two-type filter.

- [ ] **Step 2: Run to verify failure**

Run: `cd worker && npx vitest run src/index.test.ts -t "address" && npx vitest run --config vitest.d1.config.ts test/resolution-state.d1.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- Decode `rawId` for GET and DELETE with `decodeURIComponent`. Answer 400 `{ success: false, error: 'Invalid target id' }` on a `URIError`. A hex id has no `%`, so decoding leaves it unchanged.
- `targetType` union: `'event' | 'pubkey' | 'address'`.
- In `handleLogDecision`, handle `body.targetType === 'address'` before the hex canonicalization: parse it or answer 400. The rest of the route is unchanged, and `markHumanReviewed` runs as it does for any non-event type.

- [ ] **Step 4: Run tests and the worker typecheck**

Run: `cd worker && npx vitest run src/index.test.ts && npx vitest run --config vitest.d1.config.ts test/resolution-state.d1.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add worker/src/index.ts worker/src/index.test.ts worker/src/resolution-state.ts worker/test/resolution-state.d1.test.ts
git commit -m "feat(worker): record, read and reopen decisions on a list address"
```

---

### Task 4: Worker feed and resolved history group by address

**Files:**
- Modify: `worker/src/reports-needing-attention.ts:35-46` (`statusOf`), `:69-109` (`selectReportsNeedingAttention`), `:128-167` (`ResolutionKeys`, `readResolutionKeys`), `:229-231`, `:357-362`
- Test: `worker/src/reports-needing-attention.test.ts`, `worker/test/reports-needing-attention.d1.test.ts`

**Interfaces:**
- Consumes: `getGroupTarget`, `reportTargetKey` (Task 1). `versionedHandling`, `versionPairsOf` and `handlingKeyOf` (Task 2).
- Produces:
  - `ResolutionKeys` gains `handlingRows: HandlingRow[]` and `labelTargets: HandlingLabel[]`
  - `handlingFor(keys: ResolutionKeys, reports: readonly RelayReport[]): Map<string, HandlingEntry>`, which is `keys.handling` plus `versionedHandling(keys.handlingRows, keys.labelTargets, versionPairsOf(reports))`, returned as one new map
  - `selectReportsNeedingAttention` keys targets, `handledBefore` and `pendingReview` by the group key. It reads status at `handlingKeyOf(report)` in the map from `handlingFor`.

- [ ] **Step 1: Write the failing tests**

Unit tests (`worker/src/reports-needing-attention.test.ts`), new `describe('list reports (series)')`:
```ts
const ADDR = `30005:${'ab'.repeat(32)}:show`;
const r = (id: string, created_at: number, v: string) => ({ id, created_at, tags: [['e', v], ['p', 'ab'.repeat(32)], ['a', ADDR]] });
it('counts reports on two versions as one target', () => {
  const out = selectReportsNeedingAttention([r('1'.repeat(64), 10, V1), r('2'.repeat(64), 20, V2)], new Map(), new Set());
  expect(out.counts.targets).toBe(1);
});
it('drops both versions once the address is handled after them', () => {
  const keys = keysFrom([{ target_type: 'address', target_id: ADDR, action: 'reviewed', at: 100 }]);
  const reports = [r('1'.repeat(64), 10, V1), r('2'.repeat(64), 20, V2)];
  expect(selectReportsNeedingAttention(reports, handlingFor(keys, reports), new Set()).events).toEqual([]);
});
it("drops only the report whose own version an old decision handled", () => {
  const keys = keysFrom([{ target_type: 'event', target_id: V1, action: 'ban_event', at: 100 }]);
  const reports = [r('1'.repeat(64), 10, V1), r('2'.repeat(64), 20, V2)];
  expect(selectReportsNeedingAttention(reports, handlingFor(keys, reports), new Set()).events.map(e => e.id)).toEqual(['2'.repeat(64)]);
});
it('lists the address as handled before when a report arrives after the handling', () => { /* address decision at 100, report at 150 */ });
it('keeps a report whose tags are malformed', () => {
  const bad = { id: '3'.repeat(64), created_at: 5, tags: [null, ['a'], ['e', V1]] as unknown as string[][] };
  expect(selectReportsNeedingAttention([bad], new Map(), new Set()).events).toHaveLength(1);
});
```
`keysFrom(rows)` is a test helper. It builds `ResolutionKeys` with `handling: handlingByTarget(rows, [])`, `handlingRows: rows`, `labelTargets: []`, `pendingReview: new Set()` and `labelsTruncated: false`.

Each test fails under one change:
- The one-target test fails if the feed keeps `getReportTarget`.
- The address-drop test fails if status is read at the event key.
- The own-version test fails if pairs go group-wide, or if `handlingFor` is skipped.
- The malformed test fails if a throw escapes.

D1 test (`worker/test/reports-needing-attention.d1.test.ts`), in the `#324` describe:
- `it('puts a series report in exactly one of the feed and resolved history after an address decision')`. Seed two versions' reports and one address decision. Assert the needs-attention events and the resolved page events are disjoint and together cover both reports. This is the complement invariant (`:22-33`). Fails if `getResolvedReportsPage` skips `handlingFor`.

- [ ] **Step 2: Run to verify failure**

Run: `cd worker && npx vitest run src/reports-needing-attention.test.ts && npx vitest run --config vitest.d1.config.ts test/reports-needing-attention.d1.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- `readResolutionKeys` also returns the raw `handlingRows` and `labels.targets`.
- `getReportsNeedingAttention` passes `handlingFor(keys, reports.events)` to `selectReportsNeedingAttention` and to `handledBeforeByLastAction`.
- `getResolvedReportsPage` filters with `handlingFor(keys, page)`.
- `statusOf(report, handling, arrivals)` reads `handling.get(handlingKeyOf(report) ?? '')`.
- Update the module comments: targets are group targets, and the log line counts group targets.

- [ ] **Step 4: Run tests**

Run: `cd worker && npx vitest run && npx vitest run --config vitest.d1.config.ts test/reports-needing-attention.d1.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add worker/src/reports-needing-attention.ts worker/src/reports-needing-attention.test.ts worker/test/reports-needing-attention.d1.test.ts
git commit -m "feat(worker): one feed target per list address"
```

---

### Task 5: Client grouping and handled state

**Files:**
- Modify: `src/lib/consolidateReports.ts:28,97-104` (`getGroupTarget`)
- Modify: `src/lib/reportResolution.ts`:
  - `:18-25` (`ResolvableReport.target: ReportTarget`)
  - `:50-57` (`bannedAuthor`: every type except `'pubkey'`)
  - `:78-81` (`DatedReport.handlingKey?: string`)
  - `:260-269` (`reportHandling`: its own entry comes from `report.handlingKey ?? reportTargetKey(target)`, and an address target counts as not banned)
  - `:303-317` (`consolidatedHandling`: the report type gains `tags?: unknown`, and each report passes `handlingKey: handlingKeyOf(report) ?? undefined`)
  - `:356-372` (`datedHandling`: `logged` accepts `'address'`)
  - `:376-392` (`queueResolution` takes `versioned?: ReadonlyMap<string, HandlingEntry>` and merges it into `handling`)
- Modify: `src/lib/sensitiveSwitch.ts:112-131` (pass `handlingKey`), `src/lib/relatedReports.ts:22-37` (group keys)
- Modify: `src/lib/adminApi.ts:1252,1264-1272,1309-1316,1351-1366` and `src/hooks/useAdminApi.ts:146-147,169-170`: `'address'` in the target types, and `encodeURIComponent(targetId)` in the two paths
- Test: `src/lib/consolidateReports.test.ts`, `src/lib/reportResolution.test.ts`, `src/lib/sensitiveSwitch.test.ts`, `src/lib/adminApi.test.ts`, and a new `src/lib/relatedReports.test.ts` (none exists)

**Interfaces:**
- Consumes: Tasks 1 and 2
- Produces:
  - `ConsolidatedReport.target` may be `{ type: 'address' }`
  - `queueResolution({ ..., versioned })`
  - `reportHandling` reads `DatedReport.handlingKey`
  - `deleteDecisions(apiUrl, targetId, targetType?: 'event' | 'pubkey' | 'address', opts?)`

- [ ] **Step 1: Write the failing tests**

- `consolidateReports.test.ts`: `it('puts reports on two versions of one list in one group keyed by the address')`. Expect `target` to be the address and two reports in the group. Fails if line 28 keeps `getReportTarget`.
- `reportResolution.test.ts`. Build each context with `queueResolution({ dated: datedHandling(rows, []), versioned: versionedHandling(rows, [], versionPairsOf(reports)), ... })`.
  - `it('a series group is handled by an address decision after all its reports')`. Fails if `handlingKey` is ignored.
  - `it("an old decision on one version answers only that version's report")`. Expect the group verdict `'new'`, with the V1 report handled. Fails if pairs go group-wide.
  - `it("Reopen on the address brings back a report an old version decision handled")`. Fails if the merge isn't row by row (Review Focus 3).
  - `it('a series by a relay-banned author stays handled')`. Use `authorPubkey` set and the author in `bannedPubkeys`. Fails if `bannedAuthor` keeps `target.type !== 'event'` (Review Focus 4).
  - `it('a relay ban on a series version does not handle the address group')`. Fails if `banned` reads `bannedEvents` for an address value.
- `sensitiveSwitch.test.ts`: `it('an address group with a CSAM-signal report no one answered is a member, and leaves once the address is handled')`. Fails if `unansweredReports` drops `handlingKey`.
- `relatedReports.test.ts`:
  - `it("leaves out the open series item's own reports on every version")`. Fails if the split compares `getReportTarget` keys.
  - `it("lists another list's reports under the account's events")`.
- `adminApi.test.ts`: `it('encodes an address in the decisions path')`. Expect the fetch URL to contain `encodeURIComponent(addr)` and `?targetType=address`. Fails if the raw id goes into the path (Review Focus 1).

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/lib/consolidateReports.test.ts src/lib/reportResolution.test.ts src/lib/sensitiveSwitch.test.ts src/lib/relatedReports.test.ts src/lib/adminApi.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the signatures above. In `reportHandling`, the author fallback stays keyed `pubkey:<author>`.

- [ ] **Step 4: Run tests, typecheck and lint**

Run: `npx vitest run src/lib && npm run typecheck && npx eslint src/lib src/hooks/useAdminApi.ts`
Expected: PASS. `Reports.tsx` type errors are expected and belong to Task 6. If typecheck fails only there, note it and go on to Task 6 before committing both. Otherwise commit now.

- [ ] **Step 5: Commit**

```bash
git add src/lib src/hooks/useAdminApi.ts
git commit -m "feat(queue): group and resolve reports by list address"
```

---

### Task 6: Queue wiring in `Reports.tsx`

**Files:**
- Modify: `src/components/Reports.tsx`. Every call that keys grouping, handled state, the switch or a row switches to `getGroupTarget`:
  - `:434` (row badge target), `:550` (`selectedTarget`), `:1410`, `:1429-1430` (read `handlingKeyOf(selectedReport)`), `:1448`, `:1464`, `:1489`, `:1496`, `:1516`, `:1598`, `:1706`, `:1776`, `:1793`, `:2261`
- These stay version-level on purpose: the deep-link lookup's `reportsMatchingTarget` (`:1918`) and `getWrittenReportTarget` (`:1947`).
- Further changes:
  - `:126-131` (`TargetTypeFilter`: address groups pass the `'event'` filter)
  - `:204` (`TargetId` takes `'address'` and shows `nip19.naddrEncode`)
  - `:388`, `:470` (the badge shows `LIST_KIND_LABEL[kind]` for an address)
  - `:913-922` (a `versioned` memo over `versionPairsOf([...reports, ...history pages])`, passed into `queueResolution`)
  - `:1845-1848` (`inBulk` also matches an address group that holds a report whose `getReportTarget` is the linked event)
  - `:1946-1960` (`targetedHistory.target = getGroupTarget(latest)`, and `exact: false` when that is an address, because a read by e never covers every version)
  - `:2214-2225` (new ReportDetail props: `groupTarget`, `seriesItems`, `onOpenReport`)
- Test: create `src/components/Reports.series.test.tsx`, modeled on the `Reports.needs-attention.test.tsx` harness (`stubWorker`, mocked `ReportDetail`)

**Interfaces:**
- Consumes: Task 5
- Produces these ReportDetail props, which Tasks 8 and 11 consume:
  - `groupTarget?: ReportTarget | null`
  - `seriesItems?: ReadonlyMap<string, NostrEvent>`, mapping an address value to the report its queue row opens (`opensOf`), for every address group in `allConsolidated`
  - `onOpenReport?: (report: NostrEvent) => void`, which is `handleSelectReport`

- [ ] **Step 1: Write the failing tests**

- `it('lists reports on two versions of a series as one row with a Video List badge')`. Expect one row whose `data-row-key` is `address:30005:<pk>:<d>`. Fails if the rows still group by e.
- `it('hides the series row with Hide resolved once the address is handled')`. Stub `/api/resolution-state` with an address `handling_row` dated after both reports. Fails if `queueResolution` misses `versioned`, or if the row status is read at the event key.
- `it('a deep link to one version opens the series row without a targeted lookup')`. Expect `lookupCalls(fetchMock)` to be 0. Fails if `inBulk` matches the group target only.
- `it('passes the group target to the pane')`. The mocked ReportDetail renders `groupTarget.type`. Fails if the prop is not wired.
- `it("the Events filter keeps series rows")`. Fails if the filter compares `target.type === 'event'`.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/components/Reports.series.test.tsx`
Expected: FAIL.

- `it('in the All tab, each series report reads its own handled state')`. An old decision on version 1 only: the version-1 report is handled, and the version-2 report is new. Fails if the `reportHandling` calls at `:1410`, `:1464` and `:1706` don't pass `handlingKey`.

- [ ] **Step 3: Implement** the line list above. Every `reportHandling` and `reportHandlingStatus` call that has the report in hand passes `handlingKey: handlingKeyOf(report) ?? undefined`.

- [ ] **Step 4: Run the queue suites**

Run: `npx vitest run src/components/Reports && npm run typecheck && npx eslint src/components/Reports.tsx src/components/Reports.series.test.tsx`
Expected: PASS. The existing Reports suites must stay green unchanged. Any edit to one is a finding to report, not a fix to make quietly.

- [ ] **Step 5: Commit**

```bash
git add src/components/Reports.tsx src/components/Reports.series.test.tsx
git commit -m "feat(queue): one row per list address"
```

---

### Task 7: Actions inside a list item also record on the address

**Files:**
- Create: `src/lib/seriesDecision.ts`
- Modify: `src/components/EventActions.tsx:52-79` (prop), `:343-366` (`logAudit` chains `recordOnSeries` after the event write settles)
- Modify: `src/components/UserActions.tsx:62-98` (prop), `:219-235` (`logAudit` chains it), `:250-260` (Suspend's `onSuccess` awaits it, since Suspend has no browser audit write to chain onto), `:424-431` (chained onto the bulk audit write)
- Modify: `src/components/ReportDetail.tsx`:
  - `:103-143` (props from Task 6)
  - `:160-185` (`logAudit` chains it, which covers Dismiss at `:480`)
  - `:363` (the decision log reads the address when `seriesAddress` is set)
  - `:530-550` and `:1683` (Reopen targets `{ type: 'address', value }` with `targetType 'address'`)
  - `:1600` (`RelatedReportsCard currentTarget={groupTarget ?? context.target}`)
  - `:1715-1738` and the `UserActions` call near `:1750` (pass `seriesAddress`)
- Test: `src/lib/seriesDecision.test.ts`, `src/components/EventActions.test.tsx`, `src/components/UserActions.test.tsx`, and a new `src/components/ReportDetail.series-record.test.tsx`, modeled on `ReportDetail.listreport.test.tsx`'s mocks

**Interfaces:**
- Consumes: the `groupTarget` prop (Task 6). `logDecision` targetType `'address'` (Task 5).
- Produces:
  - `recordOnSeries(act: ModeratorApi, seriesAddress: string, decision: { action: string; reason?: string; reportId?: string }, done: { onRecorded: () => void; onFailed: (e: unknown) => void }): Promise<void>`. It awaits `act.logDecision({ targetType: 'address', targetId: seriesAddress, ...decision })`, calls `onRecorded` on success or `onFailed` on failure, and never rejects.
  - `EventActions` and `UserActions` prop `seriesAddress?: string`
  - In ReportDetail, `seriesAddress = groupTarget?.type === 'address' ? groupTarget.value : undefined`

Failure copy, one toast, in the style of the existing audit toasts: `Action applied; the list's report item was not marked handled`.

- [ ] **Step 1: Write the failing tests**

- `seriesDecision.test.ts`:
  - `it('writes the same action on the address')`
  - `it('reports a failed write and does not reject')`. Fails if the catch is removed.
- `EventActions.test.tsx`:
  - `it('with a seriesAddress, Ban Event writes the event decision, then the address decision')`. Assert the order of `api.logDecision` calls: `[{targetType:'event',...},{targetType:'address',targetId:ADDR, action:'ban_event'}]`. Fails if the address write is skipped, or if it starts before the event write settles.
  - `it('still writes the address decision when the event write fails')`. Fails if the second write is chained only on success.
  - `it('without a seriesAddress, writes only the event decision')`. Fails if the record leaks into every pane.
- `UserActions.test.tsx`:
  - `it('Suspend from a list item records suspend_user on the address')`. Fails if Suspend's `onSuccess` path is missing, since there is no browser audit write to hook.
  - `it('Ban from a list item records ban_user on the address')`.
  - `it('Suspend does not report done before the address write settles')`. Hold `logDecision` pending and expect `onActionComplete` not yet called. Fails if Suspend's `onSuccess` calls `recordOnSeries` without awaiting it.
- `ReportDetail.series-record.test.tsx`:
  - `it('Dismiss on a series item writes the version decision and the address decision')`
  - `it('Reopen on a series item reopens the address')`. Expect `deleteDecisions(ADDR, 'address')`. Fails if Reopen keeps `context.target`.
  - `it('the decision log reads the address')`. `useDecisionLog` is called with ADDR.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/lib/seriesDecision.test.ts src/components/EventActions.test.tsx src/components/UserActions.test.tsx src/components/ReportDetail.series-record.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement.** Never fire-and-forget (Ruling C). Every `recordOnSeries` call is awaited or chained with a catch; none is a standalone `void` call.
  - Where an event or account write exists, the address write is chained onto that write's promise, after it settles. Each step keeps its own catch.
  - Suspend has no browser write, so its `onSuccess` becomes `async` and awaits `recordOnSeries`, which never rejects.
  - Comment why the chain is not awaited inside the mutation itself: it follows the documented audit pattern (`EventActions.tsx:327-342`), so a failed log can never fail an action that already succeeded. The address write has its own toast because it is what moves the item out of the queue.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/components/EventActions.test.tsx src/components/UserActions.test.tsx src/components/ReportDetail src/lib/seriesDecision.test.ts && npm run typecheck && npx eslint src/components/EventActions.tsx src/components/UserActions.tsx src/components/ReportDetail.tsx src/lib/seriesDecision.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/seriesDecision.ts src/lib/seriesDecision.test.ts src/components/EventActions.tsx src/components/EventActions.test.tsx src/components/UserActions.tsx src/components/UserActions.test.tsx src/components/ReportDetail.tsx src/components/ReportDetail.series-record.test.tsx
git commit -m "feat(report): actions in a list item also mark the list handled"
```

---

### Task 8: Series rules and the list's videos read

**Files:**
- Create: `src/lib/series.ts`, `src/lib/series.test.ts`, `src/hooks/useSeries.ts`, `src/hooks/useSeries.test.tsx`

**Interfaces:**
- Consumes: `ReportedList` and `parseListAddress` (Task 1), `queryStrict` (`src/lib/relayRead.ts:37`)
- Produces:
  - `isSeriesList(event: { kind: number; tags: string[][] }): boolean`, true for kind 30005 with a tag `['series', 'true']`
  - `seriesEpisodeAddresses(list: { pubkey: string; tags: string[][] }): string[]`: `a` values starting `34236:${pubkey.toLowerCase()}:` and longer than that prefix, in tag order, first occurrence kept
  - `type ListVideoRef = { kind: 'address'; address: string; videoKind: 34235 | 34236; pubkey: string; d: string } | { kind: 'id'; id: string }`
  - `listVideoRefs(list: { pubkey: string; kind: number; tags: string[][] }): ListVideoRef[]`. For a series (`isSeriesList`) it is the address refs of `seriesEpisodeAddresses`. For a plain video list it is every `e` ref and every `a` ref naming kind 34235 or 34236, by any author, in tag order, first occurrence kept. A hex id or pubkey is lowercased.
  - `otherItemCount(list): number`: the `a` refs that are not videos and were left out (other kinds)
  - `episodeSeriesAddress(video: { pubkey: string; tags: string[][] }): string | null`, the episode-marker rule from Global Constraints
  - `episodeNumber(list, videoAddress: string): number | null`, counting from 1
  - `MAX_ITEMS = 100`
  - `useSeries(list: ReportedList | null): { status: 'loading' } | { status: 'error' } | { status: 'ready'; version: NostrEvent | null; items: { ref: ListVideoRef; event: NostrEvent | null }[]; moreCount: number }`

`useSeries` reads with `useNostr()` and `queryStrict`, using a 5000 ms timeout per read (the `useReportedEvent` precedent).
- Query key: `['series', relayUrl, listAddressValue(list)]`, with `staleTime: 60_000`.
- Read 1: `{ kinds: [list.kind], authors: [list.pubkey], '#d': [list.d] }`. Keep the newest by `created_at`; on a tie, the lowest id (NIP-01).
- Read 2 runs only when read 1 found a version and the list is kind 30005. It reads the first 100 `listVideoRefs` in one request:
  - one filter per `(videoKind, pubkey)` with that group's `#d` values; keep the newest per address
  - one `{ ids: [...] }` filter for the `e` refs
  - for a series that is a single filter, `{ kinds: [34236], authors: [list.pubkey], '#d': [...] }`

- [ ] **Step 1: Write the failing tests**

`series.test.ts`:
- `it("a series keeps only the author's own 34236 addresses, in order, once")`. The input mixes another author's 34236, an `e` ref, a 34235 address, a duplicate, and a bare-prefix value. Fails if the author check or the dedupe is removed.
- `it('a plain video list keeps every video ref, any author, in order, once')`. Same input without the series marker: expect the other author's 34236, the `e` ref and the 34235 address included, the duplicate once, and a kind-1 `a` ref counted by `otherItemCount`. Fails if the series-only author rule is applied to plain lists (Ruling G).
- `it('reads the episode marker only when it names the video author's own 30005 list')`. Cover these cases:
  - the marker is missing at `tag[3]`
  - the pubkey belongs to another author
  - the pubkey is uppercase (the app does not accept it; the regex is lowercase hex)
  - the d is empty
- `it('numbers an episode from 1, null when absent')`

`useSeries.test.tsx`, with a mocked `nostr.req`:
- `it('uses the newest version at the address')`
- `it('caps the read at 100 items and reports the rest')`. With 105 addresses, expect 100 `#d` values and `moreCount` 5. Fails if the cap is removed.
- `it('reads a plain list in one request, grouping addresses by author and kind')`. Expect one filter per `(kind, author)` and one `ids` filter. Fails if another author's videos are left out of the read.
- `it('gives event null for a video the relay did not return')`
- `it('is error, not ready-and-empty, when the relay times out')`. Fails if a timeout reads as "no series".

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/lib/series.test.ts src/hooks/useSeries.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement** the signatures above.

- [ ] **Step 4: Run tests**

Run: the Step 2 command, then `npm run typecheck && npx eslint src/lib/series.ts src/hooks/useSeries.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/series.ts src/lib/series.test.ts src/hooks/useSeries.ts src/hooks/useSeries.test.tsx
git commit -m "feat(report): read a list's newest version and its episodes"
```

---

### Task 9: The series or video-list panel with per-video actions

**Files:**
- Create: `src/components/SeriesPanel.tsx`, `src/components/SeriesPanel.test.tsx`
- Modify: `src/components/ReportDetail.tsx:1316-1319`. Kind 30005 renders `SeriesPanel`, and kind 30000 keeps `ReportedListCard` unchanged.
- Test: also extend `src/components/ReportDetail.listreport.test.tsx`

**Interfaces:**
- Consumes: `useSeries` and `series.ts` (Task 8), `EventActions` with `seriesAddress` (Task 7), `useBannedEvents` and `listMembership` (`src/hooks/useRelayBanLists.ts:95,149`), `useMediaStatus` (`src/hooks/useMediaStatus.ts:19`), `extractMediaFiles` (`src/lib/adminApi.ts:1537`, which returns `{ media, thumbnails }`)
- Produces `SeriesPanel` with these props:
  - `list: ReportedList`
  - `reportedVersion: NostrEvent | null`, the version the report named, shown when the newest can't be read
  - `seriesAddress?: string`, passed to each video's `EventActions`
  - `seriesActions?: ReactNode`, PR 2's slot, rendered in the header and not used here
  - `onActionComplete?: () => void`

Behaviour:
- Header: the title (`title` tag, else `d`, else `Untitled list`) and the description.
  - The marker reads `Series` when `isSeriesList(shown version)`, else `Video List`.
  - When the newest version can't be read, a line says so: `Showing the reported version; the newest version couldn't be read`.
- Rows: one per `items` entry, in order, each showing the video's title (`extractEventTitle`). A series numbers its rows as episodes. A plain list does not number them, and marks a video whose author is not the list's author `By another creator`.
  - A `Banned` badge shows when `listMembership(bannedEvents, e => e.id.toLowerCase() === event.id)` is true. When it is null, show `Ban status unknown`.
  - Opening a row mounts an `EpisodeRow`. Only that row calls `useMediaStatus` and renders `EventActions`: `eventId=event.id`, `pubkey=event.pubkey` (the video's own author, who is told about a delete), media and thumbnails from `extractMediaFiles`, `isEventBanned` from the membership above, and `seriesAddress`.
  - An item with `event: null` reads `This video couldn't be loaded. It may be banned or deleted.` Opening it offers no actions.
- After 100 items, a note reads `And N more videos not shown`. When `otherItemCount` is above 0, a line reads `N other items (not videos) not shown`.

- [ ] **Step 1: Write the failing tests**

- `it('marks a series and lists its episodes in order')`
- `it('says Video List, not Series, for a 30005 without the marker')`
- `it('reads media status only for the opened row')`. Expect `useMediaStatus` called with an empty list until a row opens. Fails if every row checks up front.
- `it("shows Banned from the loaded banned-events list")`
- `it("offers no actions for an episode the relay didn't return, and never says it isn't banned")`. Fails if a null event renders `EventActions` or shows a "not banned" state (Review Focus 5).
- `it('passes the series address to each video\'s actions')`
- `it('lists every video of a plain list with its actions, marking another creator\'s video')`. Expect a row for the other author's video, `By another creator` on it, and its `EventActions` given that author's pubkey. Fails if plain lists keep the series-only rule, or if `pubkey` is the list author's.
- `it('does not mark a series episode as by another creator')`
- `it('falls back to the reported version and says so')`
- In `ReportDetail.listreport.test.tsx`, `it('a people list keeps the list card')`. Fails if 30000 renders the panel.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/components/SeriesPanel.test.tsx src/components/ReportDetail.listreport.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement.** Follow `ReportedListCard`'s card styling (`role="region"`, an aria-label of `Reported series` or `Reported list`) and the existing shadcn primitives. Respect the pane's media-hiding rule: episode thumbnails are not rendered here (titles only), so `hasHighPriorityReports` gating is not needed.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/components/SeriesPanel.test.tsx src/components/ReportDetail && npm run typecheck && npx eslint src/components/SeriesPanel.tsx src/components/ReportDetail.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/SeriesPanel.tsx src/components/SeriesPanel.test.tsx src/components/ReportDetail.tsx src/components/ReportDetail.listreport.test.tsx
git commit -m "feat(report): series panel with episode actions"
```

---

### Task 10: The episode banner

**Files:**
- Create: `src/components/EpisodeBanner.tsx`, `src/components/EpisodeBanner.test.tsx`
- Modify: `src/components/ReportDetail.tsx`. Above `ThreadContext` (`:1272`), when `displayEvent` has `episodeSeriesAddress(displayEvent)`, render `EpisodeBanner`.

**Interfaces:**
- Consumes: `episodeSeriesAddress`, `episodeNumber` and `useSeries` (Task 8). `SeriesPanel` (Task 9). The `seriesItems` and `onOpenReport` props (Task 6).
- Produces `EpisodeBanner` with props `{ episode: NostrEvent; seriesItem?: NostrEvent; onOpenSeriesItem?: (r: NostrEvent) => void }`.

Behaviour:
- When the series is found and `version.pubkey === episode.pubkey`, show `Episode N of <title>`. When the episode is no longer in the list, show `Marked as an episode of <title>`.
- An expand control shows `SeriesPanel` inline with no `seriesAddress` (Ruling D).
- `Open series item` shows only when `seriesItem` is given.
- When the series is not found, the relay read fails, or the authors differ, a quiet line reads `Marked as an episode of a series that couldn't be found`.

- [ ] **Step 1: Write the failing tests**

- `it('shows Episode N of the series title')`
- `it('says the series could not be found when the relay has no list at the address')`
- `it('uses the quiet line, not a banner, when the read fails')`. Fails if an error renders "Episode".
- `it("doesn't link to a queue item the queue doesn't hold")`
- `it('opens the series queue item')`. Expect `onOpenSeriesItem` called with the report.
- In ReportDetail, `it('shows no banner for a video with no series marker')`. Fails if the banner renders on every video.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/components/EpisodeBanner.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/components/EpisodeBanner.test.tsx src/components/ReportDetail && npm run typecheck && npx eslint src/components/EpisodeBanner.tsx src/components/ReportDetail.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/EpisodeBanner.tsx src/components/EpisodeBanner.test.tsx src/components/ReportDetail.tsx
git commit -m "feat(report): episode banner linking to its series"
```

---

### Task 11: Whole-branch verification

- [ ] **Step 1: Run every gate**

Run, in order:
```bash
npm run test
(cd worker && npm run typecheck && npx vitest run)
(cd worker && npx vitest run --config vitest.d1.config.ts test/resolution-state.d1.test.ts test/reports-needing-attention.d1.test.ts)
```
Expected: all PASS, with no `Errors` line in vitest output (unhandled errors exit 1 even with green tests).

- [ ] **Step 2: Mutation spot-checks, one guard at a time, each restored from a `cp` backup**

Each mutation should turn the named test red:

| Mutation | Test that should go red |
|----------|-------------------------|
| `getGroupTarget` returns `getReportTarget(event)` | Task 1 grouping test |
| The `handling.ts:79` filter drops `'address'` | Task 2 |
| `versionedHandling` merges entries, not rows | Task 2 reopen test |
| `handlingFor` is skipped in `getResolvedReportsPage` | Task 4 D1 complement test |
| `encodeURIComponent` is removed from `deleteDecisions` | Task 5 |
| The address write is removed from `UserActions` Suspend | Task 7 |
| The 100 cap is removed | Task 8 |
| A null episode renders `EventActions` | Task 9 |
| Plain video lists keep the series-only author rule | Task 8 plain-list test |
| Suspend's `recordOnSeries` is not awaited | Task 7 Suspend ordering test |

- [ ] **Step 3: Public-repo scan**

Run: `git diff origin/main --stat` and `git diff origin/main | grep -nE '[0-9a-f]{64}'`. Every 64-hex value must be synthetic (repeated pairs). Confirm the diff touches only the files listed in this plan.

---

## Rulings (2026-12-13)

- **A. No address index.** Nothing reads `report_index_refs` except cleanup's delete (`worker/src/report-cleanup.ts:261`). The feed, resolved history and targeted lookups read the `a` tag from relay events. The index task is dropped, and the spec says so.
- **B. Old decisions count per report.** Each report counts old decisions on its own version only (Task 2).
- **C. The address write chains after the event write,** with its own caught failure toast. It is awaited or chained with a catch, never a detached call (Task 7).
- **D. Episode-item actions stay on the episode.** Actions taken inside an episode item, including from the banner's inline panel, do not record on the series address (Task 10).
- **E. A relay ban on one series version no longer counts as handled.** Address groups have no ban list (Task 5).
- **F. The banned-author rule covers address groups,** so a banned creator's list stays handled as today (Task 5).
- **G. A plain video list shows all its videos.** Each gets its normal per-video actions, and videos by other creators are marked as such (Tasks 8 and 9). The anti-goal is about whole-series actions sweeping other creators' videos, which are PR 2 and series-only. A series still lists only the author's own 34236 episodes.
- **H. An episode its series no longer lists** reads "Marked as an episode of <title>" (Task 10).
- **I. The Events type filter keeps list rows** (Task 6).
- **J. Known gap, inherited:** a banned newest video can read as not banned, because the relay serves the previous unbanned version, which isn't on the banned list. This is the spec's open item about edited videos.
