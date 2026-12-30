// ABOUTME: Tests the under-16 report's one-click Restrict: what it shows for each state of the
// ABOUTME: account's age-review case, the confirmation and band choice, and the update it sends.

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withAsModerator } from '@/test/adminApiMock';
import { ApiError } from '@/lib/adminApi';
import type { AgeReviewCase } from '../../shared/age-review';
import { UnderageRestrictPanel } from './UnderageRestrictPanel';

const api = vi.hoisted(() => ({
  getActiveAgeReviewCase: vi.fn(),
  updateAgeReviewCase: vi.fn(),
}));
const toast = vi.hoisted(() => vi.fn());
const moderatorApi = withAsModerator(api);

vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => moderatorApi, useApiUrl: () => 'https://api.test' }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ toast }) }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: undefined, users: [], getModeratorToken: () => 'token' }),
}));

const PUBKEY = 'a'.repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;

function makeCase(overrides: Partial<AgeReviewCase> = {}): AgeReviewCase {
  return {
    id: 'case-1',
    pubkey: PUBKEY,
    state: 'open_reported',
    suspected_age_band: 'age_13_15',
    deadline_at: new Date(Date.now() + 12 * DAY_MS).toISOString(),
    clock_paused: 0,
    clock_paused_at: null,
    remaining_days_when_paused: null,
    version: 3,
    ...overrides,
  } as AgeReviewCase;
}

function renderPanel(props: Partial<Parameters<typeof UnderageRestrictPanel>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <UnderageRestrictPanel pubkey={PUBKEY} displayName="diyandivine" {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getActiveAgeReviewCase.mockResolvedValue({ success: true, case: makeCase() });
  api.updateAgeReviewCase.mockResolvedValue({
    success: true,
    enforcementComplete: true,
    case: makeCase({ state: 'restricted_pending_user_response', version: 4 }),
    enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok', notice: 'ok' },
  });
});

describe('UnderageRestrictPanel', () => {
  it('offers Restrict and a link to the case while the case has not been restricted', async () => {
    renderPanel();
    expect(await screen.findByRole('button', { name: 'Restrict: under 16' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'View case' })).toHaveAttribute('href', `/age-review?pubkey=${PUBKEY}`);
  });

  it('also offers Restrict on a case a moderator has started reviewing', async () => {
    api.getActiveAgeReviewCase.mockResolvedValue({ success: true, case: makeCase({ state: 'under_moderator_review' }) });
    renderPanel();
    expect(await screen.findByRole('button', { name: 'Restrict: under 16' })).toBeEnabled();
  });

  it('confirms what will happen and defaults the band to 13-15', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Restrict: under 16' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(/Restrict diyandivine as under 16\?/)).toBeInTheDocument();
    expect(dialog).toHaveTextContent('suspends the account');
    expect(dialog).toHaveTextContent('age-restricts every post');
    expect(dialog).toHaveTextContent('15 days');
    expect(within(dialog).getByRole('radio', { name: '13–15' })).toBeChecked();
    expect(within(dialog).getByRole('radio', { name: 'Under 13' })).not.toBeChecked();
    // Accounts are 16+ only (#498): there is no parent approval to promise.
    expect(dialog).not.toHaveTextContent(/parent|guardian/i);
  });

  it("starts from the case's own band, so confirming does not overwrite an under-13 call", async () => {
    api.getActiveAgeReviewCase.mockResolvedValue({ success: true, case: makeCase({ suspected_age_band: 'under_13' }) });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Restrict: under 16' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByRole('radio', { name: 'Under 13' })).toBeChecked();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restrict' }));
    await waitFor(() => expect(api.updateAgeReviewCase).toHaveBeenCalledWith('case-1', {
      state: 'restricted_pending_support_email',
      expected_version: 3,
    }));
  });

  it('keeps a claimed 16+ band and restricts it to the support route', async () => {
    api.getActiveAgeReviewCase.mockResolvedValue({ success: true, case: makeCase({ suspected_age_band: 'age_16_plus_claimed' }) });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Restrict: under 16' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByRole('radio', { name: 'Claimed 16+' })).toBeChecked();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restrict' }));
    await waitFor(() => expect(api.updateAgeReviewCase).toHaveBeenCalledWith('case-1', {
      state: 'restricted_pending_support_email',
      expected_version: 3,
    }));
  });

  it('offers Claimed 16+ only when that is the case band', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Restrict: under 16' }));
    expect(within(screen.getByRole('alertdialog')).queryByRole('radio', { name: 'Claimed 16+' })).not.toBeInTheDocument();
  });

  it('restricts a 13-15 account with the case version, leaving the band as it was', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Restrict: under 16' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Restrict' }));
    await waitFor(() => expect(api.updateAgeReviewCase).toHaveBeenCalledWith('case-1', {
      state: 'restricted_pending_user_response',
      expected_version: 3,
    }));
  });

  it('changes the band to under 13 when the moderator picks it, and restricts to the support route', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Restrict: under 16' }));
    const dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Under 13' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restrict' }));
    await waitFor(() => expect(api.updateAgeReviewCase).toHaveBeenCalledWith('case-1', {
      state: 'restricted_pending_support_email',
      suspected_age_band: 'under_13',
      expected_version: 3,
    }));
  });

  it('tells the page the account changed once the restriction lands', async () => {
    const onRestricted = vi.fn();
    renderPanel({ onRestricted });
    fireEvent.click(await screen.findByRole('button', { name: 'Restrict: under 16' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Restrict' }));
    await waitFor(() => expect(onRestricted).toHaveBeenCalledOnce());
  });

  it('shows who must act on an overdue appeal instead of counting frozen days', async () => {
    api.getActiveAgeReviewCase.mockResolvedValue({ success: true, case: makeCase({
      state: 'restricted_pending_support_email', clock_paused: 1, remaining_days_when_paused: 4,
      appeal_deadline_at: '2020-01-01T00:00:00Z',
    }) });
    renderPanel();
    expect(await screen.findByText(/Appeal overdue.*moderator/)).toBeInTheDocument();
    expect(screen.queryByText(/waiting for the person|4 days left/)).not.toBeInTheDocument();
  });

  it('shows a restricted case as waiting for the person, with the days left', async () => {
    api.getActiveAgeReviewCase.mockResolvedValue({
      success: true,
      case: makeCase({ state: 'restricted_pending_user_response', deadline_at: new Date(Date.now() + 9 * DAY_MS - 60_000).toISOString() }),
    });
    renderPanel();
    expect(await screen.findByText(/Restricted, waiting for the person/)).toBeInTheDocument();
    expect(screen.getByText(/9 days left/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restrict: under 16' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View case' })).toBeInTheDocument();
  });

  it('tells the moderator to decide a paused retired-consent case instead of waiting for the person', async () => {
    api.getActiveAgeReviewCase.mockResolvedValue({
      success: true,
      case: makeCase({
        state: 'restricted_pending_parental_consent',
        clock_paused: 1,
        remaining_days_when_paused: 6,
      }),
    });
    renderPanel();
    expect(await screen.findByText('Restricted; Greenlight is retired, a moderator needs to decide')).toBeInTheDocument();
    expect(screen.queryByText(/waiting for the person|clock paused|6 days left/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View case' })).toBeInTheDocument();
  });

  it('keeps the running deadline on an unpaused retired-consent case without saying waiting for the person', async () => {
    api.getActiveAgeReviewCase.mockResolvedValue({
      success: true,
      case: makeCase({
        state: 'restricted_pending_parental_consent',
        clock_paused: 0,
        deadline_at: new Date(Date.now() + 5 * DAY_MS - 60_000).toISOString(),
      }),
    });
    renderPanel();
    expect(await screen.findByText('Restricted; Greenlight is retired, a moderator needs to decide · 5 days left')).toBeInTheDocument();
    expect(screen.queryByText(/waiting for the person/i)).not.toBeInTheDocument();
  });

  it('says when there is no open case and links to Age Review', async () => {
    api.getActiveAgeReviewCase.mockResolvedValue({ success: true, case: null });
    renderPanel();
    expect(await screen.findByText('No open age-review case')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Age Review' })).toHaveAttribute('href', `/age-review?pubkey=${PUBKEY}`);
    expect(screen.queryByRole('button', { name: 'Restrict: under 16' })).not.toBeInTheDocument();
  });

  it('holds the button while the case is being read', () => {
    api.getActiveAgeReviewCase.mockReturnValue(new Promise(() => {}));
    renderPanel();
    expect(screen.getByRole('button', { name: /Checking case/ })).toBeDisabled();
  });

  it('says when the case could not be read and offers a retry', async () => {
    api.getActiveAgeReviewCase.mockRejectedValueOnce(new Error('network'));
    renderPanel();
    expect(await screen.findByText("Couldn't load the case")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Restrict: under 16' })).toBeInTheDocument();
  });

  it('reloads the case when someone else changed it first', async () => {
    api.updateAgeReviewCase.mockRejectedValue(new ApiError('Case was modified by another request', 409, 'Conflict', 'version_conflict', 4));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Restrict: under 16' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Restrict' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Case changed since you opened it' })));
    await waitFor(() => expect(api.getActiveAgeReviewCase).toHaveBeenCalledTimes(2));
  });

  it('disables Restrict while another account action is running', async () => {
    renderPanel({ disabled: true });
    expect(await screen.findByRole('button', { name: 'Restrict: under 16' })).toBeDisabled();
  });
});
