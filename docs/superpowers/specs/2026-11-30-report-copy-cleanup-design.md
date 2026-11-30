# Report copy cleanup (light) design

Short design for a small change. Builds on the report index design (`2026-11-24-report-index-design.md`), whose retention rules it implements for the copies PR #457 started storing.

## Intent

PR #457 stores a copy of every report Relay Manager handles (`report_index`), including the report body and the reporter's pubkey. Reviewers accepted that on the condition that disposal follows soon: a report the relay stops serving must not live on in our copy indefinitely. The planned disposal sat inside a larger step (backfill, five-minute and hourly re-reads of every report) that, with NIP-77 off in production, would re-read every report on the relay hourly. Matt chose the light path (2026-11-30): keep the promise now with almost no relay load, and plan the larger step later on measured numbers.

## Goals

- Every stored report the relay stops serving is either kept and marked (reporter banned or suspended) or erased within about 31 days.
- Relay load stays negligible: a handful of point reads a day.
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
- **What it checks:** live rows (`erased_at IS NULL`), capped per run. Rows with an erasure clock running (`hidden_reason` NULL or `unknown`) come first, oldest `coalesce(last_seen_at, indexed_at)` first; kept rows (`reporter_banned`, `reporter_suspended`) come after them, in the same order. Kept rows are never re-stamped, so plain oldest-first ordering would put them at the head of every run, where enough of them would crowd served rows out of the cap and let their 30-day clocks run out.
- **Lookup:** REQ `{ ids: [...], kinds: [1984], limit: n }`, with `n` equal to the chunk's id count, in chunks of 250 via the existing `queryRelay`. A chunk counts only if it reached EOSE (`success: true`). Returned events are signature-verified and kind-checked. Any unconfirmed chunk ends the run with no marks or erasures for the rows that chunk covered.
- **Seen:** stamp `last_seen_at = now` and clear `hidden_reason` (a report the relay serves again is no longer hidden). Erased rows are never restored.
- **Absent:** read `listbannedpubkeys` and `listsuspendedpubkeys` once each per run and match the reporter's pubkey exactly, byte for byte, as funnelcake enforces bans and suspensions (see `readPubkeyBan` in `nip86.ts` and `readSuspensionEntry` in `suspended-content.ts`): a row in another case hides nobody, so it must not explain an absence. If either read fails, or a list has an entry with no readable pubkey, mark nothing and erase nothing this run; seen rows are still stamped. Erasing a row as `unknown` without knowing whether its reporter is banned could destroy a row this design keeps. Reporter banned → `reporter_banned`; suspended → `reporter_suspended`; otherwise `unknown`.
- **Erase:** `unknown` rows whose `coalesce(last_seen_at, indexed_at)` is over 30 days old: set `erased_at`, `erased_reason = 'unknown_expired'`, `event_json = NULL`, `reporter_pubkey = ''`, and delete the row's `report_index_refs`. Banned and suspended rows are kept.
- **No mass-absence stop and no alert (Matt, 2026-11-30).** A short relay fault cannot erase a report the relay still serves: erasure needs 30 days with no confirmed sighting, and every served report is re-stamped daily, so a fault only mislabels rows as `unknown` until the next good run clears them (nothing reads the labels yet). Only a fault lasting a month could cause wrong erasures. We have no basis yet for an alert threshold, so the run logs evidence instead.
- **Logging:** one line per run with checked, seen, newly absent, absent by reason (banned, suspended, unknown), unmarked (absent rows left unmarked because a list could not be read), cleared, and erased, plus the count of chunks that did not confirm and whether the run was capped (more live rows than the cap). No report bodies or pubkeys in logs. This is the evidence trail if absences ever look wrong.

## Baseline measurement (2026-11-30)

One-time, read-only lookup of every report id in production `report_arrivals` (553 ids, first seen 2026-11-19 to 2026-11-30) against `wss://relay.divine.video` with `{ ids, kinds: [1984], limit }`, `limit` equal to the chunk's id count, in chunks of 250. Every chunk reached EOSE.

- 550 still served, 3 absent (0.5%), at most 1 absent per arrival day.
- Relay result cap: the two chunks of 250 returned 248 and 249 events and the last chunk of 53 returned 53, so production answers at least 249 events per REQ. Funnelcake's default `max_limit` is 5,000 (`crates/relay/src/config.rs`) and `divine-iac-coreconfig` sets no `MAX_LIMIT` override. A cap below the chunk size would make served reports look absent every day; this evidence says chunks of 250 are clear of it.
- Not verified: whether reports copied in from other relays, or relay-side pruning, can make a report absent. Neither showed up as a pattern here.

## Calls I made (for Matt to check)

- `last_seen_at` is stamped by a confirmed exact-ID lookup, not only by a full reconcile as the index design describes. Same meaning for retention: the relay confirmed it serves the report.
- Unknown rows are kept the full 30 days; the "drop earlier once handled" rule waits for certified labels.
- Runs once a day rather than hourly: disposal within about 31 days instead of 30, at a twenty-fourth of the reads.
- Reporters who deactivated or chose Divine-only fall under `unknown` and are erased after 30 days, though the index design keeps them marked. Relay Manager cannot tell them apart until the relay-side report read exists. This is the index design's accepted fallback, restated here so it is visible.
- Kept rows go after rows with an erasure clock running when the run is capped. Cost if wrong: a kept row whose reporter is later unbanned stays marked longer before a run reaches it. Nothing is wrongly erased, because the rows that can be erased are always checked first.
- Chunks of 250 ids (the size the baseline confirmed against production) and a cap of 2,500 rows per run, so at most 10 relay reads a day. 2,500 covers about 30 days at the measured ~58 reports a day, with headroom for kept rows.
- An extra log field, `unmarked`, so a list read failure shows in the run's one log line.
- The daily gate is claimed in one atomic write (an upsert that only succeeds when the last attempt is a day old), so two overlapping cron runs cannot both go ahead.

## Left to the builder

Exact log wording, test structure, and where the code lives (a new module beside `report-index.ts` is the natural fit).
