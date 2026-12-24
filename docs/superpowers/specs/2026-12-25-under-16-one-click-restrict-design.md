# Under-16 report: restrict in one click

## Why

Restricting an account reported as under 16 takes three clicks on two screens
today. On the report page you click **Handle in Age Review**, then on the case
you click **Begin Review**, then **Restrict Account**. The restricted person is
never sent a message either. They only find out if they open the Divine app,
which reads the moderation-status endpoint. Someone posting from another Nostr
client just goes dark with no explanation. Rabble wants one button on the report
that restricts the account and asks the person to confirm their age, with
everything after that happening automatically.

## Goals

- One button on an under-16 report, plus one confirmation, restricts the
  account through the existing Age Review case: relay suspend, age-restrict all
  content, Keycast suspend, internal Zendesk ticket, response deadline.
- The person gets a DM from Divine moderation saying what happened, what to do
  and by when.
- The deadline runs from the moment the account is restricted, not from when
  the report arrived (#215, for restrictions).
- The result shows each leg (relay, content, login, message), so a moderator can
  see a failure instead of a vague success.
- The Age Review screen's Restrict also skips the extra **Begin Review** click,
  and sends the same DM.

## Non-goals

- No change to what happens at the deadline. An expired under-13 case is still
  closed and banned. An expired 13-15 or claimed 16+ case still goes to a
  moderator (`needs_follow_up`), as decided on 2026-12-16.
- No new case creation from the report. The listener already opens the case.
  If there is no open case, the button says so and links to Age Review.
- No new moderation-service template. The message uses the existing
  `ACCOUNT_SUSPENDED` notice with reason `other` and a note (#483). A dedicated
  template is a possible follow-up.
- No app-wide UX overhaul. The cleanup covers the account-action area of an
  under-16 report and the Restrict step on the case screen. Other problems get
  listed for Rabble to prioritize.

## Anti-goals

- A one-click path that half-enforces. The legs and their reporting stay exactly
  as they are on the case screen today.
- A message that promises something the system won't do, such as telling a
  13-15 account it will be closed at the deadline.

## Approaches

1. **A new worker endpoint, "restrict from report".** It looks up the case and
   runs both transitions plus the DM. That duplicates the transition and
   enforcement code in `handleUpdateAgeReviewCase`, or forces a large refactor
   of it.
2. **The frontend chains two existing PATCH calls** (Begin Review, then
   Restrict). Nothing changes in the worker, but it isn't atomic: a failure
   between the two calls strands the case in review, and there are two version
   bumps to race.
3. **Allow `open_reported` to go straight to the restricted states, and send
   the DM inside the existing transition handler.** (Chosen.) This is a one-line
   change to the transition table. It makes one PATCH from the report enough,
   removes the extra click on the case screen for free, and keeps a single code
   path for enforcement.

Rabble approved the one-button design. The approach is the agent's call, per the
design conversation.

## Design

**Worker (`worker/src/age-review.ts`, `shared/age-review.ts`)**

- `VALID_TRANSITIONS.open_reported` gains `restricted_pending_user_response`
  and `restricted_pending_support_email`.
- Entering a restricted state from a non-restricted one sets
  `deadline_at = now + DEADLINE_DAYS` (15 days), replacing the current
  "keep the report's clock". A paused clock keeps its paused remaining days.
- Entering a restricted state sends the person a DM through moderation-service
  and records it in the account's message log (`notifyAndRecord`, source
  `moderator`). It is a non-critical leg, awaited inside try/catch. Its outcome
  is reported as `enforcement.notice` (`sent` / `unconfirmed` / `failed`) and
  does not count towards `enforcementComplete`. The relay, bulk and Keycast legs
  are unchanged.
- The message is `ACCOUNT_SUSPENDED` with `suspension: { reason: 'other', note }`
  and no end date, because the deadline isn't an end to the suspension. Divine
  accounts are 16+ only (Greenlight intake retired, #498), so every band's route
  back is the same: confirm 16+ with support at `AGE_REVIEW_SUPPORT_EMAIL`. The
  note names the deadline date, or no date while the clock is paused (nothing
  enforces a paused deadline):
  - 13-15 and claimed 16+: "We got a report that you may be under 16. Divine
    accounts are for people 16 and older. If you're 16 or older, contact Divine
    support at contact@divine.video by {date} to confirm your age."
  - Under 13: "We got a report that you may be under 13. Divine accounts are for
    people 16 and older. If you're 16 or older, contact Divine support at
    contact@divine.video by {date}. If we don't hear from you by then, the
    account will be closed."
  - The wording is a draft for Trust & Safety review in the PR.

**Report page (`src/components/UserActions.tsx`)**

On an under-16 report, **Handle in Age Review** is replaced by one of these,
based on the account's open case:

- An open case that hasn't been restricted yet: a red **Restrict: under 16**
  button and a **View case** link. The button opens one confirmation that names
  the account and what will happen (suspend, age-restrict every post, DM with a
  15-day deadline) and offers a band choice that starts from the case's own
  band: **13-15** or **Under 13**, plus **Claimed 16+** when that is the case's
  band. Confirming sends one PATCH with the state for that band and
  `expected_version`, and sends the band only if the moderator changed it.
- The case is already restricted or further along: a status line with the
  state and the deadline, plus **View case**.
- No open case: "No open age-review case" plus **Open Age Review**.

After a restrict, one result line lists each leg. A version conflict reloads the
case and asks the moderator to try again.

**Case screen (`src/components/AgeReviewDetail.tsx`)**

**Restrict Account** also shows from `open_reported`, so restricting there is one
click. **Begin Review** stays for cases that need a look first.

## Left to the builder

- How the DM helper reaches `age-review.ts` without importing `index.ts`. Move
  or inject it, matching the timed-suspensions I/O seam.
- How the note's date is formatted (UTC date, stated as such).
- Test layout, following the existing `AgeReviewDetail` and `UserActions`
  suites and the age-review D1 tests.
