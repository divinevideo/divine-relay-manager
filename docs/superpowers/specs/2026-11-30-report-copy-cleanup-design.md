# Report copy cleanup (light) design

Short design for a small change. Builds on the report index design (`2026-11-24-report-index-design.md`), whose retention rules it implements for the copies PR #457 started storing.

## Intent

PR #457 stores a copy of every report Relay Manager handles (`report_index`), including the report body and the reporter's pubkey. Reviewers accepted that on the condition that disposal follows soon: a report the relay stops serving must not live on in our copy indefinitely. The planned disposal sat inside a larger step (backfill, five-minute and hourly re-reads of every report) that, with NIP-77 off in production, would re-read every report on the relay hourly. Matt chose the light path (2026-11-30): keep the promise now with almost no relay load, and plan the larger step later on measured numbers.

## Goals

- Every stored report the relay stops serving is either kept and marked (reporter banned or suspended) or erased within about 37 days.
- Relay load stays negligible: 10 point reads a day until the table passes 17,500 live rows, then a seventh of the live rows a day in reads of 250 ids.
- Never erase or mark on an unconfirmed read.

## Non-goals

- No backfill of past reports, no incremental or full re-reads, no certification, no label backfill, no NIP-77. Those stay in the plan's PR 2, to be re-planned once NIP-77 is on and measured.
- No queue or UI change. Marked rows are not read by anything yet (PR 3).
- No early drop of handled rows (needs certified labels, which this change does not build).

## Anti-goals

- Erasing a report because the relay was slow, down, or answered a read it did not finish.
- A mass erase caused by a relay or config fault that makes many reports look absent at once.
- Adding steady relay load.

## Constraints (from the report index design, Matt's decisions)

- Reporter later banned or suspended: keep the report and set `hidden_reason` (`reporter_banned`, `reporter_suspended`; banned wins).
- Relay stops serving a report and we cannot tell why: keep it up to 30 days marked `unknown`, then erase it.
- Deleted (NIP-09) or vanished (NIP-62) reports should be dropped at once, but Relay Manager cannot tell them apart from other absences today, so they fall under `unknown` (design line 113).
- Relay reads: patient timeouts, no retries; a failed read waits for the next run.

## Approaches considered

- **A. Daily exact-ID lookup of stored reports (chosen).** Small, cheap (`ids` filters are served from the relay's id-ordered read model, `relay_events_by_id`), covers exactly the rows that need disposal.
- **B. The planned step as written.** Full re-read hourly until NIP-77 is on: heavy on a strained relay.
- **C. Planned step with a daily re-read.** Moderate load of unknown size (total report count not measured).
- **D. Wait for NIP-77.** No disposal until then; breaks the condition reviewers accepted.

## Design

- **When:** from the existing five-minute cron, after the other D1 jobs and before catch-up, gated to once per 24 hours by a `report_index_meta` key (`cleanup_last_attempt_at`), stamped before the run so a failure still waits a day.
- **What it checks: a weekly rotation over every live row (Matt, 2026-11-30).** Live rows (`erased_at IS NULL`) are walked in `rowid` order, starting after a cursor stored in `report_index_meta` key `cleanup_cursor_rowid`. At the end of the table the walk wraps to the start, and it stops at the cursor's starting point, so no row is checked twice in one run. Each run checks at most `max(2,500, ceil(live / 7))` rows, where `live` is a count of live rows taken at the start of the run. At or under 2,500 live rows every row is checked every day. Above that, every live row, kept rows included, is checked about once every 7 days. The cursor moves in the same D1 batch as each confirmed chunk's writes, so a run that stops (an unconfirmed chunk or a throw) resumes next day after the last committed chunk. Served rows are never erased, so the live set only grows (about 58 a day at the measured volume); the per-run limit grows with it, which is why there is no fixed cap.
- **Rotation slack:** "about once every 7 days" has two small gaps. New reports arriving during a rotation join its far end, so a row can wait up to one extra day once the table is past 17,500 live rows. A run that fails or stops early delays the rotation by the rows it did not reach. `report_index` has a TEXT primary key, so `rowid` is implicit: rows are never deleted, so it is never reused, but a SQLite `VACUUM` may renumber it, which moves where the walk resumes for one pass. None of these erases anything on its own; each only delays a check.
- **Lookup:** REQ `{ ids: [...], kinds: [1984], limit: n }`, with `n` equal to the chunk's id count, in chunks of 250 via the existing `queryRelay`. A chunk counts only if it reached EOSE (`success: true`). Returned events are signature-verified and kind-checked. Any unconfirmed chunk ends the run with no marks or erasures for the rows that chunk covered.
- **Seen:** stamp `last_seen_at = now` and clear `hidden_reason` (a report the relay serves again is no longer hidden). Erased rows are never restored.
- **Absent:** read `listbannedpubkeys` and `listsuspendedpubkeys` once per run, and again after the lookup of any chunk that would erase (a row is erased only when neither read names its reporter, and an unreadable re-read marks and erases nothing for the rest of the run), and match the reporter's pubkey exactly, byte for byte, as funnelcake enforces bans and suspensions (see `readPubkeyBan` in `nip86.ts` and `readSuspensionEntry` in `suspended-content.ts`): a row in another case hides nobody, so it must not explain an absence. If either read fails, or a list has an entry with no readable pubkey, mark nothing and erase nothing this run; seen rows are still stamped. Erasing a row as `unknown` without knowing whether its reporter is banned could destroy a row this design keeps. Reporter banned → `reporter_banned`; suspended → `reporter_suspended`; otherwise `unknown`.
- **Erase:** For `unknown` rows that an earlier run already marked `unknown` and whose `coalesce(last_seen_at, indexed_at)` is over 30 days old, set `erased_at`, `erased_reason = 'unknown_expired'`, `event_json = NULL`, and `reporter_pubkey = ''`. Clear `target_type` and `target_id` and delete the row's `report_index_refs`. Later writes cannot restore those refs. Banned and suspended rows are kept. Requiring the earlier mark means a single miss never erases: a row not yet checked (no `last_seen_at`, so its clock runs from `indexed_at`) or one whose reporter was just unbanned is marked first and erased no sooner than its next check.
- **No mass-absence stop and no alert (Matt, 2026-11-30).** A short relay fault cannot erase a report the relay still serves: erasure needs 30 days with no confirmed sighting, and every served report is re-stamped at each check, at least weekly, so a fault only mislabels rows as `unknown` until the next good check clears them (nothing reads the labels yet). To erase a served report, a fault would have to cover every check of it from the first one after its last stamp (at most 7 days later) to the first one past 30 days, so it would have to last more than about 23 days. That holds when the checks before the fault were healthy. After a long gap with no confirmed sighting (such as the first run after rollout for rows indexed over 30 days earlier), two consecutive false misses, one to mark and one to erase, are enough. We have no basis yet for an alert threshold, so the run logs evidence instead.
- **Logging:** one summary per completed run with checked, seen, newly absent, absent by reason (banned, suspended, unknown), unmarked (absent rows left unmarked because a list could not be read), cleared, and erased, plus the count of chunks that did not confirm, `live` (live rows at the start of the run) and `rotating` (the per-run limit was below `live`, so the run covered only part of the rotation). Exceptions log only the error name. No report bodies or pubkeys in logs.

## Baseline measurement (2026-11-30)

One-time, read-only lookup of every report id in production `report_arrivals` (553 ids, first seen 2026-11-19 to 2026-11-30) against `wss://relay.divine.video` with `{ ids, kinds: [1984], limit }`, `limit` equal to the chunk's id count, in chunks of 250. Every chunk reached EOSE.

- 550 still served, 3 absent (0.5%), at most 1 absent per arrival day.
- Relay result cap: the two chunks of 250 returned 248 and 249 events and the last chunk of 53 returned 53, so production answers at least 249 events per REQ. Funnelcake's default `max_limit` is 5,000 (`crates/relay/src/config.rs`) and `divine-iac-coreconfig` sets no `MAX_LIMIT` override. A cap below the chunk size would make served reports look absent every day; this evidence says chunks of 250 are clear of it.
- Not verified: whether reports copied in from other relays, or relay-side pruning, can make a report absent. Neither showed up as a pattern here.

## Calls I made (for Matt to check)

- `last_seen_at` is stamped by a confirmed exact-ID lookup, not only by a full reconcile as the index design describes. Same meaning for retention: the relay confirmed it serves the report.
- Unknown rows are kept the full 30 days; the "drop earlier once handled" rule waits for certified labels.
- Runs once a day rather than hourly, and checks each row at least weekly rather than daily once the table is large: disposal within about 37 days instead of 30 (30 days from the last sighting, plus up to 7 days until the row's next check), at a small fraction of the reads.
- Reporters who deactivated or chose Divine-only fall under `unknown` and are erased after 30 days, though the index design keeps them marked. Relay Manager cannot tell them apart until the relay-side report read exists. This is the index design's accepted fallback, restated here so it is visible.
- **Weekly rotation instead of an oldest-first capped selection (Matt's decision, 2026-11-30).** The first version checked at most 2,500 rows a run, erasure-clock rows first and kept rows last, on the reasoning that 2,500 covered about 30 days of reports. That reasoning was wrong: served rows are never erased, so the live set grows by about 58 a day and passes 2,500 within about six weeks. From then on the cap would have been permanent, served rows rechecked ever less often (shrinking the margin against a relay fault with no sign in the log), and kept rows never rechecked at all, so a kept row whose reporter was later unbanned would have kept its body and pubkey indefinitely. The rotation covers every live row, kept rows included, at least weekly. Cost: up to about 6 more days before disposal than daily checks would give, and relay reads that grow with the table (a seventh of the live rows a day) once it is past 17,500 rows.
- Chunks of 250 ids (the size the baseline confirmed against production) and a per-run floor of 2,500 rows, so 10 relay reads a day until the table passes 17,500 live rows.
- An extra log field, `unmarked`, so a list read failure shows in the run's one log line.
- The daily gate is claimed in one atomic write (an upsert that only succeeds when the last attempt is a day old), so two overlapping cron runs cannot both go ahead.

## Left to the builder

Exact log wording, test structure, and where the code lives (a new module beside `report-index.ts` is the natural fit).
