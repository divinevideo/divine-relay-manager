# Age-review decisions handle the account's under-16 reports

## Why

Restricting an account from an under-16 report (#516), or restricting, clearing or denying it on the
Age Review screen, leaves every under-16 report about that account showing as new in the Reports
queue. The case update writes no moderator decision, and an under-16 report usually targets a post,
whose handling the queue keys to the post and not to the account. Moderators see reports someone
already acted on, and can act on them twice. Rabble asked for the pieces to be connected.

## Goals

- When a moderator restricts, clears or denies an age-review case, every under-16 report about that
  account filed before the decision counts as handled, wherever it was acted on.
- Reports filed after the decision stay new, by the existing dated rule (#324).
- Only under-16 reports are affected. A CSAM, nudity or any other report on a restricted account's
  post keeps its own handling.
- The restrict toast says when the age-review instructions were dropped from the message.

## Non-goals

- Zendesk reporter tickets (#190): waiting on the Zendesk trigger change #190 names, and on its
  assignee.
- Messages to the reporter, or to the person on clear/deny: separate pieces.
- The worker's attention feed: it already leaves author rules to the screen (it is an upper bound).

## Approaches

1. **Mark only the report acted from.** The restrict writes a decision on that report's target.
   Simple, but the account's other under-16 reports stay new, and the case screen has no report.
2. **Account-level rule for under-16 reports (chosen).** The case update writes a decision on the
   account; the queue counts that decision for an under-16 report on any of the account's posts,
   the way it counts an author's ban today. One rule covers both screens and every report.
3. **Write a decision on every under-16 report's target.** The worker has no index of reports by
   author, and a report arriving later would need its own write.

## Design

- **Worker** (`handleUpdateAgeReviewCase`): after the compare-and-swap, entering a restricted state,
  `cleared` or `denied_closed` writes one `moderation_decisions` row: target `pubkey` = the case's
  pubkey, action `age_review_restricted` / `age_review_cleared` / `age_review_denied`, the verified
  moderator (or null), the case's `report_id`. Non-critical: awaited in try/catch, logged on failure,
  reported as `enforcement.decision` (`ok` / `failed` / `not_attempted`), never part of
  `enforcementComplete`.
- **Not handling in itself** (`shared/handling.ts` `isHumanHandling`): these rows do not count as a
  target's handling. Counted generically, a decision on the account would answer every report on
  the account, CSAM included (caught in review). The worker's attention feed therefore keeps every
  report, as an upper bound.
- **Queue** (`src/lib/reportResolution.ts`): `datedHandling` builds `ageReviewDecided`, the latest
  dated age-review decision per account after the account's latest dated reopen. `reportHandling`
  reads an `NS-underageUser` report as `handled` when the account it is about (an account report's
  target, or a post report's agreed author) was decided after the report. `keptByAgeReview` says
  when that holds on a post, read apart from the post's own handling, and the pane withholds Reopen
  for it (the post's reopen cannot bring it back), as it does for an author ban (#432). `DatedReport` carries the report's tags so the
  category can be read; the three `Reports.tsx` call sites and `consolidatedHandling` pass them.
  `sensitiveSwitch` deliberately does not, so a report with a CSAM signal stays behind the switch.
- **Toast** (gap 4): the live restriction sender reports whether moderation-service confirmed the
  note (`suspension_message: true`). The response says `enforcement.notice: 'ok'` only then; a send
  without the note is `failed`, so the toast's "not confirmed" line shows.
- The case update's settle also refreshes the queue's resolution state, so the report leaves the
  queue without a reload.
