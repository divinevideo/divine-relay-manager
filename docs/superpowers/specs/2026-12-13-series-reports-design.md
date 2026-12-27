# Series reports: one queue item per series, with series and episode actions

Status: approved by Matt 2026-12-13; PR 1 built (see "Decisions after approval"). Companion relay work: divinevideo/divine-funnelcake#1782.

## Why

The mobile app is turning series on by default (divine-mobile #12078). A series is a video list
(kind 30005) marked `["series","true"]`. Its episodes are the list author's own videos (kind
34236), referenced by address and kept in the creator's order. The creator republishes the series
under a new event id every time an episode is added. The same happens to an episode whenever it
is edited.

When someone reports a series, the app sends the current version's id (`e`), the author (`p`) and
the series' stable address (`["a","30005:<author>:<d>"]`). Relay Manager groups reports by `e`,
falling back to `p`, and never reads `a`. So reports on one series made before and after a new
episode land as separate queue items, each with its own handled state. The report screen shows the
series as a generic "Video List" card with a video count. No episodes are listed, and no action
works on the series as a whole. Ban Event on one version does not hold: funnelcake picks the
newest unbanned version, so the previous one comes back (see funnelcake #1782).

A moderator looking at a series report needs to:
- see that it is a series and what is in it
- decide whether one or more episodes need action, the whole series needs to go, or the creator
  needs action

## Goals

1. **One queue item per series.** Every report that carries a list address (`a` naming kind 30000
   or 30005) groups by that address, across all versions. Grouping, handled state, the
   sensitive-reports switch, related reports and the list's row key all use it. Reports without
   an address keep today's grouping: `e`, then `p`.
2. **The item reads as a series.** The report screen shows a series panel: title, description, a
   "Series" marker (plain lists keep "Video List" and the like), and the episodes in the creator's
   order. Each episode carries today's video actions (Ban Event / Restore, Block Media / Unblock,
   Age Restrict / Remove Restriction, and the deletes).
3. **An episode report stays its own item, linked.** A report on a single episode stays a video
   report. Its screen shows a banner, "Episode N of <series title>", linking to the series. The
   episode is recognised by its `["a","30005:<creator>:<d>","","series"]` tag
   (divine-mobile `models/lib/src/video_event.dart`).
4. **Whole-series actions (second PR, after funnelcake #1782).** Two actions, each with a
   whole-series undo:
   - **Take down:** hide the series and every episode on the relay, durably by address, and block
     the episodes' media files.
   - **Age restrict:** mark every episode's media adults-only.

   Both run on the Worker as a tracked job, reusing the bulk-moderate machinery for chunking,
   partial failure and retry. Both are recorded in the decision history against the series
   address.
5. **Handled state follows the existing rule** (`shared/handling.ts`). A report counts as handled
   only if a person acted on its target after the report arrived, where the target is now the
   series address. So a new report after the series was handled shows as open again.

## Non-goals

- Permanent whole-series deletes. Deletes stay one episode at a time, so one mistaken click
  cannot destroy a creator's whole series beyond recovery.
- Folding episode reports into the series item (Matt chose: own item, linked).
- Changes to Zendesk linkage. It keeps keying on `e`.
- Changes to auto-hide. List reports already go to human review (PR #297).
- divine-web list reporting. Web can't report lists today.

## Anti-goals

- A take-down that looks done but doesn't hold. Until #1782's address action exists, no
  whole-series take-down is offered.
- Losing a report. A report that can't be parsed as a list report must still appear, grouped the
  old way.
- A whole-series action reaching videos that aren't the creator's. A series' episodes are only the
  series author's own 34236 addresses, the same rule the app uses (divine-mobile
  `models/lib/src/curated_list.dart`, `isSeries` and the episodes getter). A plain list may show
  other creators' videos, marked as such, each with its own per-video actions only.

## Constraints

- relay-manager is a public repo. No production ids, pubkeys or moderation outcomes go in code,
  tests or PR text.
- `getReportedList` (`shared/list-report.ts`) already parses and validates the address. Reuse it.
- No index change. Grouping reads the `a` tag from each report's own tags, and nothing reads
  `report_index_refs` except cleanup's delete (`worker/src/report-cleanup.ts:261`).
- The worker feed and the browser queue must agree on handled state. Both use `shared/` code, so
  grouping changes belong in `shared/`.
- Moderation side effects follow AGENTS.md "Integration Contracts": the critical relay call is
  awaited and reported, non-critical effects are try/catch-and-log, nothing is fire-and-forget.

## Approaches considered

- **A. Staged, inside the existing queue (chosen).** PR 1 has no dependency: grouping by address,
  the series panel with episodes and per-episode actions, and the episode banner. PR 2, once
  funnelcake #1782 ships: the whole-series take-down and age restrict with undo. Moderators get the
  view and per-episode control now, and nothing claims to hold before it can.
- **B. One PR after #1782.** Simpler to review as one piece, but moderators get nothing until
  funnelcake ships, while series are switching on for everyone.
- **C. A separate Series screen outside the reports queue.** Rejected. It splits the report from
  its handled state, and Matt wants the report itself to be the item.
- Browser-only grouping was ruled out. The worker feed and the queue share the handled rule, and
  they would disagree.

## Decided by Matt (2026-12-13)

- One queue item per series. The item shows it is a series, with its episodes.
- Actions on one or more episodes, on the whole series, or on the creator.
- The whole series means the series and all its episodes.
- A report on a single episode stays its own item, linked to the series.
- Whole-series actions: take down and age restrict, both reversible. No whole-series permanent
  delete.
- Approach A, staged.
- An action taken from inside the series item also marks the series' reports handled. That covers
  an episode action, a creator action, a whole-series action and Dismiss. The item leaves the open
  queue, and a new report later reopens it. To do this, the action records a decision on the
  series address as well as on its own target.

## Builder's calls (approved with the design)

- **A third target type for grouping only.** `ReportTarget` gains `'address'`. A new
  `getGroupTarget` returns the list address when `getReportedList` finds one, and
  `getReportTarget` otherwise. Grouping, handled state, the sensitive-reports switch, related
  reports and the row key use `getGroupTarget`. `getReportTarget` (`e` first) stays unchanged for
  Zendesk linkage, auto-hide, and label and decision lookups about a specific version. Key format:
  `address:<kind>:<pubkey>:<d>`.
- **Old handled records.** Decisions recorded before this change are keyed `event:<version id>`.
  Each report in a group also counts decisions keyed on its own version id (its `e`), row by row, so a Reopen on the address cancels them. This keeps each report's earlier handled state, and keeps the feed and resolved history exact complements page by page.
  The queue already holds those reports and the handling map, so no new lookup is needed. A version
  that was banned but never reported doesn't matter, because handling answers reports.
- **Index.** No address index: the feed, history and lookups read the `a` tag from relay events,
  and the refs table has no reader (`worker/src/report-cleanup.ts:261` is its only other use).
- **Every list groups by address.** People lists (30000) and plain video lists (30005 without the
  series marker) have the same republish problem, so they group by address too. A plain video list
  gets the same panel without the "Series" marker. A people list keeps today's card.
- **Reports with only an address** (no `e`/`p`, see issue #328) group by the address too. This
  gives them a target for the sensitive-reports switch.
- **Where the episodes come from.** Episodes are read from the relay at view time: the newest
  version at the series address, then its 34236 addresses by the same author. If the newest
  version can't be read, the panel shows the version the report named and says so. The panel shows
  up to 100 episodes, with a note when there are more. Whether each episode is banned comes from
  the already-loaded banned-events list. Media status (blocked, age-restricted) loads when a
  moderator opens an episode row, not for every row up front.
- **Episode banner.** It shows only when the series is found at that address and has the same
  author as the episode. Otherwise a quiet line says "Marked as an episode of a series that
  couldn't be found". There is no page for one event by id, so the banner expands the same series
  panel inline (whole-series actions arrive with PR 2), and links to the series' queue item when one exists.
- **How a series is told apart from a plain list.** The `["series","true"]` tag on the version
  being shown.

## Left to the builder

- Exact component structure, query keys and stale times (follow existing hooks).
- Copy wording, in the style of existing cards.

## Decisions after approval (Matt, 2026-12-13, during the PR 1 build)

- **Version-only actions leave the item open.** Inside a list item, actions on the one version
  shown (Ban, Delete, Delete & Media, Restore, media buttons) act on that version but do not mark
  the list handled: the relay serves the previous version, so the list stays up. A note above those
  buttons says so ("series" or "list" wording by the series marker). This is the one exception to
  "any action from the item marks it handled".
- **Old version decisions keep their effect up to a cutoff.** A version decision or label counts
  toward its list item only if it predates `VERSION_DECISIONS_COUNT_BEFORE`, set to the deploy
  day. A version reopen counts at any date and fences only inherited version handling.
- **Profile-card single-post delete** marks the list handled only when the post is an entry of the
  list version the panel shows.
- **Reports naming only the list** open to the panel and Dismiss records on the address.
- **Bulk jobs** mark the list handled when writes landed or files were already in the requested
  state; an all-failed job does not. A job left running when the moderator leaves the report is a
  follow-up (worker-side record).
- **Legacy auto-hidden list versions** (before #297) are not tied to their list item; accepted,
  since list reports are no longer auto-hidden.

## Open, outside Relay Manager

- funnelcake #1782's method name and parameters, and confirmation that it covers 34236 episode
  addresses as well as 30005 series. Asked of the session running #1782 on 2026-12-13.
- Inferred, not verified: per-video Ban Event today has the same "older version comes back"
  weakness for edited videos. If confirmed, that is an existing gap. This work's per-episode
  actions inherit it until the address action exists.
