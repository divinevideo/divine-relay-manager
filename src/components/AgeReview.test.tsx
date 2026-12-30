// ABOUTME: Tests the AgeReview page's report hand-off states (#152/#179):
// ABOUTME: ?pubkey= resolution must never show the generic prompt mid-hand-off

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { AgeReviewCase } from '../../shared/age-review';
import { AgeReview } from './AgeReview';

const getAgeReviewCases = vi.fn();
const getActiveAgeReviewCase = vi.fn();
const getAgeReviewCase = vi.fn();
const getAgeReviewCaseCounts = vi.fn();

vi.mock('@/hooks/useAdminApi', () => ({
  useApiUrl: () => 'https://api.test.divine.video',
  useAdminApi: () => ({
    getAgeReviewCases,
    getActiveAgeReviewCase,
    getAgeReviewCase,
    getAgeReviewCaseCounts,
  }),
}));

vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

// Heavy children irrelevant to hand-off sequencing
vi.mock('@/components/AgeReviewDetail', () => ({
  AgeReviewDetail: ({ caseData }: { caseData: AgeReviewCase }) => (
    <div data-testid="case-detail">case:{caseData.id}</div>
  ),
}));
vi.mock('@/components/AgeReviewFunnel', () => ({ AgeReviewFunnel: () => null }));
vi.mock('@/components/CreateMinorAccountDialog', () => ({ CreateMinorAccountDialog: () => null }));
vi.mock('@/components/UserIdentifier', () => ({
  UserIdentifier: ({ pubkey }: { pubkey: string }) => <span>{pubkey.slice(0, 8)}</span>,
}));

const PUBKEY = 'a'.repeat(64);

function makeCase(overrides: Partial<AgeReviewCase> = {}): AgeReviewCase {
  return {
    id: 'case-1',
    pubkey: PUBKEY,
    reporter_pubkey: 'b'.repeat(64),
    report_id: 'report-1',
    suspected_age_band: 'age_13_15',
    state: 'open_reported',
    allowed_resolution: 'parent_video_or_email',
    parent_contact_email: null,
    deadline_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    clock_paused: 0,
    clock_paused_at: null,
    remaining_days_when_paused: null,
    moderator_pubkey: null,
    resolution_note: null,
    last_alerted_at: null,
    zendesk_ticket_id: null,
    created_via: 'report',
    claim_link_url: null,
    claim_link_expires_at: null,
    account_name: null,
    account_nip05: null,
    account_vine_username: null,
    identity_captured_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    version: 0,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function renderPage(initialEntry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <AgeReview />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  getAgeReviewCases.mockReset();
  getActiveAgeReviewCase.mockReset();
  getAgeReviewCase.mockReset();
  // AgeReview's chip counts come from their own query; without this the
  // mocked api has no such function and the query dies with a TypeError.
  getAgeReviewCaseCounts.mockResolvedValue({ success: true, by_state: {} });
  // Case lists resolve empty by default (fresh case not yet in the 30s cache)
  getAgeReviewCases.mockResolvedValue({ success: true, cases: [] });
  getAgeReviewCase.mockResolvedValue({ success: true, case: null });
});

it('updates the urgent appeal count on a refresh with unchanged data', async () => {
  const now = Date.now();
  getAgeReviewCases.mockResolvedValue({ success: true, cases: [makeCase({
    clock_paused: 1, appeal_deadline_at: new Date(now + 3 * 864e5).toISOString(),
  })] });
  renderPage('/age-review');
  await screen.findByText('Appealed');
  expect(screen.queryByLabelText('Urgent cases')).not.toBeInTheDocument();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 4 * 864e5);
  try {
    fireEvent.click(screen.getByLabelText('Refresh cases'));
    await waitFor(() => expect(screen.getByLabelText('Urgent cases')).toHaveTextContent('1'));
  } finally {
    clock.mockRestore();
  }
});

it('uses the full urgent count when the list is capped', async () => {
  getAgeReviewCases.mockResolvedValue({ success: true, cases: [makeCase()], urgent: 501, total: 600 });
  renderPage('/age-review');
  expect(await screen.findByLabelText('Urgent cases')).toHaveTextContent('501');
});

it('marks overdue appeals urgent even with a paused response clock', async () => {
  getAgeReviewCases.mockResolvedValue({ success: true, cases: [makeCase({
    clock_paused: 1, remaining_days_when_paused: 9, appeal_deadline_at: '2020-01-01T00:00:00Z',
  })] });
  renderPage('/age-review');
  const badge = await screen.findByText('Appealed');
  expect(badge.closest('button')).toHaveClass('border-l-red-500');
  expect(badge.closest('button')).toHaveTextContent('Appeal overdue');
  expect(screen.getByLabelText('Urgent cases')).toHaveTextContent('1');
});

describe('AgeReview report hand-off (?pubkey=)', () => {
  it('shows the resolving state while the lookup is in flight, never the generic prompt', async () => {
    const lookup = deferred<{ success: boolean; case: AgeReviewCase }>();
    getActiveAgeReviewCase.mockReturnValue(lookup.promise);

    renderPage(`/age-review?pubkey=${PUBKEY}`);

    expect(await screen.findByText(/Opening this account's age-review case/)).toBeInTheDocument();
    expect(screen.queryByText('Select a case to view details')).not.toBeInTheDocument();

    lookup.resolve({ success: true, case: makeCase() });

    // The lookup already returned the full case: the detail must render from
    // it directly, with no second fetch and no generic-prompt interlude
    expect(await screen.findByTestId('case-detail')).toHaveTextContent('case:case-1');
    expect(screen.queryByText('Select a case to view details')).not.toBeInTheDocument();
    expect(getAgeReviewCase).not.toHaveBeenCalled();
  });

  it('shows the explicit no-active-case message when the lookup settles empty', async () => {
    getActiveAgeReviewCase.mockResolvedValue({ success: true, case: null });

    renderPage(`/age-review?pubkey=${PUBKEY}`);

    expect(await screen.findByText(/No active age-review case for this account/)).toBeInTheDocument();
    expect(screen.queryByText('Select a case to view details')).not.toBeInTheDocument();
  });

  it('shows an honest error state when the lookup fails, not the no-case message', async () => {
    getActiveAgeReviewCase.mockRejectedValue(new Error('server exploded'));

    renderPage(`/age-review?pubkey=${PUBKEY}`);

    expect(await screen.findByText(/Couldn't look up this account's case/)).toBeInTheDocument();
    expect(screen.queryByText(/No active age-review case/)).not.toBeInTheDocument();
  });

  // Cases are stored in lowercase (#313), and the active-case endpoint accepts
  // only lowercase hex, so a link in uppercase hex is lowercased first (#316).
  it('looks up a case outside the loaded list by the lowercase form of an uppercase link', async () => {
    getActiveAgeReviewCase.mockResolvedValue({ success: true, case: makeCase() });

    renderPage(`/age-review?pubkey=${PUBKEY.toUpperCase()}`);

    expect(await screen.findByTestId('case-detail')).toHaveTextContent('case:case-1');
    expect(getActiveAgeReviewCase).toHaveBeenCalledWith(PUBKEY);
  });

  it('matches an uppercase link to a case already in the loaded list, without a lookup', async () => {
    getAgeReviewCases.mockResolvedValue({ success: true, cases: [makeCase()] });
    getActiveAgeReviewCase.mockReturnValue(new Promise(() => {}));

    renderPage(`/age-review?pubkey=${PUBKEY.toUpperCase()}`);

    expect(await screen.findByTestId('case-detail')).toHaveTextContent('case:case-1');
  });

  it('shows the generic prompt only when no hand-off is in play', async () => {
    renderPage('/age-review');

    expect(await screen.findByText('Select a case to view details')).toBeInTheDocument();
    expect(getActiveAgeReviewCase).not.toHaveBeenCalled();
  });
});

it.each([
  ['sent', 'Age question sent'],
  ['unknown', 'Check age question delivery'],
  ['manual', 'Manual age review'],
  ['not_sent', 'Age question not sent'],
  ['queued', 'Age question queued'],
] as const)('shows %s contact independently of the case state', async (age_check_status, label) => {
  getAgeReviewCases.mockResolvedValue({ success: true, cases: [makeCase({ age_check_status })] });
  renderPage('/age-review');
  const badge = await screen.findByText(label);
  expect(badge.closest('button')).toHaveTextContent('Open');
});

it.each([
  [null, 'Check Support · 48h without a match'],
  [123, 'Check Support #123'],
] as const)('shows a Support lead or follow-up for an open contact (%s)', async (age_check_ticket_id, label) => {
  getAgeReviewCases.mockResolvedValue({ success: true, cases: [
    makeCase({ age_check_status: 'sent', age_check_ticket_id, age_check_followup: 1 }),
  ] });
  renderPage('/age-review');
  expect((await screen.findByText(label)).closest('button')).toHaveTextContent('Open');
  if (age_check_ticket_id) expect(screen.queryByText(/48h without/)).toBeNull();
});
