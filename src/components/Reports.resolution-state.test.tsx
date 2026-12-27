// ABOUTME: The resolution sources are subtractive, so a source that is missing
// ABOUTME: or errored un-hides handled work rather than hiding more (#221)

import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { QueryClient, focusManager, onlineManager } from '@tanstack/react-query';
import { nip19 } from 'nostr-tools';
import TestApp from '@/test/TestApp';
import { EMPTY_RESOLVED_PAGE, resolvedPage } from '@/test/resolvedHistory';
import { useLocation } from 'react-router-dom';
import { Reports } from './Reports';

const RELAY_URL = 'wss://relay.example';

// The detail pane is irrelevant here and pulls in relay traffic of its own.
vi.mock('@/components/ReportDetail', () => ({
  ReportDetail: () => <div data-testid="detail" />,
}));

const REPORTED_PUBKEY = 'd'.repeat(64);
const REPORTED_NPUB = nip19.npubEncode(REPORTED_PUBKEY);

const REPORT = {
  id: 'a'.repeat(64),
  pubkey: 'b'.repeat(64),
  created_at: 1751000000,
  kind: 1984,
  tags: [['p', REPORTED_PUBKEY, 'spam']],
  content: 'comment spam',
  sig: 'e'.repeat(128),
};

// A second, independent report targeting an event, so banned-events (which
// only resolves event targets) has something of its own to genuinely hide.
const REPORTED_EVENT_ID = 'c'.repeat(64);
const REPORTED_NOTE = nip19.noteEncode(REPORTED_EVENT_ID);

const EVENT_REPORT = {
  id: '9'.repeat(64),
  pubkey: 'b'.repeat(64),
  created_at: 1751000050,
  kind: 1984,
  tags: [['e', REPORTED_EVENT_ID, 'spam']],
  content: 'event spam',
  sig: 'e'.repeat(128),
};

// An event report that also names its author, which is what lets a ban on the
// ACCOUNT clear reports filed against its individual posts. EVENT_REPORT above
// deliberately carries no `p` tag, so the two together separate "hidden because
// the author is banned" from "hidden because it is an event report".
const AUTHORED_EVENT_ID = '7'.repeat(64);
const AUTHORED_NOTE = nip19.noteEncode(AUTHORED_EVENT_ID);

function authoredEventReport(pTag: string, id = '8'.repeat(64), created_at = 1751000060) {
  return {
    id,
    pubkey: 'b'.repeat(64),
    created_at,
    kind: 1984,
    tags: [['e', AUTHORED_EVENT_ID, 'spam'], ['p', pTag]],
    content: 'a post by the reported account',
    sig: 'e'.repeat(128),
  };
}

// When a person handled a target in the fixtures that do: after every report
// below arrived.
const HANDLED_AT = 1751000900;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Each source can be told to succeed with data, succeed empty, or fail.
interface SourceState {
  // The reports query itself, distinct from the four resolution sources
  // below (#221 fix 1: it fails BEFORE the resolution-unavailable pane gets
  // a chance to, since it's the more fundamental failure).
  reports?: 'ok' | 'error';
  // 'resolves-uppercase' returns the same resolution written in uppercase hex:
  // the relay accepts and stores a ban verbatim, and labels and decisions
  // written before #315 can hold a report's uppercase spelling.
  labels?: 'resolves' | 'resolves-uppercase' | 'empty' | 'error';
  bannedPubkeys?: 'resolves' | 'resolves-uppercase' | 'empty' | 'error';
  bannedEvents?: 'resolves' | 'resolves-uppercase' | 'empty' | 'error';
  decisions?: 'resolves' | 'resolves-uppercase' | 'empty' | 'error';
  slow?: Array<'labels' | 'bannedPubkeys' | 'bannedEvents' | 'decisions'>;
  // banned-events resolves EVENT targets, not pubkey targets, so exercising
  // it for real needs a second fixture report with an `e` tag in the queue.
  includeEventReport?: boolean;
  // An `e`-tagged report that also carries a `p` tag. Pass the pubkey the report
  // names as the author; omit for none.
  authoredEventReportP?: string;
  // A SECOND `e`-tagged report on the SAME event, newer than the first, naming this
  // pubkey as author. Same value => the group's reports agree; a different value =>
  // they disagree, which must not cross-resolve (the burying case).
  secondAuthoredEventReportP?: string;
  secondAuthoredEventReportWithoutP?: boolean;
  // The handled-before rule (#324): /api/resolution-state sends these as
  // handling_rows, beside any `decisions` writes, and
  // /api/resolution-label-targets sends `datedLabels` in place of the targets
  // `labels` would.
  handlingRows?: unknown[];
  datedLabels?: unknown[];
  // The feed's report_arrivals: first-seen unix seconds by report id.
  reportArrivals?: Record<string, number>;
  // More feed reports, after the ones above.
  extraReports?: unknown[];
  // The resolved-history page, in place of an empty one.
  historyPage?: unknown;
  // Holds /api/resolution-state until this settles.
  decisionsGate?: Promise<void>;
  // The single-target lookup's answer (/api/reports?event= or ?pubkey=), in
  // place of the feed's. For a deep link to a target the feed does not carry.
  targeted?: { events: unknown[]; report_arrivals?: Record<string, number> };
}

function stubFetch(state: SourceState) {
  const never = new Promise<Response>(() => {});
  const slow = new Set(state.slow ?? []);

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);

    if (url.includes('/api/reports/resolved')) return jsonResponse(state.historyPage ?? EMPTY_RESOLVED_PAGE);
    if (state.targeted && /\/api\/reports\?(event|pubkey)=/.test(url)) {
      return jsonResponse({ success: true, truncated: false, ...state.targeted });
    }
    if (url.includes('/api/reports')) {
      if (state.reports === 'error') return jsonResponse({ success: false, error: 'relay unreachable' }, 500);
      const events: unknown[] = [REPORT, ...(state.extraReports ?? [])];
      if (state.includeEventReport) events.push(EVENT_REPORT);
      if (state.authoredEventReportP) events.push(authoredEventReport(state.authoredEventReportP));
      if (state.secondAuthoredEventReportP) {
        events.push(authoredEventReport(state.secondAuthoredEventReportP, '9'.repeat(64), 1751000070));
      }
      if (state.secondAuthoredEventReportWithoutP) {
        events.push({
          ...authoredEventReport(REPORTED_PUBKEY, '6'.repeat(64), 1751000070),
          tags: [['e', AUTHORED_EVENT_ID, 'spam']],
        });
      }
      return jsonResponse({
        success: true,
        events,
        ...(state.reportArrivals ? { report_arrivals: state.reportArrivals } : {}),
      });
    }

    // The worker now reduces the resolution labels it reads (from the relay or
    // its own copy) to target keys, so the browser receives targets rather
    // than kind-1985 events.
    if (url.includes('/api/resolution-label-targets')) {
      if (slow.has('labels')) return never;
      if (state.labels === 'error') return jsonResponse({ success: false, error: 'relay timeout' }, 502);
      if (state.datedLabels) {
        return jsonResponse({ success: true, targets: state.datedLabels, truncated: false, oldest_covered: null });
      }
      return jsonResponse({
        success: true,
        targets: state.labels === 'resolves' || state.labels === 'resolves-uppercase'
          ? [{ type: 'pubkey', value: state.labels === 'resolves' ? REPORTED_PUBKEY : REPORTED_PUBKEY.toUpperCase(), at: HANDLED_AT }]
          : [],
        truncated: false,
        oldest_covered: null,
      });
    }

    // Likewise the decisions table arrives as a projection: the dated handling
    // rows, plus the auto-hide state actions that feed pendingReviewTargets.
    if (url.includes('/api/resolution-state')) {
      if (slow.has('decisions')) return never;
      if (state.decisionsGate) await state.decisionsGate;
      if (state.decisions === 'error') return jsonResponse({ success: false, error: 'cold start timeout' }, 500);
      const decided = state.decisions === 'resolves' || state.decisions === 'resolves-uppercase'
        ? [{
          target_type: 'pubkey',
          target_id: state.decisions === 'resolves' ? REPORTED_PUBKEY : REPORTED_PUBKEY.toUpperCase(),
          action: 'reviewed',
          moderator_pubkey: 'f'.repeat(64),
          at: HANDLED_AT,
        }]
        : [];
      return jsonResponse({
        success: true,
        states: [],
        handling_rows: [...decided, ...(state.handlingRows ?? [])],
      });
    }

    // Still reachable: the deep-link pane's per-target read, /api/decisions/<id>.
    if (url.includes('/api/decisions')) {
      return jsonResponse({ success: true, decisions: [] });
    }

    if (url.includes('/api/relay-rpc')) {
      const method = String(init?.body ?? '').includes('listbannedpubkeys') ? 'bannedPubkeys' : 'bannedEvents';
      if (slow.has(method)) return never;
      const mode = method === 'bannedPubkeys' ? state.bannedPubkeys : state.bannedEvents;
      if (mode === 'error') return jsonResponse({ success: false, error: 'nip-86 failed' }, 500);
      const result = mode !== 'resolves' && mode !== 'resolves-uppercase'
        ? []
        : method === 'bannedPubkeys'
          ? [{ pubkey: mode === 'resolves-uppercase' ? REPORTED_PUBKEY.toUpperCase() : REPORTED_PUBKEY }]
          : [{ id: mode === 'resolves-uppercase' ? REPORTED_EVENT_ID.toUpperCase() : REPORTED_EVENT_ID }];
      return jsonResponse({ success: true, result });
    }

    return jsonResponse({ success: true });
  });

  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

let consoleWarn: MockInstance;
let consoleError: MockInstance;

beforeEach(() => {
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  // Not vi.restoreAllMocks(): that also restores window.matchMedia, a plain
  // vi.fn() (not a spy) installed once in src/test/setup.ts, wiping its
  // implementation for every test after the first in this file.
  consoleWarn.mockRestore();
  consoleError.mockRestore();
  // Deep-link tests leave the URL behind.
  window.history.pushState({}, '', '/');
});

function renderReports(queryClient?: QueryClient) {
  return render(
    <TestApp queryClient={queryClient}>
      <Reports relayUrl={RELAY_URL} />
    </TestApp>
  );
}

describe('resolution sources genuinely hide handled work (controls)', () => {
  // These controls exist so the tests below measure an ACTUAL un-hide. Without
  // them, a target that was never filtered in the first place would make every
  // "it appears" assertion pass for the wrong reason.
  it('hides a target resolved by a resolution label', async () => {
    stubFetch({ labels: 'resolves', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    expect(screen.queryByText(REPORTED_NPUB)).not.toBeInTheDocument();
  });

  it('hides a target resolved by the banned pubkeys list', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'resolves', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    expect(screen.queryByText(REPORTED_NPUB)).not.toBeInTheDocument();
  });

  it('hides a target resolved by a moderation decision', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'resolves' });
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    expect(screen.queryByText(REPORTED_NPUB)).not.toBeInTheDocument();
  });

  // A stored record counts only under the spelling it was stored in: the
  // pane builds Reopen from decisions, so a label folded into the lowercase
  // target would hide the report with no Reopen to undo it.
  it('keeps a target whose only resolution label is written in uppercase hex', async () => {
    stubFetch({ labels: 'resolves-uppercase', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
  });

  // A stored decision counts only under the spelling it was stored in, as the
  // report's history reads it: one in another spelling brings the report back
  // to a person instead of hiding it where Reopen can't reach.
  it('keeps a target whose only decision is stored in uppercase hex', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'resolves-uppercase' });
    renderReports();

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
  });

  // A ban is relay state, not a record of intent: the relay matches bans
  // exactly, so an uppercase entry (a pre-#315 auto-hide, say) never hid the
  // real, lowercase event, and its report still needs a person.
  it('keeps an event target whose ban the relay lists in uppercase, which never hid it', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'resolves-uppercase', decisions: 'empty', includeEventReport: true });
    renderReports();

    await waitFor(() => expect(screen.getByText(/2 pending/i)).toBeInTheDocument());
    expect(screen.getByText(REPORTED_NOTE)).toBeInTheDocument();
  });

  it('shows the target when no source resolves it', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
  });

  // banned-events only resolves EVENT targets, so it needs its own fixture
  // report (an `e`-tagged target) alongside the pubkey-tagged one above.
  it('hides a target resolved by the banned events list', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'resolves', decisions: 'empty', includeEventReport: true });
    renderReports();

    await waitFor(() => expect(screen.getByText(/1 pending/i)).toBeInTheDocument());
    expect(screen.queryByText(REPORTED_NOTE)).not.toBeInTheDocument();
    // The pubkey-target report is untouched by banned-events, proving this
    // control hid the event target specifically rather than the whole queue.
    expect(screen.getByText(REPORTED_NPUB)).toBeInTheDocument();
  });

  it('shows both targets when banned events resolves nothing', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty', includeEventReport: true });
    renderReports();

    expect(await screen.findByText(REPORTED_NOTE)).toBeInTheDocument();
    expect(screen.getByText(REPORTED_NPUB)).toBeInTheDocument();
  });

  // Banning an ACCOUNT clears the account's own report, but the reports filed
  // against its individual posts were matched only by their own event key, so
  // they stayed in the queue as unhandled work after the account was gone.
  // banned-events is deliberately empty in these: the relay does not register an
  // event under banpubkey, which is the whole reason the author path exists.
  it('hides an event target once its author is banned, with the event itself unbanned', async () => {
    stubFetch({
      labels: 'empty', bannedPubkeys: 'resolves', bannedEvents: 'empty', decisions: 'empty',
      includeEventReport: true, authoredEventReportP: REPORTED_PUBKEY,
    });
    renderReports();

    await waitFor(() => expect(screen.getByText(/1 pending/i)).toBeInTheDocument());
    expect(screen.queryByText(AUTHORED_NOTE)).not.toBeInTheDocument();
    // The event report that names no author is untouched, so this measures the
    // author match specifically rather than event reports being hidden wholesale.
    expect(screen.getByText(REPORTED_NOTE)).toBeInTheDocument();
  });

  // An under-16 report is about the account. A person's age-review decision on
  // the account (restrict, clear, deny) answers the under-16 reports on its posts,
  // and only those: a different report on the same kind of post stays.
  const ageReviewRow = { target_type: 'pubkey', target_id: REPORTED_PUBKEY, action: 'age_review_restricted', moderator_pubkey: null, at: HANDLED_AT };
  const authoredReportOf = (category: string) => ({
    ...authoredEventReport(REPORTED_PUBKEY),
    tags: [['e', AUTHORED_EVENT_ID, 'other'], ['p', REPORTED_PUBKEY], ['l', category, 'social.nos.ontology']],
  });

  it("hides an under-16 report on a post once its author's age-review case was decided", async () => {
    stubFetch({
      labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty',
      includeEventReport: true, extraReports: [authoredReportOf('NS-underageUser')], handlingRows: [ageReviewRow],
    });
    renderReports();

    expect(await screen.findByText(REPORTED_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(AUTHORED_NOTE)).not.toBeInTheDocument();
  });

  it("keeps a different report on the post of an account whose age-review case was decided", async () => {
    stubFetch({
      labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty',
      includeEventReport: true, extraReports: [authoredReportOf('NS-harassment')], handlingRows: [ageReviewRow],
    });
    renderReports();

    expect(await screen.findByText(AUTHORED_NOTE)).toBeInTheDocument();
  });

  it('keeps an event target whose author is not banned', async () => {
    stubFetch({
      labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty',
      authoredEventReportP: REPORTED_PUBKEY,
    });
    renderReports();

    expect(await screen.findByText(AUTHORED_NOTE)).toBeInTheDocument();
  });

  // `p` tag values are reporter-authored and validated as hex without being
  // case-normalized, while the relay's ban list is lowercase. An uppercase tag
  // must still match, or the ban silently fails to clear the post's report.
  it('hides an event target whose author is banned but written uppercase in the tag', async () => {
    stubFetch({
      labels: 'empty', bannedPubkeys: 'resolves', bannedEvents: 'empty', decisions: 'empty',
      authoredEventReportP: REPORTED_PUBKEY.toUpperCase(),
    });
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    expect(screen.queryByText(AUTHORED_NOTE)).not.toBeInTheDocument();
  });

  // The other side of the same mismatch. The relay does not canonicalise its ban
  // list -- funnelcake stores what it was given -- but it matches bans exactly,
  // so an uppercase entry never banned the lowercase account. Its reports, and
  // the reports on its posts, still need a person; a lowercase ban (the only
  // kind the worker sends now) clears them.
  it('keeps an account and its posts when the relay lists the ban in uppercase, which never applied', async () => {
    stubFetch({
      labels: 'empty', bannedPubkeys: 'resolves-uppercase', bannedEvents: 'empty', decisions: 'empty',
      authoredEventReportP: REPORTED_PUBKEY,
    });
    renderReports();

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(await screen.findByText(AUTHORED_NOTE)).toBeInTheDocument();
  });

  // Anyone can publish a kind-1984, and cross-resolution hides a whole consolidated
  // group. Taking the author from the newest report alone lets a newer report name a
  // banned pubkey and bury the genuine older report with it. Agreement is required.
  it('does not bury an event group when its reports disagree on the author', async () => {
    stubFetch({
      labels: 'empty', bannedPubkeys: 'resolves', bannedEvents: 'empty', decisions: 'empty',
      authoredEventReportP: 'a'.repeat(64),             // genuine author, not banned
      secondAuthoredEventReportP: REPORTED_PUBKEY,       // banned, newer, same event
    });
    renderReports();

    // The group stays visible because its two reports name different authors.
    expect(await screen.findByText(AUTHORED_NOTE)).toBeInTheDocument();
  });

  it('does not bury an event group when one report has no author', async () => {
    stubFetch({
      labels: 'empty', bannedPubkeys: 'resolves', bannedEvents: 'empty', decisions: 'empty',
      authoredEventReportP: REPORTED_PUBKEY,
      secondAuthoredEventReportWithoutP: true,
    });
    renderReports();

    expect(await screen.findByText(AUTHORED_NOTE)).toBeInTheDocument();
    expect(screen.getByText('All (2)')).toBeInTheDocument();
  });

  // Anchored on the count first, like its three siblings. A lone negative
  // assertion inside waitFor passes on its first tick, before the queue has
  // rendered anything -- so this read green with cross-resolution ripped out
  // entirely, which is the one thing it is here to catch.
  it('still hides an event group when all its reports name the banned author', async () => {
    stubFetch({
      labels: 'empty', bannedPubkeys: 'resolves', bannedEvents: 'empty', decisions: 'empty',
      authoredEventReportP: REPORTED_PUBKEY,
      secondAuthoredEventReportP: REPORTED_PUBKEY,       // second report, same author
    });
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    expect(screen.queryByText(AUTHORED_NOTE)).not.toBeInTheDocument();
  });
});

// A report counts as handled only when a person handled its target after the
// report arrived (#324). The screen dates every target from the worker's
// handling_rows and the dated label targets, as the worker's feed does.
describe('the handled-before rule (#324)', () => {
  const T = REPORT.created_at;
  const MODERATOR = '1'.repeat(64);
  const row = (target_type: string, target_id: string, action: string, at: number | null, moderator_pubkey = MODERATOR) =>
    ({ target_type, target_id, action, moderator_pubkey, at });
  const healthy = { bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' } as const;

  it('takes a target handled before its newest report out of the main list, keeps an older one hidden, and lists both with Hide resolved off', async () => {
    stubFetch({
      ...healthy,
      includeEventReport: true,
      // An unhandled post by an unhandled account: the control row.
      authoredEventReportP: 'f'.repeat(64),
      handlingRows: [
        // The account was handled 50s before its report arrived.
        row('pubkey', REPORTED_PUBKEY, 'ban_user', T - 50),
        // The post was handled 50s after its report arrived.
        row('event', REPORTED_EVENT_ID, 'delete_event', EVENT_REPORT.created_at + 50),
      ],
      datedLabels: [],
    });
    const user = userEvent.setup();
    renderReports();

    expect(await screen.findByText(AUTHORED_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(REPORTED_NPUB)).not.toBeInTheDocument();
    expect(screen.queryByText(REPORTED_NOTE)).not.toBeInTheDocument();

    // Hide resolved off: the newer report stays where the feed put it.
    await user.click(screen.getByRole('switch', { name: /hide resolved/i }));
    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(screen.getByText(REPORTED_NOTE)).toBeInTheDocument();
    // Only the post counts as resolved: the account has a report no one has
    // answered yet.
    expect(await screen.findByText('Showing 1 resolved. End of resolved history.')).toBeInTheDocument();
  });

  // Reopen ends the handling before it. A resolution label is never banned
  // any more, so only its date against the reopen can tell it no longer counts.
  it('lists a target whose label a later reopen cancelled', async () => {
    stubFetch({
      ...healthy,
      handlingRows: [row('pubkey', REPORTED_PUBKEY, 'reopened', T - 50)],
      datedLabels: [{ type: 'pubkey', value: REPORTED_PUBKEY, at: T - 100 }],
    });
    renderReports();

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
  });

  // The worker compares by when it saw a report arrive; the screen must too,
  // or it calls a backdated report handled that the worker kept as new.
  it('compares a report by its arrival time from the feed', async () => {
    const base = {
      ...healthy,
      handlingRows: [row('pubkey', REPORTED_PUBKEY, 'ban_user', T + 10)],
      datedLabels: [],
    };
    stubFetch({ ...base, reportArrivals: { [REPORT.id]: T + 20 } });
    const user = userEvent.setup();
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    await user.click(screen.getByRole('switch', { name: /hide resolved/i }));
    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(await screen.findByText('No resolved reports.')).toBeInTheDocument();
  });

  it('compares a report with no arrival by its created_at', async () => {
    stubFetch({
      ...healthy,
      handlingRows: [row('pubkey', REPORTED_PUBKEY, 'ban_user', T + 10)],
      datedLabels: [],
    });
    const user = userEvent.setup();
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    await user.click(screen.getByRole('switch', { name: /hide resolved/i }));
    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(await screen.findByText('Showing 1 resolved. End of resolved history.')).toBeInTheDocument();
  });

  // Spec decision 3: a post by a banned account is compared with the
  // account's dated ban, not hidden for good by it.
  it("compares a banned author's post report with the author's dated ban", async () => {
    stubFetch({
      ...healthy,
      bannedPubkeys: 'resolves',
      authoredEventReportP: REPORTED_PUBKEY,
      // Banned 10s after the account's own report, 50s before the post's.
      handlingRows: [row('pubkey', REPORTED_PUBKEY, 'ban_user', T + 10)],
      datedLabels: [],
    });
    const user = userEvent.setup();
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    await user.click(screen.getByRole('switch', { name: /hide resolved/i }));
    expect(await screen.findByText(AUTHORED_NOTE)).toBeInTheDocument();
    // The account's report is resolved; the post's report came after the ban.
    expect(await screen.findByText('Showing 1 resolved. End of resolved history.')).toBeInTheDocument();
  });

  // A relay ban hides as undated only when the decision log has no dated row
  // for it. After a Reopen, its dated row is superseded, and the ban hides
  // nothing: Reopen never makes a report less visible.
  it('lists a reopened account, and its posts, though the relay still lists the ban', async () => {
    stubFetch({
      ...healthy,
      bannedPubkeys: 'resolves',
      authoredEventReportP: REPORTED_PUBKEY,
      handlingRows: [
        row('pubkey', REPORTED_PUBKEY, 'ban_user', T - 100),
        row('pubkey', REPORTED_PUBKEY, 'reopened', T - 50),
      ],
      datedLabels: [],
    });
    renderReports();

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(screen.getByText(AUTHORED_NOTE)).toBeInTheDocument();
  });

  // A reopen with a malformed date is kept, undated, rather than dropped:
  // dropping it would let the relay ban hide the account as if undated.
  it('keeps a reopen row whose date is malformed', async () => {
    stubFetch({
      ...healthy,
      bannedPubkeys: 'resolves',
      handlingRows: [row('pubkey', REPORTED_PUBKEY, 'reopened', 'not a time' as unknown as number)],
      datedLabels: [],
    });
    renderReports();

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
  });

  // The All tab dates each report by itself: by its id's arrival, else its
  // created_at. Grouped, this target is one handled-before row and counts as
  // no resolved row.
  it('counts resolved reports one by one in the All tab, by arrival and created_at', async () => {
    const byArrival = { ...REPORT, id: '3'.repeat(64), created_at: T + 5 };   // stamped after, arrived before
    const byCreatedAt = { ...REPORT, id: '4'.repeat(64), created_at: T - 100 }; // before the handling
    const newer = { ...REPORT, id: '5'.repeat(64), created_at: T + 50 };        // after it
    stubFetch({
      ...healthy,
      // REPORT itself arrived after the handling.
      extraReports: [byArrival, byCreatedAt, newer],
      reportArrivals: { [REPORT.id]: T + 20, [byArrival.id]: T - 20 },
      handlingRows: [row('pubkey', REPORTED_PUBKEY, 'ban_user', T - 10)],
      datedLabels: [],
    });
    const user = userEvent.setup();
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    await user.click(screen.getByRole('switch', { name: /hide resolved/i }));
    expect(await screen.findByText('No resolved reports.')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /^All/ }));
    expect(await screen.findByText('Showing 2 resolved. End of resolved history.')).toBeInTheDocument();
  });

  // Resolved history carries the arrivals its page was filtered by, so a row
  // the worker put in history by arrival reads as resolved here too.
  it('dates a resolved-history row by the arrival its page carries', async () => {
    const historyRow = { ...REPORT, id: '6'.repeat(64), created_at: T + 100 };
    stubFetch({
      ...healthy,
      handlingRows: [row('pubkey', REPORTED_PUBKEY, 'ban_user', T - 10)],
      datedLabels: [],
      historyPage: {
        ...resolvedPage([historyRow], { nextCursor: null, done: true }),
        report_arrivals: { [historyRow.id]: T - 20 },
      },
    });
    const user = userEvent.setup();
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    await user.click(screen.getByRole('switch', { name: /hide resolved/i }));
    await user.click(screen.getByRole('tab', { name: /^All/ }));
    // The feed's REPORT came after the handling; the history row arrived before it.
    expect(await screen.findByText('Showing 1 resolved. End of resolved history.')).toBeInTheDocument();
  });

  describe('a deep link to a target handled before its newest report', () => {
    function RoutedReports() {
      const { pathname } = useLocation();
      const reportId = pathname.match(/^\/reports\/([0-9a-f]{64})$/)?.[1];
      return <Reports relayUrl={RELAY_URL} selectedReportId={reportId} />;
    }
    const hideResolvedSwitch = () => screen.getByRole('switch', { name: /hide resolved/i });

    it('turns Hide resolved off so its row is in the list', async () => {
      stubFetch({
        ...healthy,
        handlingRows: [row('pubkey', REPORTED_PUBKEY, 'ban_user', T - 50)],
        datedLabels: [],
      });
      window.history.pushState({}, '', `/reports?pubkey=${REPORTED_PUBKEY}`);
      render(<TestApp><RoutedReports /></TestApp>);

      await waitFor(() => expect(window.location.pathname).toBe(`/reports/${REPORT.id}`));
      await waitFor(() => expect(hideResolvedSwitch()).not.toBeChecked());
      expect(screen.getByText(REPORTED_NPUB)).toBeInTheDocument();
    });

    // The decisions read lands after the link opened the row, so the
    // re-check as resolution data arrives is what unhides it.
    it('turns Hide resolved off once the decisions read lands after the link opened', async () => {
      let release!: () => void;
      const decisionsGate = new Promise<void>(resolve => { release = resolve; });
      stubFetch({
        ...healthy,
        handlingRows: [row('pubkey', REPORTED_PUBKEY, 'ban_user', T - 50)],
        datedLabels: [],
        decisionsGate,
      });
      window.history.pushState({}, '', `/reports?pubkey=${REPORTED_PUBKEY}`);
      render(<TestApp><RoutedReports /></TestApp>);

      await waitFor(() => expect(window.location.pathname).toBe(`/reports/${REPORT.id}`));
      await act(async () => { release(); });
      await waitFor(() => expect(hideResolvedSwitch()).not.toBeChecked());
    });
  });

  // A deep link to a target the feed does not carry reads its reports from the
  // single-target lookup. They are dated by the arrivals that lookup carries,
  // as the feed's are, so the link does not call a report handled before that
  // the feed and resolved history call handled.
  describe('a deep link to a target outside the feed', () => {
    function RoutedReports() {
      const { pathname } = useLocation();
      const reportId = pathname.match(/^\/reports\/([0-9a-f]{64})$/)?.[1];
      return <Reports relayUrl={RELAY_URL} selectedReportId={reportId} />;
    }
    const LINKED_EVENT_ID = '2'.repeat(64);
    const LINKED_NOTE = nip19.noteEncode(LINKED_EVENT_ID);
    const linkedReport = (id: string, created_at: number) => ({
      ...EVENT_REPORT, id, created_at, tags: [['e', LINKED_EVENT_ID, 'spam']],
    });
    // Stamped 100s after the post was handled, but it arrived 20s before.
    const backdated = linkedReport('3'.repeat(64), T + 100);
    const handledPost = [row('event', LINKED_EVENT_ID, 'delete_event', T - 10)];

    it('dates a linked report by the arrival its lookup carries', async () => {
      stubFetch({
        ...healthy,
        handlingRows: handledPost,
        datedLabels: [],
        targeted: { events: [backdated], report_arrivals: { [backdated.id]: T - 20 } },
      });
      window.history.pushState({}, '', `/reports?event=${LINKED_EVENT_ID}`);
      render(<TestApp><RoutedReports /></TestApp>);

      await waitFor(() => expect(window.location.pathname).toBe(`/reports/${backdated.id}`));
      expect(await screen.findByText(LINKED_NOTE)).toBeInTheDocument();
      expect(screen.queryByText('Handled before')).not.toBeInTheDocument();
    });

    // The control: with no arrival the same report compares by its created_at,
    // after the handling, and the row says so.
    it('dates a linked report with no arrival by its created_at', async () => {
      stubFetch({
        ...healthy,
        handlingRows: handledPost,
        datedLabels: [],
        targeted: { events: [backdated] },
      });
      window.history.pushState({}, '', `/reports?event=${LINKED_EVENT_ID}`);
      render(<TestApp><RoutedReports /></TestApp>);

      await waitFor(() => expect(window.location.pathname).toBe(`/reports/${backdated.id}`));
      expect(await screen.findByText(LINKED_NOTE)).toBeInTheDocument();
      expect(await screen.findByText('Handled before')).toBeInTheDocument();
    });

    // newestReport's rule: the report that reached us last, not the one with
    // the largest created_at.
    it('opens the linked report that arrived last', async () => {
      const arrivedLast = linkedReport('4'.repeat(64), T + 5);
      stubFetch({
        ...healthy,
        handlingRows: [],
        datedLabels: [],
        targeted: {
          events: [backdated, arrivedLast],
          report_arrivals: { [backdated.id]: T - 20, [arrivedLast.id]: T + 30 },
        },
      });
      window.history.pushState({}, '', `/reports?event=${LINKED_EVENT_ID}`);
      render(<TestApp><RoutedReports /></TestApp>);

      await waitFor(() => expect(window.location.pathname).toBe(`/reports/${arrivedLast.id}`));
    });
  });
});

describe('cold load does not render an unfiltered queue (#221)', () => {
  // Both tests use a QueryClient the test holds directly, so the precondition
  // can be "the reports query has genuinely settled" (checked against cache
  // state, not render output). A DOM-only precondition can't tell "the fetch
  // was issued" from "the fetch resolved and React re-rendered", and both the
  // loading skeleton and the blocked-gate skeleton look identical on screen,
  // so a render-based signal can't distinguish "still loading" from "blocked
  // by the gate" either. Cache state has no such ambiguity.
  function newTestQueryClient() {
    return new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 }, mutations: { retry: false, retryDelay: 0 } },
    });
  }

  it('keeps the skeleton up while the banned pubkeys list is still loading', async () => {
    // Reports resolve fast; this source never does. Before the fix the queue
    // painted the already-banned target as pending in the gap.
    stubFetch({ labels: 'empty', bannedPubkeys: 'resolves', bannedEvents: 'empty', decisions: 'empty', slow: ['bannedPubkeys'] });
    const queryClient = newTestQueryClient();
    renderReports(queryClient);

    // Positive precondition: the reports query has actually settled, not just
    // "some time has passed." Only once we know reports resolved does an
    // absent target mean "the gate is blocking," rather than "reports have
    // not loaded yet."
    await waitFor(() => expect(queryClient.getQueryState(['reports', RELAY_URL])?.status).toBe('success'));
    expect(screen.getByTestId('reports-loading-skeleton')).toBeInTheDocument();
    expect(screen.queryByText(REPORTED_NPUB)).not.toBeInTheDocument();
  });

  it('keeps the skeleton up while resolution labels are still loading', async () => {
    stubFetch({ labels: 'resolves', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty', slow: ['labels'] });
    const queryClient = newTestQueryClient();
    renderReports(queryClient);

    await waitFor(() => expect(queryClient.getQueryState(['reports', RELAY_URL])?.status).toBe('success'));
    expect(screen.getByTestId('reports-loading-skeleton')).toBeInTheDocument();
    expect(screen.queryByText(REPORTED_NPUB)).not.toBeInTheDocument();
  });

  // The decisions descriptor is what replaced main's `decisionsLoading` guard,
  // whose comment named its purpose: "This prevents auto-hidden CSAM from
  // briefly appearing in default view". Without this test, setting the
  // descriptor's `isPending` to a constant `false` leaves the whole suite
  // green -- decisions stops gating on LOADING and, since pendingReviewTargets
  // is derived entirely from allDecisions, auto-hidden targets paint in the
  // default queue for the duration of the fetch.
  it('keeps the skeleton up while moderation decisions are still loading', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty', slow: ['decisions'] });
    const queryClient = newTestQueryClient();
    renderReports(queryClient);

    await waitFor(() => expect(queryClient.getQueryState(['reports', RELAY_URL])?.status).toBe('success'));
    expect(screen.getByTestId('reports-loading-skeleton')).toBeInTheDocument();
    expect(screen.queryByText(REPORTED_NPUB)).not.toBeInTheDocument();
  });

  it('renders once every gating source has landed', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
  });
});

describe('cold error blocks the queue and offers an override (#221)', () => {
  it('reports the reports-query failure, not the resolution-unavailable pane, when both fail (#221 fix 1)', async () => {
    // The relay read failing is the more fundamental problem: if reports
    // itself can't load, resolution state is beside the point, and the
    // moderator should see the reports failure first.
    stubFetch({ reports: 'error', labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'error' });
    renderReports();

    expect(await screen.findByText(/failed to load reports/i)).toBeInTheDocument();
    expect(screen.queryByText(/resolution state is unavailable/i)).not.toBeInTheDocument();
  });

  it('blocks rather than presenting a resolved target as pending when decisions fails cold', async () => {
    // decisions is the source that would have hidden this target.
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'error' });
    renderReports();

    expect(await screen.findByText(/resolution state is unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/moderation decisions/i)).toBeInTheDocument();
    expect(screen.queryByText(REPORTED_NPUB)).not.toBeInTheDocument();
  });

  it('blocks when the banned accounts list fails cold', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'error', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    expect(await screen.findByText(/resolution state is unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/banned accounts/i)).toBeInTheDocument();
  });

  // banned-events is the only one of the four sources with no gating test of
  // its own: deleting its whole entry from `resolutionSources` leaves the
  // suite green, which would silently drop event targets back out of the
  // gate. Paired with the "hides a target resolved by the banned events list"
  // control above, this measures an actual un-hide.
  it('blocks when the banned posts list fails cold', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'error', decisions: 'empty', includeEventReport: true });
    renderReports();

    expect(await screen.findByText(/resolution state is unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/banned posts/i)).toBeInTheDocument();
    expect(screen.queryByText(REPORTED_NOTE)).not.toBeInTheDocument();
  });

  it('renders the unfiltered queue with a persistent warning once the moderator overrides', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'error', bannedEvents: 'empty', decisions: 'empty' });
    const user = userEvent.setup();
    renderReports();

    await user.click(await screen.findByRole('button', { name: /show the queue anyway/i }));

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    // The warning must persist alongside the list, not flash and vanish.
    expect(screen.getByText(/some of these may already be handled/i)).toBeInTheDocument();
  });

  it('warns that auto-hidden content can appear when decisions is the failed source', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'error' });
    const user = userEvent.setup();
    renderReports();

    await user.click(await screen.findByRole('button', { name: /show the queue anyway/i }));

    expect(await screen.findByText(/auto-hidden/i)).toBeInTheDocument();
  });

  it('keeps the cold labels warning once hide-resolved goes off', async () => {
    // The history view counts resolved rows with labels in its footer, so a
    // labels read that failed must stay named there, as it is in the default
    // view.
    stubFetch({ labels: 'error', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const user = userEvent.setup();
    renderReports();

    // hideResolved defaults to true, so the blocked pane replaces the queue,
    // filters included. The override is the only way to reach the switch.
    await user.click(await screen.findByRole('button', { name: /show the queue anyway/i }));
    await user.click(await screen.findByRole('switch', { name: /hide resolved/i }));

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    // The override is still on (component state, nothing reset it), so the
    // pane stays away either way. The persistent warning is driven by the
    // same blockingErrors set as the pane, so its presence is the signal that
    // labels still gate once hide-resolved is off.
    expect(screen.getByRole('switch', { name: /hide resolved/i })).not.toBeChecked();
    expect(screen.getByText(/some of these may already be handled/i)).toBeInTheDocument();
  });

  it('the blocked pane warns that overriding will include auto-hidden content', async () => {
    // Same fixture as "warns that auto-hidden content can appear..." above,
    // but asserted BEFORE clicking the override -- the pane's own paragraph,
    // not the post-override ResolutionOverrideWarning sentence, which the
    // other test already covers.
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'error' });
    renderReports();

    expect(await screen.findByText(/resolution state is unavailable/i)).toBeInTheDocument();
    expect(
      screen.getByText(/if you continue, the unfiltered queue will also include auto-hidden content/i)
    ).toBeInTheDocument();
  });

  it('the override does not show a stale banner for a source that has no data at all', async () => {
    // decisions fails cold (no seeded data), so it belongs in blockingErrors,
    // never in staleSources -- a stale banner for a source with no data at
    // all would report a nonsense age (updatedAt 0).
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'error' });
    const user = userEvent.setup();
    renderReports();

    await user.click(await screen.findByRole('button', { name: /show the queue anyway/i }));

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(screen.queryByText(/showing resolution state from/i)).not.toBeInTheDocument();
  });

  it('still blocks on a cold decisions error while hide-resolved is off', async () => {
    // Decisions carries gatesAlways because it also feeds
    // pendingReviewTargets, which is applied on every path, so it must keep
    // gating even once the hide-resolved toggle goes off.
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'error' });
    const user = userEvent.setup();
    renderReports();

    await user.click(await screen.findByRole('button', { name: /show the queue anyway/i }));
    await user.click(await screen.findByRole('switch', { name: /hide resolved/i }));

    // The persistent warning must still be present: decisions did not stop
    // gating just because hide-resolved went off.
    expect(screen.getByText(/some of these may already be handled/i)).toBeInTheDocument();
  });

  it('drops the cold labels warning in the pending-review view, which lists from decisions alone', async () => {
    stubFetch({ labels: 'error', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const failing = globalThis.fetch as unknown as typeof fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/resolution-state')) {
        // An auto-hidden target puts the pending-review toggle on screen.
        return jsonResponse({
          success: true,
          states: [{ target_type: 'pubkey', target_id: REPORTED_PUBKEY, action: 'auto_hidden', at: 1751000100 }],
          handling_rows: [],
        });
      }
      return failing(input, init);
    }));
    const user = userEvent.setup();
    renderReports();

    await user.click(await screen.findByRole('button', { name: /show the queue anyway/i }));
    expect(await screen.findByText(/some of these may already be handled/i)).toBeInTheDocument();
    await user.click(await screen.findByRole('switch', { name: /pending review/i }));

    // Precondition: this is the pending-review view, and the target is listed
    // in it.
    expect(screen.getByRole('switch', { name: /hide resolved/i })).toBeDisabled();
    expect(screen.getByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(screen.queryByText(/some of these may already be handled/i)).not.toBeInTheDocument();
  });

  it('shows no unavailable pane when every source is healthy', async () => {
    // Pinning the negative: a pane that renders unconditionally passes every
    // positive test above.
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    await screen.findByText(REPORTED_NPUB);
    expect(screen.queryByText(/resolution state is unavailable/i)).not.toBeInTheDocument();
  });
});

describe('the cold-load wait is bounded well under the poll interval (#221)', () => {
  // Fix 1's latch only helps once a source has FAILED. On a cold first load
  // there is no error yet, so a source that hangs keeps the moderator on the
  // bare skeleton with no Retry and no override, and every one of the four can
  // cause it. The 30s API_TIMEOUT_MS plus a retry is about a minute of that;
  // shortening the bound is the only thing that shrinks the window, and it is
  // twice the 15s poll interval that would have recovered the read anyway.
  //
  // Asserted at the AbortSignal boundary because that is where the bound is
  // actually applied; adminApi's own tests cover the plumbing beneath it.
  it('gives the four resolution reads a shorter deadline than the rest of the app', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    await screen.findByText(REPORTED_NPUB);

    const bounds = timeoutSpy.mock.calls.map(([ms]) => ms);
    // The three D1/list-backed sources are shortened to 8s; the label read,
    // which can walk the relay, gets 28s instead.
    expect(bounds.filter(ms => ms === 8_000).length).toBeGreaterThanOrEqual(3);
    expect(bounds).toContain(28_000);
    // The reports query itself is untouched, so the change stays scoped to the
    // reads that gate the queue rather than becoming an app-wide retiming.
    expect(bounds).toContain(30_000);

    timeoutSpy.mockRestore();
  });
});

describe('the label read is asked once', () => {
  // A retry re-runs the worker's whole relay walk unless the worker reads its
  // own label copy, and the relay keeps running an abandoned query for up to
  // 30s, so a failed label read must settle after ONE request and hand the
  // moderator the blocked pane's Retry button.
  it('does not retry a failed resolution-label read, and still offers Retry', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const healthy = globalThis.fetch as unknown as typeof fetch;
    let labelCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/resolution-label-targets')) {
        labelCalls += 1;
        return jsonResponse({ success: false, error: 'relay timed out' }, 502);
      }
      return healthy(input, init);
    }));
    // Inherits React Query's default retry (TestApp's own client turns it off,
    // which would mask the regression), so removing `retry: false` from the
    // label query makes this go red.
    renderReports(new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } }));

    expect(await screen.findByRole('button', { name: /^retry$/i })).toBeInTheDocument();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(labelCalls).toBe(1);
  });
});

describe('the blocked pane Retry re-runs only what failed', () => {
  it('does not re-walk the feed or re-ask sources that answered', async () => {
    const fetchMock = stubFetch({ labels: 'error', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const user = userEvent.setup();
    renderReports();

    const retry = await screen.findByRole('button', { name: /^retry$/i });
    const count = (needle: string) => fetchMock.mock.calls
      .filter(([input]) => String(input instanceof Request ? input.url : input).includes(needle)).length;
    const feed = () => fetchMock.mock.calls.filter(([input]) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.includes('/api/reports') && !url.includes('/api/reports/resolved');
    }).length;
    const before = { feed: feed(), labels: count('/api/resolution-label-targets'), decisions: count('/api/resolution-state'), rpc: count('/api/relay-rpc') };

    await user.click(retry);
    await waitFor(() => expect(count('/api/resolution-label-targets')).toBe(before.labels + 1));

    expect(feed()).toBe(before.feed);
    expect(count('/api/resolution-state')).toBe(before.decisions);
    expect(count('/api/relay-rpc')).toBe(before.rpc);
  });
});

// The positive side of the Retry predicate: what the button DOES re-run. The
// describe above pins that it leaves answered sources alone.
describe('the blocked pane Retry re-runs what failed', () => {
  // Wraps the healthy stub so a test can switch an endpoint to failing mid-run.
  function failableFetch(state: Parameters<typeof stubFetch>[0]) {
    stubFetch(state);
    const healthy = globalThis.fetch as unknown as typeof fetch;
    const failing = new Set<string>();
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      for (const needle of failing) {
        if (url.includes(needle)) return jsonResponse({ success: false, error: 'relay timed out' }, 502);
      }
      return healthy(input, init);
    }));
    const count = (needle: string) => calls.filter(u => u.includes(needle)).length;
    const feed = () => count('needs_attention');
    return { failing, count, feed };
  }

  it('re-runs the feed when it has no reports', async () => {
    // A cold feed failure raises its own pane, so the resolution pane (and its
    // Retry) only shows beside a deep link's report, which the single-target
    // lookup supplies without the feed.
    const linkedId = '2'.repeat(64);
    const linked = { ...EVENT_REPORT, id: '3'.repeat(64), tags: [['e', linkedId, 'spam']] };
    const net = failableFetch({
      labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty',
      targeted: { events: [linked] },
    });
    net.failing.add('needs_attention');
    net.failing.add('/api/resolution-label-targets');
    function Routed() {
      const { pathname } = useLocation();
      return <Reports relayUrl={RELAY_URL} selectedReportId={pathname.match(/^\/reports\/([0-9a-f]{64})$/)?.[1]} />;
    }
    window.history.pushState({}, '', `/reports?event=${linkedId}`);
    const user = userEvent.setup();
    render(<TestApp queryClient={new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })}><Routed /></TestApp>);

    const retry = await screen.findByRole('button', { name: /^retry$/i });
    const before = net.feed();
    await user.click(retry);
    await waitFor(() => expect(net.feed()).toBe(before + 1));
  });

  it('re-runs the feed when it has reports but its last refresh errored', async () => {
    const net = failableFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    const user = userEvent.setup();
    renderReports(client);
    await screen.findByText(REPORTED_NPUB);

    // The feed's next read fails (data kept, error set), and labels fail cold
    // after a refresh so the pane is raised by a different source.
    net.failing.add('needs_attention');
    net.failing.add('/api/resolution-label-targets');
    client.removeQueries({ queryKey: ['resolution-label-targets'] });
    await act(async () => { await client.refetchQueries({ queryKey: ['reports'] }); });
    expect(client.getQueryState(['reports', RELAY_URL])?.error).toBeTruthy();
    expect(client.getQueryData(['reports', RELAY_URL])).toBeTruthy();

    const retry = await screen.findByRole('button', { name: /^retry$/i });
    const before = net.feed();
    await user.click(retry);
    await waitFor(() => expect(net.feed()).toBe(before + 1));
  });

  it('re-runs a source with cached data only once when Retry is clicked twice before it disables', async () => {
    const net = failableFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    renderReports(client);
    await screen.findByText(REPORTED_NPUB);

    // Labels answered once, then their refresh fails (warm error); decisions
    // fails cold, which is what raises the pane.
    net.failing.add('/api/resolution-label-targets');
    await act(async () => { await client.refetchQueries({ queryKey: ['resolution-label-targets'] }); });
    expect(client.getQueryData(['resolution-label-targets', RELAY_URL])).toBeTruthy();
    expect(client.getQueryState(['resolution-label-targets', RELAY_URL])?.error).toBeTruthy();
    net.failing.add('/api/resolution-state');
    // Keep the active observer mounted. Removing the entry then refetching
    // relied on an unrelated render recreating it between the two calls.
    await act(async () => { await client.resetQueries({ queryKey: ['resolution-state'] }); });

    const retry = await screen.findByRole('button', { name: /^retry$/i });
    const before = net.count('/api/resolution-label-targets');
    await act(async () => {
      retry.click();
      // A second click can arrive before the query observer disables the button.
      retry.click();
    });
    await waitFor(() => expect(net.count('/api/resolution-label-targets')).toBe(before + 1));
  });
});

describe('the blocked pane Retry waits for the reads it started', () => {
  it('is disabled while a retried read is in flight, then enabled again', async () => {
    stubFetch({ labels: 'error', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const healthy = globalThis.fetch as unknown as typeof fetch;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let labelCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/resolution-label-targets')) {
        labelCalls += 1;
        // The first read fails at once; the retry is held in flight.
        if (labelCalls > 1) await gate;
        return jsonResponse({ success: false, error: 'relay timed out' }, 502);
      }
      return healthy(input, init);
    }));
    const user = userEvent.setup();
    renderReports(new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } }));

    const retry = await screen.findByRole('button', { name: /^retry$/i });
    expect(retry).toBeEnabled();
    await user.click(retry);

    await waitFor(() => expect(labelCalls).toBe(2));
    const waiting = screen.getByRole('button', { name: /^retry$/i });
    await waitFor(() => expect(waiting).toBeDisabled());
    await user.click(waiting);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(labelCalls).toBe(2);

    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByRole('button', { name: /^retry$/i })).toBeEnabled());
  });
});

describe('the blocked pane Retry waits for the feed it re-ran', () => {
  it('stays disabled while the re-run feed is in flight even after the sources settle', async () => {
    const linkedId = '2'.repeat(64);
    const linked = { ...EVENT_REPORT, id: '3'.repeat(64), tags: [['e', linkedId, 'spam']] };
    stubFetch({
      labels: 'error', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty',
      targeted: { events: [linked] },
    });
    const healthy = globalThis.fetch as unknown as typeof fetch;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let feedCalls = 0;
    let labelCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('needs_attention')) {
        feedCalls += 1;
        // Cold failure first; the re-run is held in flight.
        if (feedCalls > 1) await gate;
        return jsonResponse({ success: false, error: 'relay timed out' }, 502);
      }
      if (url.includes('/api/resolution-label-targets')) labelCalls += 1;
      return healthy(input, init);
    }));
    function Routed() {
      const { pathname } = useLocation();
      return <Reports relayUrl={RELAY_URL} selectedReportId={pathname.match(/^\/reports\/([0-9a-f]{64})$/)?.[1]} />;
    }
    window.history.pushState({}, '', `/reports?event=${linkedId}`);
    const user = userEvent.setup();
    render(<TestApp queryClient={new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })}><Routed /></TestApp>);

    await user.click(await screen.findByRole('button', { name: /^retry$/i }));
    await waitFor(() => expect(feedCalls).toBe(2));
    // The label read it also re-ran fails at once, so only the feed is in flight.
    await waitFor(() => expect(labelCalls).toBe(2));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.getByRole('button', { name: /^retry$/i })).toBeDisabled();

    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByRole('button', { name: /^retry$/i })).toBeEnabled());
  });
});

describe('a second Retry joins the feed walk already running', () => {
  it('issues no new feed request while one is in flight', async () => {
    // A cancelRefetch restart only applies to a query that has data, so the feed
    // here has reports and a failed refresh (a warm error), which Retry re-runs.
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const healthy = globalThis.fetch as unknown as typeof fetch;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let feedCalls = 0;
    let labelsFail = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('needs_attention')) {
        feedCalls += 1;
        // 1: healthy first read. 2: the refresh that fails. 3+: Retry, held.
        if (feedCalls === 2) return jsonResponse({ success: false, error: 'relay timed out' }, 502);
        if (feedCalls >= 3) { await gate; return jsonResponse({ success: false, error: 'relay timed out' }, 502); }
      }
      if (labelsFail && url.includes('/api/resolution-label-targets')) {
        return jsonResponse({ success: false, error: 'relay timed out' }, 502);
      }
      return healthy(input, init);
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    renderReports(client);
    await screen.findByText(REPORTED_NPUB);

    labelsFail = true;
    client.removeQueries({ queryKey: ['resolution-label-targets'] });
    await act(async () => { await client.refetchQueries({ queryKey: ['reports'] }); });
    expect(client.getQueryData(['reports', RELAY_URL])).toBeTruthy();
    expect(client.getQueryState(['reports', RELAY_URL])?.error).toBeTruthy();

    const retry = await screen.findByRole('button', { name: /^retry$/i });
    await act(async () => { retry.click(); });
    await waitFor(() => expect(feedCalls).toBe(3));
    await waitFor(() => expect(retry).toBeDisabled());

    // A second Retry that gets past the disabled button (a click queued before
    // React rendered it disabled): call the handler itself. It must join the
    // feed walk in flight rather than cancel it and start another.
    const propsKey = Object.keys(retry).find(key => key.startsWith('__reactProps'))!;
    const onClick = (retry as unknown as Record<string, { onClick: () => void }>)[propsKey].onClick;
    await act(async () => { onClick(); });
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(feedCalls).toBe(3);
    await act(async () => { release(); });
  });
});

describe('a window focus does not start another walk of a failed read', () => {
  async function focusWindow() {
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  afterEach(() => focusManager.setFocused(undefined));

  it('leaves an errored feed alone', async () => {
    const fetchMock = stubFetch({ reports: 'error', labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const feed = () => fetchMock.mock.calls.filter(([i]) => {
      const u = String(i instanceof Request ? i.url : i);
      return u.includes('/api/reports') && !u.includes('/api/reports/resolved');
    }).length;
    renderReports(new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } }));
    await waitFor(() => expect(feed()).toBeGreaterThanOrEqual(1));
    await new Promise(resolve => setTimeout(resolve, 50));
    const before = feed();

    await focusWindow();
    expect(feed()).toBe(before);
  });

  it('leaves errored resolution labels alone', async () => {
    const fetchMock = stubFetch({ labels: 'error', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const labels = () => fetchMock.mock.calls.filter(([i]) =>
      String(i instanceof Request ? i.url : i).includes('/api/resolution-label-targets')).length;
    renderReports(new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } }));
    await screen.findByRole('button', { name: /^retry$/i });
    const before = labels();

    await focusWindow();
    expect(labels()).toBe(before);
  });
});

describe('the escape hatch survives the poll that follows a cold failure (#221)', () => {
  // React Query resets a data-less query to `{error: null, status: 'pending'}`
  // the moment a refetch starts (query-core's fetchState, reached from the
  // 'fetch' action), and refetchInterval keeps polling errored queries. Reading
  // the live `error` alone therefore makes a CONTINUOUSLY failing source look
  // like a first load again on every cycle. Since the cold-load skeleton is
  // checked before the blocked pane, that would take Retry and "Show the queue
  // anyway" off the screen for most of each cycle, out from under the cursor.
  //
  // Both directions matter, so both are tested: the latch has to hold across an
  // in-flight retry, and it has to RELEASE when the source genuinely recovers,
  // or the pane would outlive the failure it describes.

  // Fails /api/decisions for the first `failures` attempts, then hands back
  // whatever `after` produces. Everything else stays healthy.
  function stubDecisionsFailingThen(
    failures: number,
    after: (healthy: typeof fetch, input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  ) {
    let attempts = 0;
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const healthy = globalThis.fetch as unknown as typeof fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/resolution-state')) {
        attempts += 1;
        if (attempts <= failures) {
          return jsonResponse({ success: false, error: 'cold start timeout' }, 500);
        }
        return after(healthy, input, init);
      }
      return healthy(input, init);
    }));
    return () => attempts;
  }

  it('holds the blocked pane while the failed source is mid-retry, instead of falling back to the skeleton', async () => {
    // `retry: 1` means two attempts, so failing three exhausts the retry and
    // settles into an error. The fourth attempt (driven by the Retry button)
    // never resolves: that is exactly the window in which React Query has
    // cleared `error` and put the query back to 'pending' with no data.
    const never = new Promise<Response>(() => {});
    const attempts = stubDecisionsFailingThen(3, () => never);
    const user = userEvent.setup();
    renderReports();

    expect(await screen.findByRole('button', { name: /show the queue anyway/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^retry$/i }));
    await waitFor(() => expect(attempts()).toBeGreaterThan(3));

    // The in-flight retry must not swap the pane for a bare skeleton.
    expect(screen.queryByTestId('reports-loading-skeleton')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /show the queue anyway/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^retry$/i })).toBeInTheDocument();
  });

  it('drops the blocked pane once the failed source actually recovers', async () => {
    // The inverse. errorUpdateCount only ever increments, so if `hasData`
    // turning true were not the release condition, the pane would stick
    // forever and no amount of recovery would clear it.
    const attempts = stubDecisionsFailingThen(3, (healthy, input, init) => healthy(input, init));
    const user = userEvent.setup();
    renderReports();

    await user.click(await screen.findByRole('button', { name: /^retry$/i }));

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(screen.queryByText(/resolution state is unavailable/i)).not.toBeInTheDocument();
    // Nothing else could have un-blocked it: the source really did re-fetch.
    expect(attempts()).toBeGreaterThan(3);
  });
});

describe('the override is scoped to the sources it was granted for (#221)', () => {
  // The blocked pane names the sources it is blocking on, and shows an extra
  // consent paragraph only when DECISIONS is one of them, because proceeding
  // without decisions also drops the exclusion that keeps auto-hidden content
  // out of the default view. A single blanket "overridden" flag let consent
  // given for one source stand in for consent to a different one that failed
  // later, and the moderator never saw that paragraph.

  function stubWithFailingDecisionsSwitch(base: SourceState) {
    let decisionsHealthy = true;
    let attempts = 0;
    stubFetch(base);
    const healthy = globalThis.fetch as unknown as typeof fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/resolution-state')) {
        attempts += 1;
        if (!decisionsHealthy) return jsonResponse({ success: false, error: 'cold start timeout' }, 500);
      }
      return healthy(input, init);
    }));
    return {
      breakDecisions: () => { decisionsHealthy = false; },
      decisionsAttempts: () => attempts,
    };
  }

  it('re-blocks when a source outside the override fails, rather than silently covering it', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 }, mutations: { retry: false, retryDelay: 0 } },
    });
    const { breakDecisions } = stubWithFailingDecisionsSwitch({
      labels: 'empty', bannedPubkeys: 'error', bannedEvents: 'empty', decisions: 'empty',
    });
    const user = userEvent.setup();
    renderReports(queryClient);

    // Only banned-pubkeys is blocking, so this consent is about that list alone:
    // the auto-hidden paragraph is not on screen to be consented to.
    expect(await screen.findByText(/banned accounts/i)).toBeInTheDocument();
    expect(
      screen.queryByText(/if you continue, the unfiltered queue will also include auto-hidden content/i)
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /show the queue anyway/i }));
    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();

    // decisions now fails with nothing cached to fall back on. Clearing its
    // entry first is what makes the failure COLD rather than warm: placeholder
    // data only fills in while a query is still pending, so a source that
    // settles into an error with no cached data has none to show. resetQueries
    // reproduces that (a gcTime eviction, a cache reset) without waiting out a
    // timer.
    breakDecisions();
    await act(async () => {
      await queryClient.resetQueries({ queryKey: ['resolution-state'] });
    });

    expect(await screen.findByText(/resolution state is unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/moderation decisions/i)).toBeInTheDocument();
    // The whole point: the moderator is asked about THIS source, and sees the
    // consequence that is specific to it.
    expect(
      screen.getByText(/if you continue, the unfiltered queue will also include auto-hidden content/i)
    ).toBeInTheDocument();
  });

  it('keeps covering the same source when it fails again on a later poll', async () => {
    // The inverse, and the reason this is a Set rather than a re-prompt every
    // cycle: re-asking about a source already acknowledged would put the
    // moderator back on the blocked pane every 15s.
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 }, mutations: { retry: false, retryDelay: 0 } },
    });
    let bannedPubkeyAttempts = 0;
    stubFetch({ labels: 'empty', bannedPubkeys: 'error', bannedEvents: 'empty', decisions: 'empty' });
    const healthy = globalThis.fetch as unknown as typeof fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/relay-rpc') && String(init?.body ?? '').includes('listbannedpubkeys')) {
        bannedPubkeyAttempts += 1;
      }
      return healthy(input, init);
    }));
    const user = userEvent.setup();
    renderReports(queryClient);

    await user.click(await screen.findByRole('button', { name: /show the queue anyway/i }));
    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();

    const before = bannedPubkeyAttempts;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['banned-pubkeys'] });
    });
    expect(bannedPubkeyAttempts).toBeGreaterThan(before);

    // Same source, same failure, already acknowledged: no re-prompt.
    expect(screen.queryByText(/resolution state is unavailable/i)).not.toBeInTheDocument();
    expect(screen.getByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(screen.getByText(/some of these may already be handled/i)).toBeInTheDocument();
  });
});

describe('offline pauses resolution sources instead of failing them (#221)', () => {
  afterEach(() => {
    // Guard against a failing assertion above leaving the manager offline for
    // later tests in this file.
    onlineManager.setOnline(true);
  });

  // This test leaks a stray console.warn: a paused query appears to resume
  // after the test unmounts and warns past the file-level console spy and
  // teardown. The exact mechanism was not confirmed and the interception
  // point was not found. It doesn't affect this test's assertions or
  // pass/fail status; flagged here so a later test's console spy silently
  // absorbing it isn't mistaken for that test's own noise.
  it('explains the queue cannot check resolution state while offline, instead of an indefinite skeleton', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    // Set offline before mount: React Query only reaches fetchStatus 'paused'
    // when a query wants to start a fetch while the manager reports offline.
    // Going offline mid-fetch would not retroactively pause an in-flight call.
    onlineManager.setOnline(false);
    renderReports();

    expect(await screen.findByText(/cannot check .*while offline/i)).toBeInTheDocument();
    expect(screen.queryByTestId('reports-loading-skeleton')).not.toBeInTheDocument();
  });

  // The offline block is the one state fetchStatus 'paused' never times out
  // of on its own -- there's no fetch in flight for the 30s AbortSignal
  // timeout to fire on -- so unlike a cold error it can persist indefinitely.
  // That matters because onlineManager keys on navigator.onLine, a known
  // false-negative source (captive portals, some VM/container network
  // stacks, some Electron/Linux setups): a moderator with working
  // connectivity and a lying navigator.onLine needs a way out that doesn't
  // depend on the browser's offline signal ever clearing.
  it('offers a working override instead of a permanent lock-out when blocked offline (#221)', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    onlineManager.setOnline(false);
    const user = userEvent.setup();
    renderReports();

    await user.click(await screen.findByRole('button', { name: /show the queue anyway/i }));

    // The offline pane must not simply re-render itself: overriding has to
    // move the moderator off the dead end.
    expect(screen.queryByText(/resolution state is unavailable while offline/i)).not.toBeInTheDocument();
    // The persistent warning proves the override is what let it through, the
    // same signal the cold-error override tests above rely on.
    expect(screen.getByText(/some of these may already be handled/i)).toBeInTheDocument();

    // Proves it isn't a one-way door either: once connectivity genuinely
    // returns, the paused sources resume and the queue reflects real data,
    // it doesn't stay stuck on whatever the override bypassed.
    onlineManager.setOnline(true);
    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
  });

  // The one route into 'paused' that starts from a SETTLED error rather than a
  // first load, and the only thing the `!isPaused` term in hasColdFailed is
  // for. errorUpdateCount only ever increments, so without that term a source
  // that failed cold stays latched in blockingErrors even after the browser
  // goes offline: blockingLoadPaused is empty, the offline branch is never
  // reached, and the moderator is told the block "usually clears on the next
  // automatic refresh" -- false while there is no connection, and it withholds
  // the one diagnosis that explains why Retry does nothing.
  it('re-reports an already-failed source as offline once connectivity drops', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'error' });
    const user = userEvent.setup();
    renderReports();

    // Precondition: blocked by a settled cold error, not by offline.
    expect(
      await screen.findByText(/the queue cannot tell which reports have already been handled/i)
    ).toBeInTheDocument();
    expect(screen.queryByText(/while offline/i)).not.toBeInTheDocument();

    onlineManager.setOnline(false);
    // Re-entering fetch while the manager reports offline is the only way a
    // query reaches fetchStatus 'paused'; the 15s poll would do it too, and
    // Retry does it deterministically.
    await user.click(screen.getByRole('button', { name: /^retry$/i }));

    expect(await screen.findByText(/cannot check .*while offline/i)).toBeInTheDocument();
  });
});

describe('warm failure keeps the stale filter and says so (#221)', () => {
  // Driving the real 15s poll with fake timers (as the brief's first draft
  // did) hung: React Query's internal retry/backoff scheduling under fake
  // timers left the test unable to settle within the 5s test timeout, and a
  // timed-out `vi.useFakeTimers()` test leaks fake timers into whatever runs
  // next in the file. The brief anticipated this and names the fallback used
  // here: seed the cache with good data via a QueryClient the test holds
  // directly, then render with a fetch that fails for that one source. That
  // reaches the same warm state (hasData && error) without touching the
  // clock at all.
  it('still hides a target resolved by a source whose refresh has started failing', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 }, mutations: { retry: false, retryDelay: 0 } },
    });
    // Past staleTime (30s) so the query refetches on mount instead of
    // serving the seeded data forever.
    const seededAt = Date.now() - 60_000;
    queryClient.setQueryData(['banned-pubkeys'], [{ pubkey: REPORTED_PUBKEY }], { updatedAt: seededAt });

    stubFetch({ labels: 'empty', bannedPubkeys: 'error', bannedEvents: 'empty', decisions: 'empty' });
    renderReports(queryClient);

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    // The target stays hidden using the stale (seeded) banned-pubkeys data,
    // not just because the fetch happens to still be pending.
    expect(screen.queryByText(REPORTED_NPUB)).not.toBeInTheDocument();
    expect(await screen.findByText(/showing resolution state from/i)).toBeInTheDocument();

    // Nothing left running: the failed query has retry:false, so it settles
    // into an error state on its own without needing a manual cleanup.
  });

  it('shows no stale banner while every source is refreshing cleanly', async () => {
    // The negative. A banner rendered unconditionally passes the test above.
    stubFetch({ labels: 'empty', bannedPubkeys: 'resolves', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    expect(screen.queryByText(/showing resolution state from/i)).not.toBeInTheDocument();
  });
});

describe('truncated resolution history is stated, not silent (#221)', () => {
  // Only ONE source can still report a bound. The decisions read is now a
  // projection over the whole table with no cap, so it has nothing to truncate;
  // the label pager keeps a page bound purely as a safety valve, and that is
  // what this stub trips. `oldest_covered` is unix seconds here, matching the
  // Nostr created_at the bound is derived from.
  //
  // The old two-source variant of this helper is gone with the second bound.
  function stubTruncated(oldestCoveredUnixSeconds: number | null, truncated: boolean) {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const healthy = globalThis.fetch as unknown as typeof fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/resolution-label-targets')) {
        return jsonResponse({
          success: true,
          targets: [],
          truncated,
          oldest_covered: oldestCoveredUnixSeconds,
        });
      }
      return healthy(input, init);
    }));
  }

  // Independent of production's toLocaleDateString call: derives the
  // expected day/month/year from the raw UTC epoch via Date's UTC getters
  // and a hardcoded month table, rather than reusing the component's own
  // Intl options object. A wrong CHOICE of format options in production
  // (not just a wrong VALUE) would still be caught, since this never
  // constructs its expectation by calling toLocaleDateString itself.
  const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function assertBannerShowsUtcDate(epochMs: number) {
    const d = new Date(epochMs);
    const day = String(d.getUTCDate());
    const month = MONTH_ABBR[d.getUTCMonth()];
    const year = String(d.getUTCFullYear());
    const banner = screen.getByText(/resolution history only reaches back to/i);
    const text = banner.textContent ?? '';
    expect(text).toContain(day);
    expect(text).toContain(month);
    expect(text).toContain(year);
    expect(text).toContain('UTC');
  }

  it('names the date resolution history reaches back to, in UTC', async () => {
    stubTruncated(Date.parse('2026-06-14T00:00:00Z') / 1000, true);
    renderReports();

    expect(await screen.findByText(/resolution history only reaches back to/i)).toBeInTheDocument();
    // The banner renders in UTC regardless of the runner's local timezone, so
    // the expected date is stable rather than derived from the runner's clock.
    assertBannerShowsUtcDate(Date.parse('2026-06-14T00:00:00Z'));
  });

  // The test above lands exactly on midnight UTC, which only a negative
  // runner offset (west of UTC) shifts to the previous day -- a positive
  // offset (east of UTC) leaves it alone. That made the `timeZone: 'UTC'`
  // guard pass silently under TZ=UTC and every east-of-UTC zone, including
  // conventional CI. These two fixtures straddle midnight UTC in both
  // directions and assert the same UTC calendar date, so dropping the
  // explicit zone is caught regardless of which side of UTC the runner sits
  // on (the runner's own zone, offset exactly 0, still can't shift anything --
  // that's arithmetic, not a coverage gap).
  it('names the date resolution history reaches back to, in UTC, shortly after midnight', async () => {
    stubTruncated(Date.parse('2026-06-14T00:30:00Z') / 1000, true);
    renderReports();

    expect(await screen.findByText(/resolution history only reaches back to/i)).toBeInTheDocument();
    assertBannerShowsUtcDate(Date.parse('2026-06-14T00:30:00Z'));
  });

  it('names the date resolution history reaches back to, in UTC, shortly before midnight', async () => {
    stubTruncated(Date.parse('2026-06-14T23:30:00Z') / 1000, true);
    renderReports();

    expect(await screen.findByText(/resolution history only reaches back to/i)).toBeInTheDocument();
    assertBannerShowsUtcDate(Date.parse('2026-06-14T23:30:00Z'));
  });

  // REMOVED with the second bound: 'shows the more restrictive of two
  // differently-truncated sources'. It pinned the Math.max-over-two-sources
  // direction, and the decisions read no longer contributes a bound to compare
  // against -- it is a projection over the whole table. The replacement below
  // asserts the stronger property that made it obsolete.
  it('reports no bound at all for the uncapped decisions read', async () => {
    // stubFetch's decisions branch carries no truncated/oldest_covered, because
    // the endpoint has none to carry. If a cap were reintroduced there, this is
    // the test that should start failing.
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'resolves' });
    renderReports();

    await waitFor(() => expect(screen.getByText(/0 pending/i)).toBeInTheDocument());
    expect(screen.queryByText(/resolution history only reaches back to/i)).not.toBeInTheDocument();
  });

  it('shows no truncation banner when the window covers everything', async () => {
    stubTruncated(Date.parse('2026-06-14T00:00:00Z') / 1000, false);
    renderReports();

    await screen.findByText(REPORTED_NPUB);
    expect(screen.queryByText(/resolution history only reaches back to/i)).not.toBeInTheDocument();
  });

  it('shows no truncation banner for a capped LABELS read while hide-resolved is off', async () => {
    // The labels window is only relevant when the resolution is actually being
    // subtracted, which is what hide-resolved controls. Decisions is left
    // untruncated here so this measures the labels half on its own. No cold
    // error, so the switch is reachable directly.
    stubTruncated(Date.UTC(2026, 5, 14) / 1000, true);
    const user = userEvent.setup();
    renderReports();

    expect(await screen.findByText(/resolution history only reaches back to/i)).toBeInTheDocument();

    await user.click(await screen.findByRole('switch', { name: /hide resolved/i }));

    expect(screen.queryByText(/resolution history only reaches back to/i)).not.toBeInTheDocument();
  });

  // REPLACES 'states the truncated window in the pending-review view, which is
  // built entirely from that read'. That test existed because the CSAM queue is
  // built 100% from the decisions read, so an auto_hidden row ageing out of the
  // 1000-row cap dropped its target with nothing on screen saying the window had
  // a floor. The read is uncapped now, so the floor is gone rather than merely
  // disclosed -- but the view still has to be populated from the new `states`
  // projection, and it still must not claim a bound.
  it('builds the pending-review view from the uncapped read, with no window to state', async () => {
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const healthy = globalThis.fetch as unknown as typeof fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/resolution-state')) {
        return jsonResponse({
          success: true,
          // An auto-hidden, not-yet-confirmed target: what puts a row in the
          // pending-review queue and makes its toggle appear at all.
          states: [{
            target_type: 'pubkey',
            target_id: REPORTED_PUBKEY,
            action: 'auto_hidden',
            at: 1751000100,
          }],
          handling_rows: [],
        });
      }
      return healthy(input, init);
    }));

    const user = userEvent.setup();
    renderReports();

    await user.click(await screen.findByRole('switch', { name: /pending review/i }));

    // Precondition: this really is the pending-review view, not the default one.
    expect(screen.getByRole('switch', { name: /hide resolved/i })).toBeDisabled();
    // And the target actually landed in it, so this is not passing on an empty view.
    expect(screen.getByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(screen.queryByText(/resolution history only reaches back to/i)).not.toBeInTheDocument();
  });

  it('shows no truncation banner against a worker that predates the field', async () => {
    // Pages and the worker deploy separately; a missing field is not truncation.
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    renderReports();

    await screen.findByText(REPORTED_NPUB);
    expect(screen.queryByText(/resolution history only reaches back to/i)).not.toBeInTheDocument();
  });
});

describe('one retry absorbs a single transient failure (#221)', () => {
  // `retry: 1` (up from `retry: false`) is the other half of the cold-error
  // policy: blocking on four sources is only payable because a single
  // transient failure no longer costs a whole 15s poll cycle. Without this
  // test, reverting all four queries to `retry: false` leaves the suite
  // green -- every other test either never fails a source or fails it
  // permanently, so no assertion can tell one attempt from two.
  //
  // The recovery here can only come from the retry: `refetchInterval` is
  // 15s and this test settles in milliseconds.
  it('recovers a source that fails once, instead of blocking the queue', async () => {
    let decisionsAttempts = 0;
    stubFetch({ labels: 'empty', bannedPubkeys: 'empty', bannedEvents: 'empty', decisions: 'empty' });
    const healthy = globalThis.fetch as unknown as typeof fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/resolution-state')) {
        decisionsAttempts += 1;
        if (decisionsAttempts === 1) {
          return jsonResponse({ success: false, error: 'cold start timeout' }, 500);
        }
      }
      return healthy(input, init);
    }));

    renderReports();

    expect(await screen.findByText(REPORTED_NPUB)).toBeInTheDocument();
    expect(screen.queryByText(/resolution state is unavailable/i)).not.toBeInTheDocument();
    expect(decisionsAttempts).toBeGreaterThan(1);
  });
});
