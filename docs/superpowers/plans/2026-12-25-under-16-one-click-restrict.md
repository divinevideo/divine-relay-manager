# Under-16 One-Click Restrict Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One button on an under-16 report restricts the account through its Age Review case, starts a fresh 15-day deadline, and DMs the person what to do.

**Architecture:** The worker's existing case PATCH (`handleUpdateAgeReviewCase`) becomes enough on its own. `open_reported` may go straight to a restricted state, entering a restricted state resets the deadline, and a new non-critical notice leg DMs the person through the injected `notifyAndRecord`. The frontend pulls the case screen's update mutation out into a hook. A new report-page panel then reuses that hook, so both surfaces share one cache and toast path.

**Tech Stack:** Cloudflare Worker + D1 (vitest, `*.d1.test.ts`), React 18 + TanStack Query 5 + shadcn/ui (vitest + Testing Library).

**Spec:** `docs/superpowers/specs/2026-12-25-under-16-one-click-restrict-design.md`

## Global Constraints

- The deadline is `DEADLINE_DAYS` (15) from `shared/age-review.ts`. Never hardcode 14 or 15.
- The message is `ACCOUNT_SUSPENDED` with `suspension: { reason: 'other', note }` and no `end` or `length`. The note is at most 500 code points.
- The notice leg is non-critical. Await it inside try/catch, never fire-and-forget, and keep it out of `enforcementComplete`.
- Do not change the deadline cron (`checkAgeReviewDeadlines`).
- Every new file starts with two `ABOUTME: ` comment lines.
- Divine voice in copy: plain and candid, written as "Divine", never "diVine".
- Run `npm run typecheck`, never bare `tsc --noEmit`. Worker changes also need `cd worker && npm run typecheck` and `npm run test:d1`.

## Review Focus

1. **Restricting a case whose clock is paused.** The paused remaining days must stay. The deadline must not reset underneath a pause. Test in Task 1.
2. **Re-entering a restricted state** after `submitted_for_review → under_moderator_review → restricted_*`. That is a new ask, so the deadline resets. Moving between restricted states (`user_response → parental_consent`) must not reset it. Test in Task 1.
3. **No moderation-service credentials, or a send that throws.** The restriction still answers 200 with `enforcement.notice: 'failed'`. Test in Task 2.
4. **A report whose case was already restricted by someone else** (stale panel). The PATCH carries `expected_version`, a 409 shows the existing "Case changed" toast, and the panel re-reads the case. Test in Task 4.
5. **The 16+ claimed band.** It restricts to `restricted_pending_support_email` and gets the contact-support note, not the in-app note. Test in Tasks 2 and 3.

---

### Task 1: Worker — restrict straight from a report and restart the clock

**Files:**
- Modify: `shared/age-review.ts` (`VALID_TRANSITIONS`; add `restrictionStateForBand`)
- Modify: `worker/src/age-review.ts` (`handleUpdateAgeReviewCase`, the deadline block at about line 614)
- Modify: `src/components/AgeReviewDetail.tsx` (delete the local `getRestrictionStateForBand`; import the shared one)
- Test: `worker/src/age-review.test.ts`, `shared/age-review.test.ts` (create it if it is absent; follow the existing `shared/*.test.ts` layout)

**Interfaces:**
- Produces: `restrictionStateForBand(band: AgeBand): 'restricted_pending_user_response' | 'restricted_pending_support_email'` in `shared/age-review.ts`. `under_13` and `age_16_plus_claimed` map to support email; `age_13_15` maps to user response.
- Produces: `VALID_TRANSITIONS.open_reported` includes both restricted states above.

- [ ] **Step 1: Write the failing tests**
  - `shared`: `restrictionStateForBand` returns the three mappings above. `VALID_TRANSITIONS.open_reported` contains `restricted_pending_user_response` and `restricted_pending_support_email`.
  - `worker/src/age-review.test.ts`, in the describe holding "calls suspendUser and withholds media…":
    - `it('restricts straight from open_reported and runs every enforcement leg')`: case `state: 'open_reported'`, PATCH `{ state: 'restricted_pending_user_response' }` → 200, `suspendPubkey`, `suspendUser` and `runBulkModeration(…, 'age-restrict-all', …)` each called once.
    - `it('restarts the deadline at DEADLINE_DAYS when a case enters a restricted state')`: case with `deadline_at` 2 days from now. Capture the bound values of the `UPDATE age_review_cases SET` statement and assert that the bound `deadline_at` is within ±5s of `Date.now() + DEADLINE_DAYS*86400000`.
    - `it('keeps the deadline when moving between restricted states')`: `restricted_pending_user_response → restricted_pending_support_email`. The UPDATE SQL contains no `deadline_at = ?`.
    - `it('keeps a paused clock paused when restricting')`: `clock_paused: 1`, `remaining_days_when_paused: 4`. The UPDATE SQL contains no `deadline_at = ?`.
    - `it('restarts the deadline when a reviewed case is restricted again')`: `under_moderator_review` with `moderation_started_at` set and an old `deadline_at` → the deadline resets.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd worker && npx vitest run src/age-review.test.ts -t "open_reported|deadline|paused clock"` and `npx vitest run shared/age-review.test.ts` (root).
Expected: FAIL. The transition is refused (400), and the deadline is unchanged.

- [ ] **Step 3: Implement**
  - Add the two states to `VALID_TRANSITIONS.open_reported`. Add `restrictionStateForBand`.
  - In `handleUpdateAgeReviewCase`, replace `isAccountRestrictedAgeReviewState(body.state) && !existing.deadline_at` with: the target is restricted AND `existing.state` is not restricted AND `!existing.clock_paused` → `responseDeadline = now + DEADLINE_DAYS days`. Update the comment above it: the clock starts when the person is asked (#215).
  - In `AgeReviewDetail.tsx`, use `restrictionStateForBand`.

- [ ] **Step 4: Run the tests to verify they pass, plus the whole age-review suite**

Run: `cd worker && npx vitest run src/age-review.test.ts && npm run test:d1 -- age-review` and root `npx vitest run src/components/AgeReviewDetail`.
Expected: PASS. Fix any existing test that asserted the old "keep the report's clock" rule, and note it in the commit message.

- [ ] **Step 5: Commit** — `feat(age-review): restrict straight from a report and start the clock when the person is asked`

### Task 2: Worker — DM the person when their account is restricted

**Files:**
- Create: `worker/src/age-review-notice.ts`
- Create: `worker/src/age-review-notice.test.ts`
- Modify: `shared/age-review.ts` (`AgeReviewEnforcement` gains `notice?: EnforcementLegStatus`)
- Modify: `worker/src/age-review.ts` (`handleUpdateAgeReviewCase` gains its final parameter)
- Modify: `worker/src/index.ts:1469` (pass the sender)
- Test: `worker/src/age-review.test.ts`

**Interfaces:**
- Produces: `ageReviewRestrictionNotice(band: AgeBand, deadlineAt: string | null): SuspensionNotice` in `age-review-notice.ts`. It returns `{ reason: 'other', note }`. Import `SuspensionNotice` from `./suspend-notice`.
- Produces: `type SendRestrictionNotice = (pubkey: string, suspension: SuspensionNotice) => Promise<boolean>` (true = sent), exported from `age-review-notice.ts`.
- Produces: `handleUpdateAgeReviewCase(request, caseId, env, corsHeaders, moderator, sendRestrictionNotice?: SendRestrictionNotice)`.
- Produces: the response's `enforcement.notice` is `'ok'` when sent, `'failed'` when it returned false or threw, and `'not_attempted'` when the transition did not enter a restricted state or no sender was passed.

- [ ] **Step 1: Write the failing tests**
  - `age-review-notice.test.ts`:
    - `age_13_15`, deadline `2027-01-09T12:00:00.000Z` → the note equals exactly: `We got a report that you may be under 16. To keep using Divine, open the Divine app and follow the steps there to confirm you're 16 or older, or to have a parent or guardian approve your account. Please do this by 9 January 2027 (UTC).`
    - `under_13`, the same deadline → `We got a report that you may be under 13. Divine isn't available to children under 13. If you're 13 or older, contact Divine support by 9 January 2027 (UTC). If we don't hear from you by then, the account will be closed.`
    - `age_16_plus_claimed` → `We got a report that you may be under 16. Please contact Divine support by 9 January 2027 (UTC) to confirm your age.`
    - A null or unparseable deadline drops the date clause (`Please do this soon.` / `contact Divine support.` / `to confirm your age.`) and never shows "Invalid Date".
    - Every note is at most 500 code points (`[...note].length`). `reason === 'other'`.
  - `age-review.test.ts`:
    - `it('DMs the person once when the case enters a restricted state')`: pass `vi.fn().mockResolvedValue(true)` → called once with `(pubkey, { reason: 'other', note: expect.stringContaining('under 16') })`, and `body.enforcement.notice === 'ok'`.
    - `it('reports a notice that throws as failed without failing the restriction')`: the sender rejects → 200, `success: true`, `enforcement.notice === 'failed'`.
    - `it('sends no DM on clear, deny or a move between restricted states')`: the sender is not called, and `notice === 'not_attempted'`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd worker && npx vitest run src/age-review-notice.test.ts src/age-review.test.ts -t "notice|DM"`
Expected: FAIL. The module is missing and the parameter is ignored.

- [ ] **Step 3: Implement**
  - In `age-review-notice.ts`, format the date with `toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })` + ` (UTC)`.
  - In the handler, after the Keycast leg and only when `enteredRestrictedState && sendRestrictionNotice`, await the sender with `ageReviewRestrictionNotice(updated.suspected_age_band, updated.deadline_at)` inside try/catch, and log failures with `[age-review]`. Add `notice` to `enforcement`, but not to `enforcementComplete`.
  - In `index.ts:1469`, pass `(pk, suspension) => notifyAndRecord(env, pk, 'ACCOUNT_SUSPENDED', 'Account restricted for age review', { suspension, source: 'moderator', keepAlive: p => ctx.waitUntil(p) })`.

- [ ] **Step 4: Run the tests to verify they pass, then the full worker gates**

Run: `cd worker && npx vitest run && npm run test:d1 && npm run typecheck`
Expected: all PASS.

- [ ] **Step 5: Commit** — `feat(age-review): message the person when their account is restricted for age review`

### Task 3: Frontend — share the case update between the case screen and the report

**Files:**
- Create: `src/hooks/useAgeReviewCaseUpdate.ts`
- Modify: `src/components/AgeReviewDetail.tsx`
- Test: the existing `src/components/AgeReviewDetail*.test.tsx` suites (refactor guard); `src/hooks/useAgeReviewCaseUpdate.test.tsx` (new: notice wording only)

**Interfaces:**
- Produces: `useAgeReviewCaseUpdate(c: AgeReviewCase, opts?: { onResults?: (r: { caseId: string; state: AgeReviewState; notes: BulkNote[]; failures: string[] }) => void })`. It returns the `useMutation` result whose `mutate(updates: Record<string, unknown>)` adds `expected_version: c.version`.
- The `useMutation` block (`mutationFn`, `onMutate`, `onSuccess`, `onSettled`, `onError`, `pendingStateRef`) moves verbatim from `AgeReviewDetail.tsx` lines ~176–420. The `setFreshResults` / `setNotesDismissedFor` calls become `opts.onResults`.

- [ ] **Step 1: Write the failing test** — `useAgeReviewCaseUpdate.test.tsx`:
  - A restrict response with `enforcement.notice: 'failed'` and every other leg `ok` → the toast description contains `The message to the person was not confirmed`.
  - `notice: 'ok'` → the toast title is `Account restricted` and the description contains `Message sent`.

- [ ] **Step 2: Run it to verify it fails** — `npx vitest run src/hooks/useAgeReviewCaseUpdate.test.tsx`. Expected: FAIL (module not found).

- [ ] **Step 3: Move the mutation into the hook unchanged; then add the notice wording**
  - Only for a restrict (`requestedState` starts with `restricted_`) with `enforcementComplete !== false`: if `notice === 'ok'`, toast `{ title: 'Account restricted', description: 'Suspended, posts age-restricted, and the person was sent a message with their deadline. Message sent.' }`. If `notice === 'failed'`, append ` The message to the person was not confirmed; check the account's Messages before contacting them another way.` to whichever toast is shown.
  - The existing toasts (incomplete, Keycast not applicable, pointer) keep their wording and append the notice sentence where relevant.

- [ ] **Step 4: Run the new test and every AgeReviewDetail suite**

Run: `npx vitest run src/hooks/useAgeReviewCaseUpdate.test.tsx src/components/AgeReviewDetail src/components/AgeReview`
Expected: PASS with no edits to the existing assertions, apart from a restrict toast an existing test pins. If one does, update it to the new title and say so in the commit.

- [ ] **Step 5: Commit** — `refactor(age-review): share the case update so the report page can restrict too`

### Task 4: Frontend — the one button on an under-16 report, and Restrict from a new case

**Files:**
- Create: `src/components/UnderageRestrictPanel.tsx`
- Create: `src/components/UnderageRestrictPanel.test.tsx`
- Modify: `src/components/UserActions.tsx` (replace the `isUnderageReport ? (…Handle in Age Review…)` branch; enable the active-case query for an underage report)
- Modify: `src/components/AgeReviewDetail.tsx` (show **Restrict Account** when `c.state === 'open_reported'` too)
- Test: `src/components/UserActions.test.tsx`, `src/components/AgeReviewDetail.test.tsx`

**Interfaces:**
- Consumes: `useAgeReviewCaseUpdate` (Task 3), `restrictionStateForBand` (Task 1), `api.getActiveAgeReviewCase(pubkey)` with query key `['age-review-active-case', pubkey]` and `staleTime: 30_000`.
- Produces: `UnderageRestrictPanel({ pubkey, displayName, disabled, onRestricted }: { pubkey: string; displayName?: string; disabled?: boolean; onRestricted?: () => void })`.

- [ ] **Step 1: Write the failing tests** — `UnderageRestrictPanel.test.tsx`, mocking `useAdminApi` the way `UserActions.test.tsx` does:
  - With an `open_reported` case (version 3): a button named `Restrict: under 16` and a link named `View case` to `/age-review?pubkey=<pubkey>`.
  - Clicking the button opens a dialog that contains `Suspend`, `age-restrict every post`, `15 days`, and a radio group with `13–15` checked and `Under 13`.
  - Confirm with the default → `updateAgeReviewCase('case-1', { state: 'restricted_pending_user_response', suspected_age_band: 'age_13_15', expected_version: 3 })`.
  - Pick `Under 13`, then confirm → `{ state: 'restricted_pending_support_email', suspected_age_band: 'under_13', expected_version: 3 }`.
  - With a `restricted_pending_user_response` case whose deadline is in 9 days: no Restrict button, the text `Restricted, waiting for the person`, `9 days left`, and `View case`.
  - With `case: null`: the text `No open age-review case` and a link `Open Age Review`.
  - While the lookup is pending: the button is disabled with the text `Checking case…`. If the lookup errors: `Couldn't load the case` and a `Retry` button.
  - A 409 `version_conflict` from the update → the "Case changed since you opened it" toast, and the active-case query refetches.
  - `UserActions.test.tsx`: replace the four `Handle in Age Review` assertions with `Restrict: under 16` (with an `open_reported` active case mocked). Keep the bulk-hidden and guard-redirect tests.
  - `AgeReviewDetail.test.tsx`: an `open_reported` case shows both `Begin Review` and `Restrict Account`. Clicking Restrict sends `{ state: 'restricted_pending_user_response', expected_version }`.

- [ ] **Step 2: Run them to verify they fail** — `npx vitest run src/components/UnderageRestrictPanel.test.tsx src/components/UserActions.test.tsx src/components/AgeReviewDetail.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement**
  - The panel uses the repo's `ConfirmDialog` or `AlertDialog` (whichever `UserActions` already uses for Ban) and `RadioGroup` from `@/components/ui/radio-group`. The red button uses `variant="destructive"`.
  - Dialog title: `Restrict @{displayName ?? short npub} as under 16?` Body: `This suspends the account, age-restricts every post, and sends them a message asking them to confirm their age within 15 days (DEADLINE_DAYS). You can clear it from the case if they do.`
  - Before mutating, re-check that `case.state === 'open_reported' || 'under_moderator_review'`. Passing the band sets `suspected_age_band` in the same PATCH. On settle, invalidate `['age-review-active-case', pubkey]` and call `onRestricted`.
  - In `UserActions`, render `<UnderageRestrictPanel pubkey={pubkey} disabled={anyPending} onRestricted={() => onActionComplete?.({ ...accountTarget, accountStatusChanged: true, action: 'suspend' })} />` in place of the hand-off `Tooltip`. Set the active-case query to `enabled: !isBanned && context !== 'age-review'`, so it now also runs for an underage report, and have the panel read the same key.
  - In `AgeReviewDetail`, widen the Restrict condition to `c.state === 'open_reported' || c.state === 'under_moderator_review'`.

- [ ] **Step 4: Run every frontend gate**

Run: `npm run test` (typecheck + vitest) and `npx vite build --mode development`.
Expected: PASS, with no new warnings in the test output.

- [ ] **Step 5: Commit** — `feat(reports): restrict an under-16 account from the report in one click`

### Task 5: Ship

- [ ] Run every gate once more from a clean tree: `npm run test`, `cd worker && npx vitest run && npm run test:d1 && npm run typecheck`. Paste the summary lines into the PR.
- [ ] Take a screenshot of the panel (open-case, restricted and no-case states) from the dev server, or state in the PR why that wasn't possible.
- [ ] Open the PR: `feat(reports): restrict an under-16 account from the report in one click`. The body covers the summary, the motivation (three clicks, no message), links to #215, the DM wording for Trust & Safety sign-off, and the deadline behavior left unchanged and why. It also covers what wasn't verified: the moderation-service send against staging, and the in-app flow for a self-custody account. Add the manual validation plan.
- [ ] Request reviewers per `PR_REVIEW_TEAMS.md` and wait for checks.
