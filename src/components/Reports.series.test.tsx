// ABOUTME: The queue groups reports on a Divine list by the list's address, not by the version each names.
// ABOUTME: Covers the row, its handled state through Hide resolved, the filter, a deep link and the pane's props.

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { nip19 } from 'nostr-tools';
import TestApp from '@/test/TestApp';
import { EMPTY_RESOLVED_PAGE } from '@/test/resolvedHistory';
import { useIsMobile } from '@/hooks/useIsMobile';
import { Reports } from './Reports';

vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: vi.fn(() => false) }));

// Renders which report the pane opened and the group target it was handed.
vi.mock('@/components/ReportDetail', () => ({
  ReportDetail: ({ report, groupTarget, seriesItems, handledBefore, queueHandled, targetReportsMayBePartial }: {
    targetReportsMayBePartial?: boolean;
    report: { id: string } | null;
    handledBefore?: unknown;
    queueHandled?: boolean;
    groupTarget?: { type: string; value: string } | null;
    seriesItems?: ReadonlyMap<string, unknown>;
  }) =>
    report ? (
      <div
        data-testid="report-detail"
        data-group-type={groupTarget?.type ?? 'none'}
        data-series-items={seriesItems?.size ?? 'none'}
        data-handled-before={handledBefore ? 'yes' : 'no'}
        data-queue-handled={queueHandled ? 'yes' : 'no'}
        data-partial={targetReportsMayBePartial ? 'yes' : 'no'}
      >
        {report.id}
      </div>
    ) : null,
}));

const RELAY_URL = 'wss://relay.example';
const AUTHOR = 'a1'.repeat(32);
const REPORTER = 'b2'.repeat(32);
const PLAIN_EVENT = 'c3'.repeat(32);
const V1 = 'd4'.repeat(32);
const V2 = 'e5'.repeat(32);
const D = 'episodes-test';
const ADDRESS = `30005:${AUTHOR}:${D}`;
const ROW_KEY = `address:${ADDRESS}`;

function listReport(id: string, version: string, createdAt: number, d = D) {
  return {
    id,
    pubkey: REPORTER,
    created_at: createdAt,
    kind: 1984,
    tags: [
      ['e', version, 'spam'],
      ['p', AUTHOR, 'spam'],
      ['a', `30005:${AUTHOR}:${d}`],
    ],
    content: '',
    sig: 'f6'.repeat(64),
  };
}
const R1 = listReport('11'.repeat(32), V1, 1751000000);
const R2 = listReport('22'.repeat(32), V2, 1751000010);
const PLAIN = {
  id: '33'.repeat(32),
  pubkey: REPORTER,
  created_at: 1751000020,
  kind: 1984,
  tags: [['e', PLAIN_EVENT, 'spam'], ['p', AUTHOR, 'spam']],
  content: '',
  sig: 'f6'.repeat(64),
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type HandlingRow = { target_type: string; target_id: string; action: string; moderator_pubkey: string; at: number };

function stubWorker(events: unknown[], handlingRows: HandlingRow[] = [], lookupEvents: unknown[] = []) {
  const lookups = { count: 0 };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/api/reports/resolved')) return jsonResponse(EMPTY_RESOLVED_PAGE);
    if (url.includes('/api/reports?event=') || url.includes('/api/reports?pubkey=')) {
      lookups.count += 1;
      return jsonResponse({ success: true, events: lookupEvents });
    }
    if (url.includes('/api/reports')) return jsonResponse({ success: true, events, truncated: false });
    if (url.includes('/api/resolution-label-targets')) {
      return jsonResponse({ success: true, targets: [], truncated: false, oldest_covered: null });
    }
    if (url.includes('/api/resolution-state')) {
      return jsonResponse({ success: true, handling_rows: handlingRows, states: [] });
    }
    if (url.includes('/api/decisions')) return jsonResponse({ success: true, decisions: [] });
    if (url.includes('/api/relay-rpc')) return jsonResponse({ success: true, result: [] });
    return jsonResponse({ success: true });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, lookups };
}

function renderQueue() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  render(
    <TestApp queryClient={queryClient}>
      <Reports relayUrl={RELAY_URL} />
    </TestApp>
  );
}

const rowKeys = () => [...document.querySelectorAll('[data-row-key]')].map(el => el.getAttribute('data-row-key'));
const handledAt = (type: string, id: string, at: number): HandlingRow =>
  ({ target_type: type, target_id: id, action: 'reviewed', moderator_pubkey: '77'.repeat(32), at });

let consoleError: MockInstance;
beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.mocked(useIsMobile).mockReturnValue(false);
  vi.unstubAllGlobals();
  consoleError.mockRestore();
  window.history.pushState({}, '', '/');
});

describe('the queue groups list reports by address', () => {
  it('lists reports on two versions of a series as one row with a Video List badge', async () => {
    // Fails if grouping still keys on the e tag (two rows, key event:...).
    stubWorker([R1, R2]);
    renderQueue();

    await screen.findByText('Video List');
    expect(rowKeys()).toEqual([ROW_KEY]);
  });

  it("shows a series row's address as its naddr encoding", async () => {
    // Fails if TargetId encodes an address target as a note or leaves it as the raw coordinate.
    stubWorker([R1]);
    renderQueue();

    const naddr = nip19.naddrEncode({ kind: 30005, pubkey: AUTHOR, identifier: D });
    expect((await screen.findAllByText(naddr)).length).toBeGreaterThan(0);
  });

  it('hides a series row once its address is handled, after both reports', async () => {
    // Fails if queueResolution is not given `versioned`, or the row's status is read at the event key.
    stubWorker([R1, R2, PLAIN], [handledAt('address', ADDRESS, 1751000500)]);
    renderQueue();

    await waitFor(() => expect(rowKeys()).toEqual([`event:${PLAIN_EVENT}`]));
  });

  it('reads a series report handled only by an old decision on its own version as handled', async () => {
    // Fails if queueResolution is not given `versioned`: the report's versioned
    // key would be in no entry, and the row would read as new and stay.
    const OTHER_D = 'solo-series';
    const solo = listReport('44'.repeat(32), V1, 1751000000, OTHER_D);
    stubWorker([solo, PLAIN], [handledAt('event', V1, 1751000500)]);
    renderQueue();

    await waitFor(() => expect(rowKeys()).toEqual([`event:${PLAIN_EVENT}`]));
  });

  it('in the All tab, each series report reads its own handled state', async () => {
    // A decision on version 1 only: its report is handled, version 2's is new.
    // Fails if the per-report reads do not pass handlingKey (both read the
    // address key, which has no decision, so both stay).
    stubWorker([R1, R2, PLAIN], [handledAt('event', V1, 1751000005)]);
    renderQueue();
    const user = userEvent.setup();

    await screen.findByText('Video List');
    await user.click(screen.getByRole('tab', { name: /All \(/ }));

    await waitFor(() => expect(rowKeys()).toContain(R2.id));
    expect(rowKeys()).not.toContain(R1.id);
  });

  it('the Events filter keeps series rows', async () => {
    // Fails if the filter compares target.type === 'event' only.
    stubWorker([R1, R2, PLAIN]);
    renderQueue();
    const user = userEvent.setup();

    await screen.findByText('Video List');
    await user.click(screen.getByRole('button', { name: 'Events' }));

    await waitFor(() => expect(rowKeys()).toContain(ROW_KEY));
    expect(rowKeys()).toContain(`event:${PLAIN_EVENT}`);
  });

  it('passes the group target and the series rows to the pane', async () => {
    // Fails if the ReportDetail props are not wired.
    stubWorker([R1, R2]);
    renderQueue();
    const user = userEvent.setup();

    await user.click(await screen.findByText('Video List'));

    const detail = await screen.findByTestId('report-detail');
    expect(detail).toHaveAttribute('data-group-type', 'address');
    expect(detail).toHaveAttribute('data-series-items', '1');
  });

  it('a deep link to one version opens the series row without a targeted lookup', async () => {
    // Fails if inBulk matches the group target only: the address group would
    // not match the linked event, and the queue would look it up.
    const { lookups } = stubWorker([R1, R2]);
    window.history.pushState({}, '', `/reports?event=${V1}`);
    renderQueue();

    await waitFor(() => expect(window.location.pathname).toMatch(/^\/reports\/[0-9a-f]{64}$/));
    expect(lookups.count).toBe(0);
    expect(await screen.findByTestId('report-detail')).toBeInTheDocument();
  });

  it.each(['feed', 'targeted lookup'])('opens a direct event report in the %s before a list report naming that event', async (source) => {
    const direct = { ...PLAIN, created_at: R1.created_at - 1, tags: [['e', V1, 'spam']] };
    const reports = [R1, direct];
    if (source === 'feed') stubWorker(reports);
    else stubWorker([], [], reports);

    window.history.pushState({}, '', `/reports?event=${V1}`);
    renderQueue();

    const detail = await screen.findByTestId('report-detail');
    expect(detail).toHaveTextContent(direct.id);
    expect(detail).toHaveAttribute('data-group-type', 'event');
  });

  // A series whose one report came after a decision on its own version. The
  // decision is keyed on the version event, never on the address, so only the
  // report's versioned handling key finds it.
  async function openHandledBeforeSeriesReport() {
    const solo = listReport('55'.repeat(32), V1, 1751000000, 'handled-before-series');
    stubWorker([solo], [handledAt('event', V1, 1750999990)]);
    // Opened by a link: the handled-before section is folded in the list.
    window.history.pushState({}, '', `/reports?event=${V1}`);
    renderQueue();
    return screen.findByTestId('report-detail');
  }

  it('the pane gets the handled-before history of an open series report', async () => {
    // Fails if selectedHandledBefore does not pass handlingKey: it would read
    // the address key, find no decision, and show no history.
    const detail = await openHandledBeforeSeriesReport();
    await waitFor(() => expect(detail).toHaveAttribute('data-handled-before', 'yes'));
  });

  it('the pane offers Reopen on a series report its own version handled', async () => {
    // Fails if selectedQueueHandled looks up the address key instead of the
    // report's handling key.
    const detail = await openHandledBeforeSeriesReport();
    await waitFor(() => expect(detail).toHaveAttribute('data-queue-handled', 'yes'));
  });

  it('a deep link read by one version never counts as the series\' whole history', async () => {
    // The lookup by one version's e tag returns that version's reports only,
    // so the open series group stays partial. Fails if the targeted history is
    // marked exact for an address group: the pane would then show every
    // report as read and start media unhidden.
    const { lookups } = stubWorker([PLAIN], [], [R1]);
    window.history.pushState({}, '', `/reports?event=${V1}`);
    renderQueue();

    const detail = await screen.findByTestId('report-detail');
    expect(lookups.count).toBe(1);
    expect(detail).toHaveAttribute('data-group-type', 'address');
    expect(detail).toHaveAttribute('data-partial', 'yes');
  });
});
