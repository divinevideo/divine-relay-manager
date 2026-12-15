# Label Index Reads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Relay Manager reads its own resolution labels from D1 (`resolution_labels`) instead of walking them on the relay on every queue load, behind a flag, with a backfill and hourly reconcile that keep the copy complete.

**Architecture:** Narrows the approved report-index plan (`docs/superpowers/plans/2026-11-24-report-index.md`) to its label slice: Task 2.5 (label backfill and hourly reconcile) and the label halves of Tasks 3.1 and 3.2. The publish path already records every label in D1 (#457). This adds the D1 read, a source switch that every label read goes through, and the scheduled walk that backfills, repairs and certifies the copy. The reports cutover (`REPORT_INDEX_READS`) is not in this PR.

**Tech Stack:** Cloudflare Workers, D1, Vitest (`worker/src/*.test.ts`, `worker/test/*.d1.test.ts`).

**Spec:** `docs/superpowers/specs/2026-11-24-report-index-design.md` (goal 6, "Labels", "Phases"). Decisions made 2026-12-14 (Matt, relayed by the Reviews session) override it where they differ, listed below.

The task steps below record the build as first planned. Where they differ from the Decisions and Review Focus sections (an unreadable row, `resolveLabelSource`'s arguments, the sync switch, the certificate's count and signer), those sections and the code are current.

## Decisions (2026-12-14)

- Labels ship alone, ahead of the reports cutover.
- With the index selected, a failed label read answers 502 as today. It never falls back to the relay walk.
- The backfill and reconcile walk waits 60 s per page and certifies only after a complete walk.
- The flags default to `"false"` in all three wrangler files. Turning on either one is a separate go from Matt.

## Global Constraints

- Every read that decides which targets are handled uses one label source per request. With the source set to `index`, no relay label query runs on that request.
- The reconcile allows a label to appear on adjacent pages at the inclusive cursor. A repeated label within one page blocks certification because it can displace another label from that page.
- The index is selected only when `LABEL_INDEX_READS === "true"` AND `LABEL_INDEX_SYNC === "true"` AND `labels_certified_at` is set in `report_index_meta` for this signer AND `labels_last_ok_at` (the last complete walk) is within two reconcile intervals (7200 s) of now. Otherwise the request uses today's relay walk (`readResolutionLabelTargets`), unchanged. Without sync, nothing repairs a missed publish-time write, so the copy cannot stay trusted.
- Doubt about the copy means a loud failure now, the relay next, and a repair at the next complete walk (hourly). A doubt the worker fails to record is bounded by freshness: the copy is not read once its last complete walk is over two hours old. When the copy cannot be trusted, the request that was reading it answers 502. The copy is marked uncertified (`decertifyLabelIndex`: deletes `labels_certified_at` and `labels_certified_count` and stamps `labels_doubt_at`, best effort, logs the error name only), so later requests read the relay exactly as today. The next complete hourly walk repairs the copy and certifies it again.
- Resolution sets are subtractive: a source that cannot be read fails the request (502). It never reads as empty (#221). What a moderator sees: on a cold load, the blocking resolution-unavailable state; on a warm poll, the last good data, marked stale.
- Only labels whose signer is the resolved worker key count (`reduceLabelsToTargets(events, signer)`). A null signer fails as today (`SIGNER_UNAVAILABLE`).
- The D1 read reduces the stored `event_json` with the same `reduceLabelsToTargets` the relay path uses. It does not reduce the `target_event`/`target_pubkey` columns: those are lowercased and first-tag only, and would drift from the relay path.
- Older resolution labels can carry an expiration tag. The indexed read excludes them from targets and coverage at expiration. Their stored rows still count toward certification.
- Walk page timeout for the backfill and reconcile: `LABEL_RECONCILE_PAGE_TIMEOUT_MS = 60000`. Page size: `LABEL_PAGE_SIZE` (2000). Page cap: `LABEL_MAX_PAGES` (20).
- Reconcile cadence: one run per hour, claimed atomically on `labels_last_attempt_at` before the run (the `claimCleanupRun` pattern in `report-cleanup.ts`). A failed run waits for the next hour.
- No production relay, API or D1 access from tests or development. Tests use the D1 harness and fake relays already in `worker/test/`.
- Gates before every commit: `cd worker && npx vitest run`, `cd worker && npm run test:d1` (run the touched `*.d1.test.ts` files by name on macOS; see the port-exhaustion note in AGENTS.md), `cd worker && npm run typecheck`, root `npm run test` (typecheck, eslint, vitest). Check every run for `Errors` lines and its exit code.
- Conventional commits. No Co-Authored-By or Claude-Session trailers.
- relay-manager is public: no production ids, pubkeys or outcomes in code, tests or docs.

## Review Focus

1. **The index read fails while selected** (a D1 error, or the meta read throws): the request answers 502, and the fake relay records zero label REQs. Pinned in Task 2.
2. **The flag is on but the copy is uncertified** (the first hour after the switch-on): the request walks the relay exactly as today. Pinned in Task 2.
3. **A stored row the read cannot use** (`event_json` that does not parse, tags that are not an array of arrays, or an event that is not the label its row names: its `id` is not the row's `label_id`, its `pubkey` is not the signer, its kind is not 1985, or it has no `moderation/resolution` namespace tag): the read fails (502), logs the count with no ids, and decertifies the copy. Signatures are not checked at read time (cost). The walk replaces such a row with the verified relay copy (an upsert whose update runs only for an unreadable stored row) and certifies again, unless a stored row the reader refuses remains (item 24). This reverses the earlier skip ruling: a skipped label makes the resolved set short, which puts a handled report back in the queue.
4. **A row signed by another key** (rotation or another environment's copy): it doesn't count, matching the relay path's `authors:[signer]`. Pinned in Task 1.
5. **A reconcile page fails partway through:** labels from completed pages stay inserted (harmless, since they're immutable), but `labels_last_ok_at`, `labels_certified_at` and `labels_certified_count` are left unset. Pinned in Task 3.
6. **The publish-time write fails after the relay accepted the label:** the publish still answers success, and the copy is decertified, so the next read walks the relay until the hourly walk adds the missed label.
7. **The copy holds fewer rows than it was certified with:** every complete walk records the signer's row count (`labels_certified_count`, written in the same batch as the certification). Rows are never deleted, so a read that finds fewer rows for the current signer fails (502) and decertifies. A missing count does the same. This catches a table recreated empty. (A rotated key is caught earlier, by the certificate's signer: items 11 and 15.)
8. **The read flag is on but the sync switch is off:** the request reads the relay (`labelIndexReadsActive`, the one place the two switches are combined).
9. **Schema setup fails on the queue or resolved read:** it answers 502, inside the same boundary as choosing the source, not a 500. The answer is generic (`Resolution label source unavailable`), never D1's error text, and the log carries the error name only; the label targets route shares the boundary. With sync off, the hourly cron runs no label schema step and logs nothing.
10. **A doubt lands while a walk is running:** a walk that started before the label behind the doubt may have passed it. `decertifyLabelIndex` stamps `labels_doubt_at` in the same batch as the decertify. `runLabelReconcile` takes its start time before it reads anything, and writes `labels_certified_at`, `labels_certified_count`, `labels_certified_signer` and `labels_last_ok_at` only if no doubt is stamped at or after that start, less a 60 s margin for clock differences between isolates and the relay's read-after-write lag. The check sits inside the same batch as the writes. A doubted walk logs `certifiedNow=false doubtedDuringWalk=true`, and the next hour's walk certifies.
11. **The copy is read for a different key than the one that certified it** (after a signing-key rotation): each complete walk records a fingerprint of the key it walked (`labels_certified_signer`, the first 48 bits of the key). A request reads the copy only when that fingerprint matches its signer; otherwise it reads the relay until the next complete walk moves the certificate to the new key.
12. **A doubt stamp is never moved backwards** (a delayed, older stamp keeps the newer one), and a failed relay publish of a resolution label also decertifies the copy (the relay may have stored it anyway). The publish answer is unchanged. Both publish-time decertifies run whatever the switches say: a certificate kept through a sync-off period that missed a label would be read again, short, as soon as both switches are back on within the two-hour freshness bound.
13. **A walk finds the certified copy short:** when the copy was certified for the walking key as the walk began and the walk inserts a label the copy lacked, the copy was short while reads trusted it. The walk decertifies it (logging `decertified=inserted`), so reads use the relay until the next clean walk recertifies. Inserts are told apart from repairs by counting, in the same D1 batch as each upsert, the labels the copy already held. A page whose D1 write fails decertifies too (`decertified=write_failed`).
14. **A walk rejects a frame:** a frame that matches the filter but fails verification may be a label the copy lacks, so a walk with any rejected frame neither certifies nor refreshes the count or signer (`certifyBlocked=rejected`).
15. **A rotation lands mid-request:** the read takes the certificate's signer in the same batch as its count and the rows. If a walk by another key moved the certificate after `resolveLabelSource` chose the copy, the read fails (502) instead of comparing this key's rows against the other key's count. It does not decertify: the copy is whole for the key it names. Narrower than it sounds: the request resolves its signing key before the batch, so a secret rotated before the batch while the certificate has not yet moved returns the old key's set once (see accepted gaps).
16. **The client disconnects during a publish:** from the relay call through the copy write (or its decertify), the work is registered with `waitUntil` and still awaited, so a browser that gives up cannot leave the relay holding a label the copy neither recorded nor doubted.
17. **The relay acknowledges another event:** `publishToRelay` accepts only the `OK` naming the event it sent (NIP-01). Any other is ignored and the 10 s timeout still applies, so a stray `OK` cannot put a label in the copy that the relay never accepted.
18. **Bad resolved-history input:** the cursor is checked before the label source is chosen, so it answers 400 whatever the state of D1. A cursor too large to be an exact number also answers 400.
19. **A stale certificate:** the copy is read only while `labels_last_ok_at` is within two reconcile intervals of now, so walks that keep failing, or sync turned off, cannot keep an old certificate in use. The check reads the same statement as the certificate and its signer.
20. **Stored rows the reducer would misread:** a tag holding anything but strings, or a missing or non-integer `created_at`, makes the row unreadable (502, decertify), and the walk's repair condition replaces it with the relay's copy.
21. **A D1 failure during an index read** fails as a generic "Resolution label copy could not be read" with the error name in the log, and does not decertify.
22. **The walk decertifies before it inserts:** while the copy is certified for the walking key, each page's missing labels are counted before any write, and the copy is decertified first, so no read sees it whole while the insert is in flight. A decertify that fails stops the walk: nothing more is written or certified (`decertifyFailed=true`), and the certificate goes stale.
23. **Refused frames:** the walker takes the reconcile's own author and namespace check (`WalkOptions.matches`). A frame outside it is not new and does not move the cursor, so it cannot steer the walk past a genuine label. Any frame outside the filter, or failing verification, decertifies a copy certified for the walking key (on the page it arrives) and blocks certification (`certifyBlocked=off_filter` or `rejected`).
24. **Every stored row is checked before certifying,** with the reader's own row check (`readStoredLabel`). A row the reader would refuse (one the relay no longer returns, or one SQLite and `JSON.parse` read differently, such as two `tags` keys) blocks certification, leaves `labels_last_ok_at` as it was, and decertifies a copy certified for the walking key (`certifyBlocked=unreadable`, `decertified=unreadable`, count only), so the next read goes to the relay instead of a 502. A check that fails to read the rows blocks certification but decertifies nothing (`certifyBlocked=row_check_failed`). This ends the 502-then-recertify cycle.
25. **The publish:** a body that is not a JSON object, or whose `tags` is not an array of non-empty string arrays, whose `content` is not a string, or whose `created_at` is sent but is not an integer, answers 400 before any work (never a TypeError). So does a resolution label carrying a NIP-40 `expiration` tag: the relay would stop returning it while the copy kept counting it (nothing in the app sends one). So does a resolution label whose `e` or `p` tag has no value or an empty one: follow-up would take the target type from one tag and the id from another. Only an array `OK` naming the sent event counts. `publishToRelay` answers before closing its socket, so a close that throws cannot leave it hanging. Everything from the relay send to the answer (the copy write, the human-review mark, the Zendesk sync) is registered with `waitUntil` before the send starts, and every side effect stays awaited.
26. **A relay that does not honour the walk's filter:** the reconcile walk passes its own check (`WalkOptions.matches`), and with it the shared walker is strict about continuation, as `shared/relay-pager.ts` is: a full page that brings nothing new ends the walk truncated (`stopReason=stuck_page`), never complete; a frame newer than the page's `until` is off-filter, so it cannot move the cursor back up past labels not yet read; and a frame reusing a seen id is still checked, so one from another key is off-filter. Off-filter frames block certification and decertify (item 23). `queryRelay` confirms a read only on an array `EOSE`, so an object posing as one cannot confirm a page early; the check is of the outer shape only (an array `EOSE` with extra fields still ends the read). A `CLOSED` for the subscription fails the read in either shape, and an `EVENT`-shaped object's payload still passes through to verification, as before. Reconcile pages carry no byte budget: `queryRelay` cuts a page at the frame that crosses a budget before any check sees it, and the walk resumes from that frame's `created_at`, so an oversized frame outside the filter could skip a label unrefused. With a matcher each page is also a strict read (`queryRelay`'s `strict`): a frame that is not JSON text, or is neither an array nor an object, or an `EVENT` for another subscription fails the page, so an `EOSE` after it cannot confirm a page that lost a label. Walks without a matcher (the report catch-up) keep their rules unchanged.

---

### Task 1: Read label targets from D1

**Files:**
- Modify: `worker/src/resolution-label-index.ts`
- Test: `worker/test/resolution-label-index.d1.test.ts` (extend)

**Interfaces:**
- Consumes: `reduceLabelsToTargets`, `PagedLabelTargets`, `ResolutionLabelEvent`, `SIGNER_UNAVAILABLE` from `resolution-labels.ts`; `resolutionLabelStatements` (existing) to seed fixtures.
- Produces: `readLabelTargetsFromIndex(db: D1Database, signer: string | null): Promise<PagedLabelTargets>`. Selects `event_json, created_at` for `signer_pubkey = lower(signer)`, parses each row, reduces with `reduceLabelsToTargets(events, signer)`, and returns `{ targets, truncated: false, oldestCovered }`, where `oldestCovered` is the minimum `created_at` of the rows read, or `null` with none. Throws `SIGNER_UNAVAILABLE` for a null signer before any query, and rethrows a D1 error.

- [ ] **Step 1: Write the failing tests.**
  - `label targets from D1 equal the relay reduction for the same events`: seed six labels (event-only, pubkey-only, both, two on one target with different `created_at`, mixed-case tag value). Expect `readLabelTargetsFromIndex(db, signer).targets` toEqual `reduceLabelsToTargets(sameEvents, signer)`, compared order-insensitively.
  - `counts only the signer's labels`: seed one row from `signer` and one from `otherKey`. Expect only the signer's target.
  - `reports complete coverage and the oldest label`: expect `truncated === false` and `oldestCovered === min(created_at)`. With an empty table, expect `targets: []` and `oldestCovered: null`.
  - (Superseded by Review Focus 3: an unreadable row now fails the read and decertifies the copy.) `skips an unparseable row and logs a count without ids`: insert one row directly with `event_json = '{'`. Expect the other targets returned, and one `console.error` call whose text contains `1` and none of the row's ids.
  - `throws without a signer and does not query`: `await expect(readLabelTargetsFromIndex(db, null)).rejects.toThrow(SIGNER_UNAVAILABLE)`.
  - `rethrows a D1 failure`: use a db whose `prepare` throws. Expect a rejection.
- [ ] **Step 2: Run them and confirm they fail.** `cd worker && npx vitest run --config vitest.d1.config.ts test/resolution-label-index.d1.test.ts` (use the D1 config the `test:d1` script names). Expect FAIL: `readLabelTargetsFromIndex` is not exported.
- [ ] **Step 3: Implement `readLabelTargetsFromIndex`** in `resolution-label-index.ts`.
- [ ] **Step 4: Run them and confirm they pass.** Mutation-check: remove the `signer_pubkey` condition and confirm `counts only the signer's labels` fails. Make the parse failure throw and confirm the skip test fails. Restore each from a `cp` backup, never with `git checkout`.
- [ ] **Step 5: Run the gates, then commit** `feat(reports): read resolution label targets from Relay Manager's own copy`.

### Task 2: One label source per request, behind `LABEL_INDEX_READS`

**Files:**
- Modify: `worker/src/resolution-label-index.ts`, `worker/src/reports-needing-attention.ts`, `worker/src/index.ts` (the `Env` type; the needs-attention and resolved routes at ~1086-1120; `handleGetResolutionLabelTargets` ~2889), `worker/wrangler.local.toml`, `worker/wrangler.staging.toml`, `worker/wrangler.prod.toml`
- Test: `worker/test/reports-needing-attention.d1.test.ts` (extend), `worker/test/resolution-label-index.d1.test.ts` (extend)

**Interfaces:**
- Consumes: `readLabelTargetsFromIndex` (Task 1); `readMeta` from `report-index.ts`.
- Produces:
  - `type LabelSource = 'relay' | 'index'`.
  - `resolveLabelSource(db: D1Database | undefined, flag: string | undefined): Promise<LabelSource>`. Returns `'relay'` without touching D1 unless `flag === 'true'`. With the flag on, it returns `'index'` only when `readMeta(db).labels_certified_at` is a number. A meta read error propagates (the route answers 502). With no db, it returns `'relay'`.
  - `readLabelTargets(source: LabelSource, db: D1Database | undefined, relayUrl: string, signer: string | null, paging?: PagingOptions): Promise<PagedLabelTargets>`: dispatches to `readLabelTargetsFromIndex` or `readResolutionLabelTargets`. No fallback between them.
  - `readResolutionKeys(db, relayUrl, labelSigner, labelsPaging?, labelSource: LabelSource = 'relay')`; `getReportsNeedingAttention(..., opts?: { reportsPaging?; labelsPaging?; labelSource?: LabelSource })`; `getResolvedReportsPage(params, db, relayUrl, labelSigner, labelsPaging?, labelSource?: LabelSource)`. Each passes the source through to `readResolutionKeys`.
  - The three routes and `handleGetResolutionLabelTargets` call `resolveLabelSource(env.DB, env.LABEL_INDEX_READS)` once per request, after `ensureSchemaOnce`. A throw answers 502 with the existing error body.
  - Responses from these three routes gain `label_source: 'relay' | 'index'`, so a switch-on can be confirmed from the browser. Nothing else in the response shape changes.
  - `Env` gains `LABEL_INDEX_READS?: string`. All three wrangler files get `LABEL_INDEX_READS = "false"`, with a comment pointing at this plan and saying the switch-on needs certification first.

- [ ] **Step 1: Write the failing tests.**
  - `with the flag off, the queue walks the relay and never reads label meta`: the meta table is certified, but the flag is `'false'`. Expect the fake relay to record a label REQ and the body's `label_source` to be `'relay'`.
  - `with the flag on but uncertified, the queue walks the relay`: same as above, with `labels_certified_at` unset.
  - `with the flag on and certified, the queue makes no relay label request`: seed labels in D1. Expect zero label REQs (kind 1985) on the fake relay, the handled target removed from `events`, and `label_source: 'index'`.
  - `queue from the index selects the same events as the relay path for the same corpus`: one fixture; run the relay source and the index source and compare `events` and `counts`.
  - `a failed index read answers 502 and does not walk the relay`: certified with the flag on, `resolution_labels` dropped (or the db wrapped so its `prepare` throws on `resolution_labels`). Expect status 502 and zero label REQs.
  - `a failed meta read with the flag on answers 502`: expect 502.
  - `label targets route serves the index under the flag with no relay request`: `/api/resolution-label-targets` returns `{ success, targets, truncated: false, oldest_covered, label_source: 'index' }`.
  - `resolved history uses the same source as the queue`: `getResolvedReportsPage` with `labelSource: 'index'` makes zero label REQs.
- [ ] **Step 2: Run them and confirm they fail.** Expect FAIL on the missing `label_source` and a nonzero label REQ count.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run them and confirm they pass.** Mutation-check each guard on its own, restoring from a `cp` backup after each one:
  - Drop the certification check (return `'index'` on the flag alone) → the uncertified test fails.
  - Ignore the flag → the flag-off test fails.
  - Add a relay fallback in `readLabelTargets`'s catch → the 502 test fails.
  - Swallow the meta error into `'relay'` → the meta-502 test fails.
- [ ] **Step 5: Run the gates, then commit** `feat(reports): read resolution labels from Relay Manager's copy behind a flag`.

### Task 3: Backfill and hourly reconcile of the label copy

**Files:**
- Modify: `worker/src/resolution-label-index.ts`, `worker/src/index.ts` (`scheduled()`; `Env`), `worker/wrangler.local.toml`, `worker/wrangler.staging.toml`, `worker/wrangler.prod.toml`
- Test: `worker/test/resolution-label-index.d1.test.ts` (extend), `worker/src/index.test.ts` or the existing scheduled test (whichever already covers `scheduled()` ordering)

**Interfaces:**
- Consumes: `walkRelayEvents` (`relay-walk.ts`); `resolveLabelSigner`, `LABEL_PAGE_SIZE`, `LABEL_MAX_PAGES` (`resolution-labels.ts`); `resolutionLabelStatements`, `runStatements`; `readMeta`, `metaStatement` (`report-index.ts`).
- Produces:
  - `LABEL_RECONCILE_PAGE_TIMEOUT_MS = 60000`, `LABEL_RECONCILE_INTERVAL_SECONDS = 3600`.
  - `claimLabelReconcile(db: D1Database, nowSec: number): Promise<boolean>`: one atomic upsert on `labels_last_attempt_at`, the same shape as `claimCleanupRun`.
  - `runLabelReconcile(env: { DB: D1Database; RELAY_URL: string; NOSTR_NSEC: Nip86Env['NOSTR_NSEC'] }, nowSec: number, walkOpts?: Partial<WalkOptions>): Promise<{ complete: boolean; seen: number; added: number; certifiedNow: boolean }>`.
    - It resolves the signer; with a null signer it logs and returns `{ complete: false, seen: 0, added: 0, certifiedNow: false }`.
    - It walks `{ kinds: [1985], authors: [signer], '#L': ['moderation/resolution'] }` with `walkRelayEvents` (kind 1985, `LABEL_PAGE_SIZE`, `LABEL_MAX_PAGES`, `LABEL_RECONCILE_PAGE_TIMEOUT_MS`).
    - Each page inserts the labels it found whose `pubkey === signer`, with source `'backfill'` before certification and `'reconcile'` after. `added` counts rows actually inserted (the `changes` of the INSERT OR IGNORE statements).
    - On `complete`, it writes `labels_last_ok_at = nowSec`, and `labels_certified_at = nowSec` if that's unset. A failed or truncated walk writes neither.
    - It logs one line with counts only, plus how many D1 rows are absent from the relay.
  - `maybeRunLabelReconcile(env, nowSec)`: returns null unless the sync switch is on (see the fork below) and `claimLabelReconcile` wins; otherwise it runs `runLabelReconcile`.
  - `scheduled()` calls `maybeRunLabelReconcile(env, Math.floor(event.scheduledTime / 1000))` last, after the restart catch-up, inside its own try/catch that logs `errorNameOnly`. It runs off the request path, and must not delay the age-review, retention, suspension, cleanup or catch-up jobs.
  - **Sync switch (decided 2026-12-14):** a separate `LABEL_INDEX_SYNC = "false"` in all three wrangler files, so deploying this PR runs no backfill. With it on, the hourly run backfills, then certifies, then reconciles.

- [ ] **Step 1: Write the failing tests.**
  - `backfills every label and certifies on a complete walk`: the fake walk returns two pages of signer labels. Expect every row with source `'backfill'`, `certifiedNow === true`, and `labels_certified_at` and `labels_last_ok_at` set to `nowSec`.
  - `adds a label whose publish-time write failed`: certified, one row already recorded, the relay has two. Expect `added === 1`, source `'reconcile'`, and `certifiedNow === false`.
  - `does not certify when a page fails`: the second page throws. Expect the first page's rows inserted, `labels_certified_at` unset, `labels_last_ok_at` unchanged, and `complete === false`.
  - `does not certify a truncated walk`: `maxPages: 1` with a full first page. Expect no certification.
  - `skips labels from another signer`: an event with another pubkey (which verifies) is not inserted.
  - `claims at most one run per hour`: `claimLabelReconcile(db, t)` is true; at `t + 3599` it's false; at `t + 3600` it's true.
  - `does nothing while the sync switch is off`: `maybeRunLabelReconcile` returns null and the fake relay records no REQ.
  - `uses a 60 s page timeout`: the walk receives `pageTimeoutMs === 60000`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run them and confirm they pass.** Mutation-check each guard, restoring from a `cp` backup after each one:
  - Certify on any walk → the page-fail and truncated tests fail.
  - Drop the signer check → the other-signer test fails.
  - Drop the claim condition → the hourly test fails.
  - Ignore the switch → the switch-off test fails.
- [ ] **Step 5: Run the gates, then commit** `feat(reports): backfill and reconcile the resolution label copy hourly`.

## Not in this PR

- The reports cutover (`REPORT_INDEX_READS`), the hidden-reason marking, NIP-77 reconcile.
- The legacy `/api/resolution-labels` raw endpoint, which no current screen calls, stays on the relay.
- Surfacing reconcile health in the UI. The log line carries `added` (labels the copy lacked), `repaired` (stored rows replaced with the relay's copy) the absent count, `rejected` and `offFilter` (frames refused), and `unreadableRows` when the check before certifying found any; a nonzero `added` on a certified copy means publish-time writes were missed, and decertifies it.

Accepted gaps, each with what it would cost if the call is wrong:

- **A relay that caps a page below the walk's page size** (ruling R3): the walk's checks for a page cut off inside one second are measured against the 2000-label page size, so a relay that returns fewer per page could let a walk that missed labels count as complete. The deployed relay's configured limit is above 2000, and the existing relay read path relies on the same assumption. Cost if wrong: a relay reconfigured with a maximum below 2000 could certify an incomplete copy.
- **A relay that ignores `until`** (with R3): the reconcile walk now refuses what such a relay sends (item 26): a full page with nothing new ends it truncated, and a label newer than the page's `until` blocks certification and decertifies. What remains is the R3 case: a relay that answers a page short while it holds older labels still ends the walk complete. The request-path relay read (`pageByUntil` in `shared/relay-pager.ts`) already stops truncated on a full page stuck at its cursor, and takes each cursor from the page's oldest row, so a newer row cannot move it back up; it shares only the R3 assumption. Cost if wrong: a relay that answers short pages would shorten either path, as R3 says.
- **Browser and worker reading different sources while the switch flips** (ruling R4): the browser's label poll and the worker's queue can temporarily use different sources. The next successful poll updates the labels in a visible tab. Open history pages can keep their previous results until reloaded (I8 below).
- **Cron time budget** (ruling R5): the walk is two pages today (about 3 s of CPU). A run that overruns fails safe: it does not certify. Cost if wrong: the copy never certifies. The fix then is a separate hourly cron with a resume cursor.
- **Well-formed tampering of stored JSON** (G3): a row rewritten as valid JSON with different tags passes the read's checks. It needs D1 write access, which could forge moderation decisions anyway. Verifying every signature on every read would cost about 2 s of CPU per queue load.
- **Rows deleted mid-walk** (G4): the count is taken after the walk, so rows deleted during a walk could certify a short copy. No code deletes label rows.
- **A warm isolate after a DROP TABLE** (G6): the isolate remembers its schema step and does not recreate the table, so every index read in that isolate fails with 502 until the isolate recycles or something decertifies the copy (a failed publish-time write does). Loud, never short.
- **A label only the copy still holds** (G7): if the relay lost a label, a fallback to the relay no longer includes it, so its target can return to the queue; the browser keeps its last label answer for up to one 60 s poll. Falling back reads exactly what the relay path reads today.
- **Publish-time write and decertify both fail (a D1 incident)**: the copy may be short until the next complete walk (about two hours at most: the copy is not read once its last complete walk is older than that). A short set fails toward review: a just-resolved report reappears as needing attention; nothing unresolved is hidden. Accepted (Matt, 2026-12-14, ruling R10): a write-ahead marker on every publish is not worth it.
- **A table restored or edited by hand** (I3, operator-only): certify with label A, lose A in a restore, then publish B before the next read. The count is back to the certified one, so the copy answers without A until the next walk, which re-inserts A (if the relay still serves it) and decertifies. If the relay has also lost A, the walk certifies a copy without it, the same set the relay path reads. A restore to just before a publish slips past the count the same way: certify with 100 rows, publish one more, restore to the moment before it, and the copy holds exactly the certified 100, so it answers without the new label until the next walk re-inserts it and decertifies. Only an operator touching the table can cause this, so whoever restores or edits `resolution_labels` by hand deletes `labels_certified_at` in the same change. Cost if wrong: up to about two hours of a short set after a careless restore.
- **A report in neither view while the source changes** (I8): each request picks its source on its own. A label held only in the copy keeps its report out of the queue while the queue reads the copy, and out of resolved history while history reads the relay, so around a switch-on, a decertify or a recertify the report can show in neither view. The queue re-reads on its next poll, but loaded resolved-history pages are not re-read, so a history page loaded during the change omits that report until history is reloaded. Cost if wrong: a moderator misses a handled report in history until they reload it.
- **The window between the relay storing a label and the copy holding it (or being decertified)**: a label the relay has accepted is in the copy only once the publish-time write lands, a few milliseconds after the `OK`. If the relay stores the label but delays or loses its `OK`, the window runs until the publish times out (10 s) and decertifies. The 10 s bound ends at the `OK`: the schema step and the copy write that follow have no deadline of their own, so a slow D1 write keeps the window open past 10 s, until the write lands or fails and the clear runs (or, after a client disconnect, until `waitUntil` ends, when the hourly walk repairs it). With both switches off, a relay rejection now also waits for the D1 clear before the publish answers. A read from another tab in that window misses the label. Cost if wrong: that report shows as needing attention for a poll or two, failing toward review; a rejected publish answers a little later.
- **A key rotated mid-request**: the request resolves its signing key before the index read. If the secret rotates before the read's batch while the certificate still names the old key, the read returns the old key's set once (a 200, not the 502 item 15 gives when the certificate itself moved). The next request reads with the new key, which the certificate does not name, so it reads the relay. Cost if wrong: one queue load filtered by the old key's labels during a rotation.
- **Reconcile after a lost D1 row** (operator action): if rows vanish from `resolution_labels` outside the worker (a restore, a hand edit), the next walk re-inserts the ones the relay still serves and decertifies, and the walk after that overwrites the certified count with what it finds. For a row the relay has also lost, that is a copy without it, the same set the relay path reads. Only an operator touching the table can cause this; see the restore rule above.
- **Publish keepalive limits**: everything from the relay send to the answer keeps working past a client disconnect (`waitUntil`), but a disconnect before the relay send starts (while the request body is read and checked, and the human-review fence is recorded) sends nothing, as if the request had never been made. Cloudflare cancels `waitUntil` work 30 s after a disconnect. The Zendesk sync starts nothing new 25 s after the request arrived, so it fits; a D1 copy write slower than that is the D1-incident case above, and the next walk repairs it.
- **The signer fingerprint is a 48-bit prefix**: `labels_certified_signer` stores the first 12 hex digits of the signing key. It guards against our own key rotation, so the only collision that matters is between two of our own keys: negligible.
- **D1's result size cap, and bytes rather than rows**: the index read selects every label row for the signer in one statement, and D1 caps a result at about 50 MB. The read is bounded by rows, not bytes, and so is the reconcile's memory: each reconcile page holds up to 2000 labels of any size (item 26 says why it takes no byte budget). A label's comment can run to the relay's maximum message size, so a corpus of a few hundred long comments reaches the cap, and the worker's memory, well before 10,000 rows. Revisit at about 10,000 rows or about 20 MB of stored JSON, whichever comes first, checked read-only with `SELECT COUNT(*), SUM(LENGTH(event_json)) FROM resolution_labels`. Over the cap the read fails loudly (502), never short.
- **Unreadable rows** (ruling R6, reversing the earlier skip ruling): an unreadable row now blocks the copy (502 once, then the relay) until the hourly walk repairs it. The walk repairs most such rows, not all: a row the relay no longer has, or one SQLite and `JSON.parse` read differently (two `tags` keys: SQLite takes the first, `JSON.parse` the last, so the repair condition sees a readable row and leaves it), is not repaired. It keeps the walk from certifying and decertifies the walking key's copy (item 24), so reads stay on the relay until someone fixes the row by hand; the log carries `unreadableRows`. Cost if wrong: the relay path for as long as the row stays. One 502 at most, and the resolved set is never short.
- **A relay that acknowledges a label it did not store**: the publish trusts a positive `OK` naming its event (including one with no message, which NIP-01 asks for), then writes its own signed copy. A relay that answers `OK` without storing is misbehaving; the copy then holds a label the relay does not, and the walk keeps that row (rows are never deleted). The label is the worker's own, signed after the human-review fence, so the copy counts a decision a moderator did make. Cost if wrong: that report stays out of New on the index path while the relay path would show it again.
- **A resolution label with a target and no recognised status** (pre-existing): the publish records the human-review fence only for a recognised status (`reviewed`, `dismissed`, `no-action`, `false-positive`), but the reducer counts any resolution label that names a target, on either path. Nothing in the app sends one. The copy gives such a label a lasting local copy; it does not change what counts. Cost if wrong: a hand-made publish could mark a report handled without a review record.
- **What a rollout check covers, and how fast a tab sees a change**: `label_source` is reported per request, and each route reads a different amount: the queue walks reports, resolved history reads one report page per request, and the label poll reads no reports. A fallback answer can carry different targets, a different `oldest_covered` and `truncated: true`. The label poll runs every 60 s only in a visible tab: TanStack Query pauses it in a background tab and focus refetch is off, so a tab returning from the background can show labels older than a minute until its next poll. Cost if wrong: a check made on one route says nothing about the others; a background tab lags by more than a poll.

## Interaction with open PR #492

PR #492 adds `listAt` to `LabelTarget` inside `reduceLabelsToTargets`. The index read reuses that reducer, so it picks `listAt` up unchanged. Whichever PR merges second rebases onto the other. No code here depends on `listAt`.

## Rollout (each step a separate go from Matt)

1. Deploy with both switches off. Moderators see no change. Internal differences: a resolution-label publish whose copy write or relay send fails now also clears the copy's certificate (harmless while it is uncertified, and needed so a certificate never outlives a missed label); a schema failure on the queue or resolved-history read answers a generic 502 instead of 500; a publish counts only the relay's array `OK` for its own event, answers 400 to a body that is not a JSON object, has malformed `tags`, `content` or `created_at`, or is a resolution label with an `expiration` tag or a valueless `e` or `p` tag, and keeps its whole chain (relay send, copy write, human-review mark, Zendesk sync) alive past a disconnect; and a bad resolved-history cursor answers 400 before any D1 work.
2. Turn on sync. Within an hour, the backfill certifies the copy. Then check, read-only: the row count by source, `labels_certified_at`, `labels_last_ok_at`, and the log line.
3. Turn on reads. Confirm `label_source: "index"` in the responses of `/api/resolution-label-targets`, the queue (`/api/reports?needs_attention=1`) and resolved history (the browser's network tab). That field is the check: an empty worker log cannot prove the copy was read.
4. Roll back: set reads to `"false"` and redeploy. The copy stays and keeps reconciling. (Setting sync to `"false"` also sends reads back to the relay and stops the hourly walk. It keeps an existing certificate, but with no walk refreshing `labels_last_ok_at` the certificate goes stale within two hours; after that, turning sync back on reads the relay until the next complete walk.)
