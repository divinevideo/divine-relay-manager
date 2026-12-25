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

- Report counts group the visible local index by target using recorded handling and arrival times. The watcher must be connected with a recent heartbeat and a completed restart catch-up. Planned stops leave report counts unknown without paging for the stop itself. It cannot certify historical completeness. The Reports screen also checks resolution labels and relay bans. Its visible total can differ. Check both report views. A hold can outlive its report. Use **Inspect open holds** for the full target reference, even if Pending review has no matching report. This list covers holds only. A response to a hold does not settle an unrelated priority report.
- Report counts become unknown above 10,000 visible indexed reports, 8 MiB of event JSON, or 25,000 summarized decision rows for current targets and open holds. Quarantine becomes unknown at 1,000 indexed entries or with incomplete initialization and existing cases. Investigate capacity before depending on these limits.
- Age deadlines include overdue and unpaused active cases due in 48 hours. Timers include overdue active suspensions, lifts in progress and pending account restoration. Private counts include only incomplete, unredacted local intake.
- Notice and terminal job issues cover seven days. Pending or running jobs idle for more than 30 minutes stay visible regardless of age. Ticket counts cover locally open links only. This view cannot establish live replies, appeal status or delivery to a person.

## Alert setup and rehearsal

Outbound Today delivery is off by default. Confirm two independent recipients and coverage hours first. In a test environment, configure the existing primary `SLACK_WEBHOOK_URL` and a separate `TODAY_BACKUP_WEBHOOK_URL` as HTTPS webhook secrets accepting a JSON text field. Set `TODAY_ALERTS_ENABLED` to the exact string `true` to enable Today delivery. This flag has no effect on existing notifications. A configured destination is not a delivery receipt.

- The scheduler groups unacknowledged signals into a generic message per channel. Failure or a missing primary makes backup due immediately. Otherwise backup becomes due after 15 minutes. Failed sends retry on later ticks. Delivery is at least once. A destination accepting a request does not prove a human saw it.
- Sign in and acknowledge only when taking responsibility. Acknowledgment applies to the current alert generation and never changes a case or the watcher. A rise or a fresh positive count four hours after acknowledgment starts a new generation. A known zero clears it. Unknown preserves the last incident. Replacement cases can leave the total unchanged, so continue manual checks. Alert rows hold current state, not a historical audit ledger.
- Rehearse with synthetic records. Verify primary receipt, leave an alert unacknowledged through escalation, simulate a failed primary, confirm backup receipt, then acknowledge and verify the work stays visible. Confirm a new rise alerts again. Interrupt collection and check that stale data cannot look empty. A missing scheduler cannot page through itself. Use independent monitoring and a named manual backup.
- Before enabling delivery elsewhere, verify receipts with each recipient and check for existing open incidents. To stop outbound Today delivery, remove the enable flag. The dashboard continues collecting.

For a two-week trial, record daily review minutes, oldest actionable work, missed alerts, corrections, appeals and incomplete checks separately from case evidence. Compare similar cases with and without preparation. Revert to manual review if urgent routing fails. Escalate any uncovered hours or growing backlog to the backup.
