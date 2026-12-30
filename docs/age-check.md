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
