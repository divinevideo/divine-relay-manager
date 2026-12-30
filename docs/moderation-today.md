# Running a moderation shift with Today

Open **Today** at handoff and between cases. Check the selected environment, the check time and report intake first. If the page is stale, a source says **Unknown**, or alert delivery is unconfirmed, use the original queues and make a manual handoff. A stopped watcher stays stopped. Refresh reads the last scheduled snapshot. It does not run a scan.

1. Check sensitive holds and priority reports in Reports, including Pending review and previously handled targets. Check quarantine separately. Confirm current visibility before deciding. A report is an allegation.
2. Check deadlines in Age review and verify replies in the support system. Inspect suspension follow-ups. Check unfinished private handoffs with the receiving operator. A successful handoff says nothing about completion downstream.
3. Review new evidence against earlier decisions. The report brief uses information already on screen. The human verifies the target, context and consequences and makes every decision.
4. Inspect failed or uncertain notices, stalled or partially failed jobs, and open ticket links. Inspect requires a verified login and reads live records, 20 at a time, oldest first. Rows may move between pages. Check the original operation and current state before retrying anything. A recorded problem may already have been fixed. Missing records, including a failed timer write, cannot be detected from these tables alone.
5. Check the separate private review and appeal queues even when all local counts are zero. Confirm who covers the next shift and who will take an urgent escalation.

## Getting help from an agent

**Copy agent brief** places a checklist request and a fresh aggregate snapshot on the clipboard. Use only with an approved internal assistant. Keep case data, links, messages, screenshots, account identifiers, notices and credentials out of its context. The assistant can prioritize checks and compare snapshots. It cannot determine who violated a rule or whether a case is safe to close.

For scheduled internal reads, configure a unique Worker secret named `TODAY_READ_KEY` for the selected environment. Have a trusted connector call `GET /api/internal/today` over a service binding with `X-Today-Key`. Keep the secret in the connector, outside prompts, browsers and logs. Keep the existing edge policy in place. Never give a general agent an admin key or a shared Access session. Without the dedicated secret this reader is off. Remove the secret to revoke it.

The response contains only `checkedAt`, `stale`, `watcher` and fixed `metrics`. Each metric is null or contains a count and an optional oldest time. Times are UTC epoch milliseconds. For age deadlines and quarantine, the time is the earliest deadline. Treat unknown as work to verify. Never sum the lanes or infer completed cases from a change in totals. Keep the environment name with the scheduled job. The reader has no alert references or write operations.

## Interpreting the snapshot

The existing five-minute schedule stores one snapshot. Data over 12 minutes old or from the future becomes unknown. Missing tables and failed queries leave the affected counts unknown. Storage is initialized by the scheduler. Reads do not bootstrap tables or repair stalled jobs.

- Report counts group the visible local index by target using recorded handling and arrival times. The **Report candidates** link selects **First Received**, using arrival time with creation time as fallback. **Oldest First** still orders by creation date. The queue keeps separate sections and places banned items last. The watcher must be connected with a recent heartbeat and a completed restart catch-up. The watcher tries to record a coverage warning when a live arrival or report body write fails. Check the original relay feed during a gap. See the recovery procedure below. Never replay enforcement to clear a marker. Planned stops leave report counts unknown without paging for the stop itself. It cannot certify historical completeness. For post reports, a dated author ban counts only when all reports for the post agree on its author; for list reports, it uses the list address author. An unban (`unban_user` or `allow_user`) or reopen cancels that evidence; unbans that write no decision row (such as `/api/moderate` `allow_pubkey` or a failed audit write) cannot be seen here. An account's age-review decision settles only earlier under-16 reports, leaving sensitive and other priority signals open (decide the target itself if an alert remains open after an account action). The Reports screen also checks resolution labels and live relay bans. Its visible total can differ. Check both report views. A hold can outlive its report. Use **Inspect open holds** for the full target reference, even if Pending review has no matching report. This list covers holds only. A response to a hold does not settle an unrelated priority report.
- Reports without a group target stay in the visible totals. They cannot be resolved through a target action and do not trigger repeating alerts. Use **All** for ordinary reports without a target. For sensitive signals open **Pending review**. Its Grouped view has a **Show ungrouped reports** button that resets the filters and opens All.
- Report counts become unknown above 10,000 visible indexed reports, 8 MiB of event JSON, or 25,000 summarized decision rows for current targets and open holds. Quarantine becomes unknown at 1,000 indexed entries or with incomplete initialization and existing cases. These limits cap returned data. The hold query still ranks historical state transitions, the missing report check can scan all receipts and the aggregate predicates must inspect qualifying rows. Monitor scheduler duration and D1 rows read as those tables grow. Any capacity breach requires a manual sweep and a change to indexing or capacity before relying on the counts again.
- Age deadlines include active cases overdue or due within 48 hours. An open appeal uses the moderator's deadline even when the person's response clock is paused. Without an appeal, only an unpaused deadline counts. Unreadable appeal deadlines or restricted response clocks also require a check. Check these manually. Only known deadlines contribute to the displayed time. Above 10,000 active cases the deadline count is unknown. Timers include overdue active suspensions, lifts in progress, pending account restoration and lifts with recorded restoration errors. Inspect the last group even if an alert was delivered. These rows can remain until the underlying record changes. Confirm actual login state before taking any action. Private counts include only incomplete, unredacted local intake.
- Notice attempts and terminal job issues cover seven days. The notice list also includes exhausted or expired timer restoration sends until their state changes, even if an alert was delivered. The two records can refer to the same attempt. Pending or running jobs idle for more than 30 minutes stay visible regardless of age. Ticket counts cover locally open links only. This view cannot establish live replies, appeal status or delivery to a person.

## When report coverage is incomplete

**Check the relay and native queues directly.** Arrange manual coverage and notify the platform owner. Look for missing arrivals, unreviewed holds, failed effects and missing age cases. A report can have been acted on even though its receipt is absent. Verify the actual outcome before deciding what to do. Never replay enforcement just to clear a warning.

Today checks for receipts without a corresponding report index entry, including receipts created before the index existed. A tombstone still counts as an entry. Investigate unmatched receipts even when the watcher has caught up. A complete index match removes this particular warning on the next valid pass.

When a verified live report arrives without a database binding or the arrival or report body write fails, the watcher tries to flag the UTC day the error was observed. A separate reference write failure is logged and does not set that marker. Today reads the report body directly. When catch-up steps past a second it could not enumerate it flags that second. These private storage markers contain no report content. If marker storage also fails, the watcher remembers the gap in memory and attempts to persist a general warning during the next coverage check. Eviction before that succeeds can lose the warning. A healthy reading cannot prove the full history was captured.

While a warning persists, report totals stay unknown. If the current connection and index checks otherwise succeed, known actionable sensitive and priority work can still trigger alerts. Partial observations can raise an incident count. Only a complete observation can lower the count or close an incident. Missing reports may never trigger their own alert. If the connection, catch-up or query fails, even that partial view is unavailable. Missing coverage has its own alert when delivery is enabled.

The platform owner should compare an independent, complete source for the affected interval against receipts, index entries, handling outcomes and follow-up records. Widen the interval for delayed deliveries, day boundaries or an unknown gap. Keep the warning if coverage cannot be established. Removing only the reconciled markers requires a separately reviewed, scoped Durable Object migration. No acknowledgment, restart or dashboard action clears them.

Today does not repair records, change the watcher's retry policy or defer moderation. Existing intake failures still require investigation. Disable Today delivery independently if needed. Rolling back the dashboard and its collection removes this visibility, so keep manual checks in place.

## Before relying on report counts

Have the platform owner check the inventory size in each intended environment using approved read-only access. These queries return aggregate values only.

```sql
SELECT count(*) AS visible_reports,
       coalesce(sum(length(CAST(event_json AS BLOB))), 0) AS visible_bytes
FROM report_index WHERE erased_at IS NULL AND hidden_reason IS NULL;

SELECT count(*) AS unmatched_receipts
FROM report_arrivals a
WHERE NOT EXISTS (SELECT 1 FROM report_index r WHERE r.report_id = a.report_id);
```

Even one unmatched receipt makes all four report counts unknown. Retained tombstones count as matches. Keep manual coverage until the discrepancy is understood.

Above 10,000 reports or 8,388,608 bytes, keep the manual sweep and leave delivery off until a larger inventory can be handled. A growing retained history can push the deployment past either cap permanently. Even below the limits, check for a fresh complete snapshot, compare it with the source queues, check the browser clock and measure rows read and schedule duration. Validate query plans on the intended database. Local plans depend on engine version and data. Never remove case records to fit these limits.

## Alert setup and rehearsal

Outbound Today delivery is off by default. Confirm two independent recipients and coverage hours first. In a test environment, configure the existing primary `SLACK_WEBHOOK_URL` and a separate `TODAY_BACKUP_WEBHOOK_URL` as HTTPS webhook secrets accepting a JSON text field. Set `TODAY_ALERTS_ENABLED` to the exact string `true` to enable Today delivery. This flag has no effect on existing notifications. A configured destination is not a delivery receipt.

- The scheduler groups unacknowledged signals into a generic message per channel. Failure or a missing primary makes backup due immediately. Otherwise backup becomes due after 15 minutes. The next successful check handles each due delivery, so allow for scheduler jitter. Failed sends retry on later ticks. Each successful channel repeats after four hours while the alert remains unacknowledged. The message count covers that delivery batch. Delivery is at least once. A destination accepting a request does not prove a human saw it.
- Sign in and acknowledge only when taking responsibility. Acknowledgment applies to the current alert generation and never changes a case or the watcher. A rise or a fresh positive count four hours after acknowledgment starts a new generation. A known zero clears it. Unknown preserves the last incident. Replacement cases can leave the total unchanged, so continue manual checks. Alert rows hold current state, not a historical audit ledger.
- Rehearse with synthetic records. Verify primary receipt, leave an alert unacknowledged through escalation, simulate a failed primary, confirm backup receipt, then acknowledge and verify the work stays visible. Confirm a new rise alerts again. Interrupt collection and check that stale data cannot look empty. A missing scheduler cannot page through itself. Use independent monitoring and a named manual backup.
- Before enabling delivery elsewhere, verify receipts with each recipient and check for existing open incidents. To stop outbound Today delivery, remove the enable flag. The dashboard continues collecting.

For a two-week trial, record daily review minutes, oldest actionable work, missed alerts, corrections, appeals and incomplete checks separately from case evidence. Compare similar cases with and without preparation. Revert to manual review if urgent routing fails. Escalate any uncovered hours or growing backlog to the backup.
