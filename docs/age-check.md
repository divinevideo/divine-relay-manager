# First contact on a reported age case

The first contact asks whether the person is 16 or older and directs them to Support. It does not request a birth date, an identity document or a photo. A moderator still evaluates the report, verifies any response through Support and decides what to do. No response, a self-declaration or a successful dispatch is never proof of age. The automation neither restricts nor clears accounts and does not start or reset the restriction response clock.

## Rollout

1. Leave `AGE_CHECK_FROM` unset until the fixed `ACCOUNT_AGE_CHECK` action in divine-moderation-service is live and Trust & Safety has reviewed the text and confirmed the Support inbox. Verify the current Worker and Pages versions in the intended environment. Check that the Age review queue shows delivery badges.
2. In an isolated environment use a test account, stub dispatch and a synthetic report. Set `AGE_CHECK_FROM` to the UTC activation instant in the form `YYYY-MM-DDTHH:mm:ssZ` on the Relay Manager Worker including its ReportWatcher. Check the message and the queue before approving production activation. Each environment needs its own start time.
3. Remove the variable to stop new intake and scheduled dispatch. A handoff already in flight may complete. On restart set a new start time so queued cases created before it go to manual review. Leave the additive columns in place on rollback. Migration 0031 and runtime schema creation are alternatives for the same columns.

Only new cases from recent public or private reports enter the queue. The source report must be at or after activation and less than a day old at intake. Public reports must be verified and recorded with one direct account target and no conflicting sensitive signal. Private intake must set `directAgeReport` to confirm a single, unambiguous account report without message evidence and a timestamp from the original message. A receipt timestamp alone is insufficient. Catch-up never messages the existing case backlog. The five-minute task considers one oldest queued case at a time. It leaves uncertain classifications, protected accounts, self-reports, recent repeat cases, inactive accounts, relay bans and suspensions, unavailable relay checks, accounts without Keycast confirmation and cases with human activity to moderators. The pilot permits at most one attempted contact per reporter per day. Existing report handling and moderator restriction messages continue separately.

## Moderator handoff

- **Age question queued** means pending examination. Check scheduler health and the activation setting if the queue grows.
- **Age question sent** means the service confirmed dispatch. Check Support for a reply. There is no read receipt.
- **Manual age review** or **Age question not sent** calls for a moderator to check eligibility and decide whether outreach is appropriate.
- **Check age question delivery** covers an in-flight, interrupted or uncertain attempt. Check the conversation and Support before contacting the person. There is no automatic repeat.
- Cases without a badge follow the existing review process.

This read-only query counts open report cases by contact outcome. A missing status includes pre-rollout cases. These numbers do not measure responses or confirmed ages.

```sql
SELECT coalesce(age_check_status, 'outside_queue') AS outcome, count(*) AS cases
FROM age_review_cases
WHERE created_via IN ('report', 'private_report') AND state = 'open_reported'
GROUP BY 1;
```

## Support follow-up

In Age review, **Check Support #123** points to a possible reply. Verify the requester and read the ticket in Support before acting. **Check Support · 48h without a match** means there is no matching ticket on file after 48 hours. Check email and other channels too. Either badge moves a case ahead of routine work in the list, after urgent cases and appeals. Search keeps its existing order. The 48 hours is a queue preference only. Nothing sends another message or changes an account, deadline or moderation decision.

### Optional ticket matching

1. Apply migration 0032 after 0031 or use the Worker's schema bootstrap. Do not apply the same column twice. Leave the new Worker secret `ZENDESK_AGE_CHECK_WEBHOOK_SECRET` unset to disable matching. The 48-hour cue works without a webhook.
2. In staging, configure a separate webhook for new Support tickets classified as responses to the age question. Use the dedicated `age_check_response` tag and exclude parent, consent and general abuse tickets. On creation or when Support adds the tag, send a POST to `/api/zendesk/age-check-reply` with `{"ticket_id":"{{ticket.id}}"}`. Set the webhook's `X-Webhook-Key` to the new environment-specific secret. Keep the parent webhook and its secret separate. Send no comment, email address or age in the webhook.
3. Use a synthetic sent case and a later test ticket. Verify that one badge appears, duplicate delivery leaves the version unchanged, and an unrelated requester produces no match. Verify that the account, parent ticket, state and deadlines stay unchanged. Check the Support trigger and the dashboard before production rollout. Disable the trigger and remove its secret to stop new matching.

The Worker reads the [ticket](https://developer.zendesk.com/api-reference/ticketing/tickets/tickets/) and [requester](https://developer.zendesk.com/api-reference/ticketing/users/users/) using the existing Support credentials. A candidate needs a public comment, a ticket opened by the end user after the recorded outreach attempt, and an exact requester external ID matching the account's npub on one open reported case with confirmed dispatch. The mapping is a lead only. Replies on older threads, missing identities and ambiguous matches need manual review. Only the first matching ticket number is saved. Case redaction removes it. A match increments the case version so a stale moderator action can be caught. A successful webhook response does not reveal whether an account has a case. Retry a 503 after checking the integration.
