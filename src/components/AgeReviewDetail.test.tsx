import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { focusManager, QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import { AgeReviewDetail } from './AgeReviewDetail';
import { MemoryRouter } from 'react-router-dom';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiError } from '@/lib/adminApi';
import { tokensFor, withAsModerator } from '@/test/adminApiMock';
import { accountStatusKey } from '@/lib/accountStatusCache';
import { markRestored, RESTORE_SETTLE_MS, useJustRestored } from '@/lib/userStatsCache';
import { bannedEventQueryKey, isBannedEventReadTainted } from '@/lib/bannedEventKey';
import { AppContext, type AppContextType } from '@/contexts/AppContext';
import type { NostrEvent } from '@nostrify/nostrify';

// AgeReviewDetail reads relay content-presence via useUserStats (which needs a
// NostrProvider). This unit test isolates the case-action logic, so stub it with
// a resolved, empty read (not in-flight) so the indicator's content-presence
// note doesn't bleed into unrelated assertions.
// AgeReviewContent reads the reported event via useReportedEvent (which needs a
// NostrProvider). This unit test isolates the case-action logic, so stub it.
vi.mock('@/hooks/useReportedEvent', () => ({
  useReportedEvent: () => ({ data: undefined, isFetching: false, isError: false, refetch: () => Promise.resolve() }),
}));
vi.mock('@/hooks/useUserStats', () => ({
  useUserStats: () => ({
    data: { postCount: 0, reportCount: 0, labelCount: 0, recentPosts: [], existingLabels: [], previousReports: [], relayIncomplete: false },
    isError: false,
  }),
}));
import type { AgeReviewCase, AgeBand, AgeReviewState } from '../../shared/age-review';

// suspendPubkey answers a SuspendOutcome (timed suspensions); an open-ended one here.
const suspendPubkey = vi.fn().mockResolvedValue({ endsAt: null, recorded: false, decisionRecorded: true });
const updateAgeReviewCase = vi.fn().mockResolvedValue({ success: true });
const getAgeReviewConfig = vi.fn().mockResolvedValue({ auto_delete_on_deny: false });
const getAccountStatus = vi
  .fn()
  .mockResolvedValue({ success: true, status: 'active', verified_minor: false, protected_minor: false });
const writeText = vi.fn().mockResolvedValue(undefined);
const toast = vi.fn();
// The case's kept bulk notes (#299): none unless a test says otherwise.
const getAgeReviewBulkNotesJob = vi.fn().mockResolvedValue({ jobId: null });
const getBulkJobNotes = vi.fn().mockResolvedValue({ notes: [], next: null });
const getActiveAgeReviewCase = vi.fn().mockResolvedValue({ success: true, case: null });
// A note's Restore (#299).
const moderateMedia = vi.fn().mockResolvedValue({ success: true });
const logDecision = vi.fn().mockResolvedValue(undefined);

const MOD_TOKEN = 'moderator-login-token';
const getAgeReviewActivity = vi.fn().mockResolvedValue({ activity: [] });
const removeAgeReviewNote = vi.fn().mockResolvedValue({ success: true });
const moderatorApi = withAsModerator({
  getAgeReviewActivity,
  removeAgeReviewNote,
  updateAgeReviewCase,
  getAgeReviewConfig,
  getAccountStatus,
  getAgeReviewBulkNotesJob,
  getBulkJobNotes,
  getActiveAgeReviewCase,
  moderateMedia,
  logDecision,
  suspendPubkey,
  // The relay's suspended list, which gates the viewer: empty here.
  listSuspendedPubkeys: vi.fn().mockResolvedValue([]),
});
vi.mock('@/hooks/useAdminApi', () => ({
  useApiUrl: () => 'https://api.test.divine.video',
  useAdminApi: () => moderatorApi,
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: undefined, users: [], getModeratorToken: () => MOD_TOKEN }),
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => ({ toast }),
}));

vi.mock('@/hooks/useAuthor', () => ({
  useAuthor: () => ({ data: undefined, isLoading: false }),
}));

function makeCase(overrides: Partial<AgeReviewCase> = {}): AgeReviewCase {
  return {
    id: 'case-1',
    pubkey: 'a'.repeat(64),
    reporter_pubkey: 'b'.repeat(64),
    report_id: 'report-1',
    suspected_age_band: 'age_13_15',
    state: 'under_moderator_review',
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
    created_via: null,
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

function renderDetail(caseData: AgeReviewCase) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const result = render(
    <QueryClientProvider client={queryClient}>
      <AgeReviewDetail caseData={caseData} />
    </QueryClientProvider>
  );
  // Expose the client so absence tests can await query settlement instead of
  // asserting against a possibly still-loading tree (vacuous pass).
  return { ...result, queryClient };
}

describe('AgeReviewDetail', () => {
  it('keeps an unconfirmed deadline visible after reloading the case', () => {
    const deadline = '2027-01-01T00:00:00Z';
    renderDetail(makeCase({ state: 'restricted_pending_support_email', deadline_at: deadline, pending_notice_deadline: deadline }));
    expect(screen.getByText(/Confirm the corrected date with the person through support/)).toBeInTheDocument();
  });

  it('warns when the corrected notice after undo fails', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({ success: true, enforcement: { notice: 'failed' } });
    renderDetail(makeCase({ state: 'restricted_pending_user_response', clock_paused: 1,
      appeal_pause_from: 'restricted_pending_user_response', remaining_days_when_paused: 15, appeal_deadline_at: '2026-01-01T00:00:00Z' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo appeal' }));
    expect(await screen.findByText(/send the updated deadline/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm undo' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('not confirmed'),
    })));
  });

  it('shows escaped appeal activity, lets a moderator remove a note and confirms versioned undo', async () => {
    const text = '<b>deny</b>';
    const created_at = '2020-01-01T00:00:00Z';
    getAgeReviewActivity.mockResolvedValueOnce({ activity: [
      { id: 2, kind: 'note', actor: 'intake', content: text, created_at },
      { id: 1, kind: 'appealed', actor: 'intake', content: 'https://support.example/t/1', created_at },
    ] });
    renderDetail(makeCase({ clock_paused: 1, version: 9, appeal_deadline_at: created_at }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByText('https://support.example/t/1')).toBeInTheDocument();
    expect(screen.getByText(/Appeal overdue/)).toBeInTheDocument();
    expect(screen.queryByText('Resume Clock')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove note' }));
    await waitFor(() => expect(removeAgeReviewNote).toHaveBeenCalledWith('case-1', 2));
    fireEvent.click(screen.getByRole('button', { name: 'Undo appeal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm undo' }));
    await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalledWith('case-1', { undo_appeal: true, expected_version: 9 }));
  });

  it.each(['greenlight_application', 'report'])('identifies the family consent request on a %s case', (created_via) => {
    renderDetail(makeCase({ created_via, greenlight_requested_at: '2026-10-01T00:00:00Z' }));
    expect(screen.getByText('Family requested Greenlight (before it was retired)')).toBeInTheDocument();
  });

  const RETIRED_CONSENT_NOTE = /^Divine Greenlight is retired, so the app can no longer send parental consent for this case\./;
  const LINKED_TICKET_NOTE = 'Divine Greenlight is retired, so the app can no longer send parental consent for this case. '
    + 'A public reply from the family on its Zendesk ticket moves it to Submitted for Review. '
    + 'Staff replies and internal notes do not. Otherwise, decide it here.';
  const UNLINKED_TICKET_NOTE = 'Divine Greenlight is retired, so the app can no longer send parental consent for this case. '
    + 'It has no linked Zendesk ticket, so no reply can move it. Decide it here.';

  it('labels a case still waiting on parental consent as a retired Greenlight state', () => {
    renderDetail(makeCase({ state: 'restricted_pending_parental_consent', clock_paused: 1, zendesk_ticket_id: 42 }));
    expect(screen.getByText('Restricted — Pending Parental Consent (Greenlight retired)')).toBeInTheDocument();
  });

  // The reply webhook finds a case only by its linked ticket, and Zendesk
  // calls it only for a public comment from an end user.
  it('tells a moderator that only a public family reply on the linked ticket moves the case', () => {
    renderDetail(makeCase({ state: 'restricted_pending_parental_consent', clock_paused: 1, zendesk_ticket_id: 42 }));
    expect(screen.getByText(LINKED_TICKET_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(UNLINKED_TICKET_NOTE)).not.toBeInTheDocument();
  });

  it('does not promise a Zendesk reply path on a case with no linked ticket', () => {
    renderDetail(makeCase({ state: 'restricted_pending_parental_consent', clock_paused: 1, zendesk_ticket_id: null }));
    expect(screen.getByText(UNLINKED_TICKET_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(/Zendesk ticket moves it/)).not.toBeInTheDocument();
  });

  it('does not show the retired Greenlight note on other restricted cases', () => {
    renderDetail(makeCase({ state: 'restricted_pending_user_response', zendesk_ticket_id: 42 }));
    expect(screen.queryByText(RETIRED_CONSENT_NOTE)).not.toBeInTheDocument();
  });

  // Nothing records who supplied the address, and changing the band keeps it,
  // so a 16+ holder's own address can sit on a case later moved to 13-15.
  it.each(['age_13_15', 'age_16_plus_claimed'] as const)('labels the contact address on a %s case as a contact email', (suspected_age_band) => {
    renderDetail(makeCase({ suspected_age_band, parent_contact_email: 'someone@example.com' }));
    expect(screen.getByText(/^Contact email:/)).toBeInTheDocument();
    expect(screen.queryByText(/^Parent email:/)).not.toBeInTheDocument();
  });

  const PRIVATE_REPORT_LABEL = 'Private DM report: the reporter named this account in an encrypted message. '
    + 'It is an unverified allegation, and nothing was published.';

  // The worker approves only a lowercase 64-hex pubkey, so the Approve button
  // is offered for that shape alone; anything else gets the explanation.
  it('offers Approve as protected minor for a lowercase 64-hex pubkey', () => {
    renderDetail(makeCase({ pubkey: 'a'.repeat(64), suspected_age_band: 'age_13_15' }));
    expect(screen.getByRole('button', { name: /Approve as protected minor/ })).toBeInTheDocument();
    expect(screen.queryByText(/is not lowercase 64-character hex/)).not.toBeInTheDocument();
  });

  it.each([
    ['uppercase', 'A'.repeat(64)],
    ['63 characters', 'a'.repeat(63)],
    ['65 characters', 'a'.repeat(65)],
    ['a non-hex character', 'g' + 'a'.repeat(63)],
  ])('withholds Approve as protected minor for a pubkey of %s', (_shape, pubkey) => {
    renderDetail(makeCase({ pubkey, suspected_age_band: 'age_13_15' }));
    expect(screen.queryByRole('button', { name: /Approve as protected minor/ })).not.toBeInTheDocument();
    expect(screen.getByText(/is not lowercase 64-character hex/)).toBeInTheDocument();
  });

  it('marks a case opened by a private DM report as an unverified, unpublished allegation', () => {
    // A private report has no public report event, so no report_id.
    renderDetail(makeCase({ created_via: 'private_report', report_id: null }));
    expect(screen.getByText(PRIVATE_REPORT_LABEL)).toBeInTheDocument();
  });

  it('marks a Greenlight case a private report attached to', () => {
    // A private report attaches its reporter but no report event.
    renderDetail(makeCase({ created_via: 'greenlight_application', reporter_pubkey: 'b'.repeat(64), report_id: null }));
    expect(screen.getByText(PRIVATE_REPORT_LABEL)).toBeInTheDocument();
  });

  it.each(['report', 'greenlight_application', 'minor_onboarding', null])('does not mark a %s case with a public report as a private report', (created_via) => {
    renderDetail(makeCase({ created_via }));
    expect(screen.queryByText(PRIVATE_REPORT_LABEL)).not.toBeInTheDocument();
  });

  it('does not mark a Greenlight case no report attached to', () => {
    renderDetail(makeCase({ created_via: 'greenlight_application', reporter_pubkey: null, report_id: null }));
    expect(screen.queryByText(PRIVATE_REPORT_LABEL)).not.toBeInTheDocument();
  });

  beforeEach(() => {
    updateAgeReviewCase.mockClear();
    moderatorApi.moderatorCall.mockClear();
    updateAgeReviewCase.mockResolvedValue({ success: true });
    getAgeReviewConfig.mockClear();
    getAgeReviewConfig.mockResolvedValue({ auto_delete_on_deny: false });
    getAccountStatus.mockClear();
    getAccountStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false, protected_minor: false });
    toast.mockClear();
    writeText.mockClear();
    Object.assign(navigator, {
      clipboard: {
        writeText,
      },
    });
  });

  it.each<[AgeBand, AgeReviewState]>([
    ['under_13', 'restricted_pending_support_email'],
    ['age_13_15', 'restricted_pending_user_response'],
    ['age_16_plus_claimed', 'restricted_pending_support_email'],
  ])('maps %s to %s when restricting an account', async (suspectedAgeBand, expectedState) => {
    renderDetail(makeCase({ suspected_age_band: suspectedAgeBand }));

    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => {
      expect(updateAgeReviewCase).toHaveBeenCalledWith('case-1', { state: expectedState, expected_version: 0 });
    });
    // The PATCH goes through asModerator(token) (#178).
    expect(tokensFor(moderatorApi, 'updateAgeReviewCase')).toEqual([MOD_TOKEN]);
  });

  it('offers Restrict Account on a reported case, beside Begin Review, so restricting is one click', async () => {
    renderDetail(makeCase({ state: 'open_reported' }));

    expect(screen.getByRole('button', { name: 'Begin Review' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => {
      expect(updateAgeReviewCase).toHaveBeenCalledWith('case-1', { state: 'restricted_pending_user_response', expected_version: 0 });
    });
  });

  it('toasts when relay or bulk enforcement fails even if Keycast succeeds', async () => {
    updateAgeReviewCase.mockResolvedValue({
      success: false,
      keycastUpdated: true,
      enforcementComplete: false,
      enforcement: {
        relay: 'failed',
        bulk: 'failed',
        keycast: 'ok',
      },
    });
    renderDetail(makeCase({ version: 3 }));

    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => {
      expect(updateAgeReviewCase).toHaveBeenCalledWith('case-1', {
        state: 'restricted_pending_user_response',
        expected_version: 3,
      });
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Enforcement incomplete',
        variant: 'destructive',
      }));
    });
  });

  it('toasts when an enforcement leg fails (HTTP 207 partial)', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: false,
      case: makeCase({ state: 'restricted_pending_user_response' }),
      enforcementComplete: false,
      enforcement: { relay: 'failed', bulk: 'ok', keycast: 'ok' },
    });
    renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));

    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Enforcement incomplete',
        variant: 'destructive',
      }));
    });
    expect(toast.mock.calls[0][0].description).toMatch(/relay/);
  });

  it('does not toast when no enforcement leg failed (ok and not_attempted)', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: true,
      case: makeCase({ state: 'restricted_pending_user_response' }),
      enforcementComplete: true,
      // not_attempted must NOT be treated as a failure (the old keycastUpdated
      // check false-fired on restricted->restricted transitions).
      enforcement: { relay: 'ok', bulk: 'ok', keycast: 'not_attempted' },
    });
    renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));

    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
    expect(toast).not.toHaveBeenCalled();
  });

  // Self-custody targets have no Divine login, so the Keycast leg has nothing to
  // act on. That is not a failed enforcement and must not read as one -- but it
  // must still be visible, or the moderator walks away believing a Keycast
  // account was suspended when none exists (issue #191).
  it('reports a not-applicable Keycast leg as information, not a failure', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: true,
      case: makeCase({ state: 'restricted_pending_user_response' }),
      enforcementComplete: true,
      enforcement: { relay: 'ok', bulk: 'ok', keycast: 'not_applicable' },
    });
    renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));

    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => expect(toast).toHaveBeenCalled());
    const arg = toast.mock.calls[0][0];
    expect(arg.title).not.toBe('Enforcement incomplete');
    expect(arg.variant).not.toBe('destructive');
    expect(arg.description).toMatch(/Keycast step was not applicable/);
    // Keycast does not block sign-in (#417), so the step is not named as one.
    expect(arg.description).not.toMatch(/sign-in/i);
    expect(arg.description).toMatch(/no Divine login/i);
    // No "retry or escalate" instruction: there is nothing to retry.
    expect(arg.description).not.toMatch(/escalate/i);
  });

  // The confirmation must not assert that the OTHER legs applied. A deny with
  // auto_delete_on_deny off leaves `bulk` at not_attempted: nothing was applied
  // for content, and claiming otherwise is the same overstatement in the
  // opposite direction from the alarm this change removes.
  it('does not claim content enforcement applied when that leg was never attempted', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: true,
      case: makeCase({ state: 'denied_closed' }),
      enforcementComplete: true,
      enforcement: { relay: 'ok', bulk: 'not_attempted', keycast: 'not_applicable' },
    });
    renderDetail(makeCase({ suspected_age_band: 'age_13_15', state: 'restricted_pending_user_response' }));

    fireEvent.click(screen.getByRole('button', { name: 'Deny & Close' }));

    await waitFor(() => expect(toast).toHaveBeenCalled());
    const description = toast.mock.calls[0][0].description as string;
    expect(description).toMatch(/no Divine login/i);
    // Asserts the property, not a phrasing that has already been removed: the
    // confirmation must never claim any leg APPLIED, because this transition
    // may not have attempted them. An absence assertion against wording that no
    // version of the copy contains cannot fail, and guards nothing.
    expect(description).not.toMatch(/\bapplied\b/i);
  });

  // A genuinely failed leg alongside a not-applicable one is still a failure,
  // and the failure is what the moderator must see.
  it('still raises the failure toast when another leg failed', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: false,
      case: makeCase({ state: 'restricted_pending_user_response' }),
      enforcementComplete: false,
      enforcement: { relay: 'failed', bulk: 'ok', keycast: 'not_applicable' },
    });
    renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));

    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Enforcement incomplete',
        variant: 'destructive',
      }));
    });
    expect(toast.mock.calls[0][0].description).not.toMatch(/Keycast account status/);
  });

  // A failed Keycast leg is named for what it changes: the account's Keycast
  // status. Keycast does not block sign-in (#417), so it is not "sign-in".
  it('names a failed Keycast leg as the Keycast account status, not sign-in', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: false,
      case: makeCase({ state: 'restricted_pending_user_response' }),
      enforcementComplete: false,
      enforcement: { relay: 'ok', bulk: 'ok', keycast: 'failed' },
    });
    renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));

    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Enforcement incomplete',
        variant: 'destructive',
      }));
    });
    const description = toast.mock.calls[0][0].description as string;
    expect(description).toContain('these did not apply: Keycast account status.');
    expect(description).not.toMatch(/sign-in/i);
  });

  it('toasts a reload notice on a 409 version_conflict', async () => {
    updateAgeReviewCase.mockRejectedValueOnce(
      new ApiError('Case was modified by another request', 409, 'Conflict', 'version_conflict', 5),
    );
    renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));

    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Case changed since you opened it',
        variant: 'destructive',
      }));
    });
    // the toast covers the conflict; the inline error must not also fire for it
    expect(screen.queryByText(/Failed to update/)).not.toBeInTheDocument();
  });

  // The reports queue reads the relay's ban lists on a one-minute poll, and a
  // deny bans the account (and may purge its posts), so the deny itself must
  // mark both lists stale rather than leave handled reports in the queue.
  describe('the relay ban lists after a deny', () => {
    it.each(['banned-pubkeys', 'banned-events'])('replaces an in-flight first read of %s after a deny', async (list) => {
      const before = makeCase({ pubkey: 'a'.repeat(64) });
      const after = makeCase({ pubkey: 'a'.repeat(64), state: 'denied_closed', version: 1 });
      updateAgeReviewCase.mockResolvedValueOnce({ success: true, case: after, enforcementComplete: true });
      const { queryClient } = renderDetail(before);
      const queryFn = vi.fn()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValueOnce(['post-deny result']);
      const unsubscribe = new QueryObserver(queryClient, { queryKey: [list], queryFn })
        .subscribe(() => {});
      try {
        expect(queryClient.getQueryState([list])?.fetchStatus).toBe('fetching');

        fireEvent.click(screen.getByRole('button', { name: /Deny.*Close/ }));

        await waitFor(() => expect(queryClient.getQueryData([list])).toEqual(['post-deny result']));
      } finally {
        unsubscribe();
      }
    });

    it('leaves the banned lists alone for a restrict', async () => {
      const before = makeCase({ pubkey: 'a'.repeat(64), suspected_age_band: 'age_13_15' });
      const after = makeCase({ pubkey: 'a'.repeat(64), suspected_age_band: 'age_13_15', state: 'restricted_pending_parental_consent', version: 1 });
      updateAgeReviewCase.mockResolvedValueOnce({ success: true, case: after, enforcementComplete: true });
      const { queryClient } = renderDetail(before);
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));
      await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['suspended-pubkeys'], exact: true }));
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['banned-pubkeys'], exact: true });
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['banned-events'], exact: true });
    });
  });

  // The active-case route matches the pubkey exactly (#313), so a case's own
  // pubkey is the only lookup key that can answer with it. After a transition
  // that entry is written (null once the case closes), or dropped when the
  // response carries no case or the write conflicts, so the next read asks the
  // worker.
  describe('the active-case lookup entry', () => {
    const PK = 'a'.repeat(64);

    it('is written with the case after a transition that leaves it open', async () => {
      const before = makeCase({ pubkey: PK, suspected_age_band: 'age_13_15' });
      const after = makeCase({ pubkey: PK, suspected_age_band: 'age_13_15', state: 'restricted_pending_parental_consent', version: 1 });
      updateAgeReviewCase.mockResolvedValueOnce({ success: true, case: after, enforcementComplete: true });
      const { queryClient } = renderDetail(before);
      queryClient.setQueryData(['age-review-active-case', PK], { success: true, case: before });
      fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));
      await waitFor(() => expect(queryClient.getQueryData(['age-review-active-case', PK])).toEqual({ success: true, case: after }));
    });

    it('is written null when a transition closes the case', async () => {
      const before = makeCase({ pubkey: PK });
      const after = makeCase({ pubkey: PK, state: 'denied_closed', version: 1 });
      updateAgeReviewCase.mockResolvedValueOnce({ success: true, case: after, enforcementComplete: true });
      const { queryClient } = renderDetail(before);
      queryClient.setQueryData(['age-review-active-case', PK], { success: true, case: before });
      fireEvent.click(screen.getByRole('button', { name: /Deny.*Close/ }));
      await waitFor(() => expect(queryClient.getQueryData(['age-review-active-case', PK])).toEqual({ success: true, case: null }));
    });

    it('is dropped when a response carries no case', async () => {
      const before = makeCase({ pubkey: PK, suspected_age_band: 'age_13_15' });
      updateAgeReviewCase.mockResolvedValueOnce({ success: true, enforcementComplete: true });
      const { queryClient } = renderDetail(before);
      queryClient.setQueryData(['age-review-active-case', PK], { success: true, case: before });
      fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));
      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
      await waitFor(() => expect(queryClient.getQueryData(['age-review-active-case', PK])).toBeUndefined());
    });

    it('is dropped on a version_conflict', async () => {
      const before = makeCase({ pubkey: PK, suspected_age_band: 'age_13_15' });
      updateAgeReviewCase.mockRejectedValueOnce(
        new ApiError('Case was modified by another request', 409, 'Conflict', 'version_conflict', 5),
      );
      const { queryClient } = renderDetail(before);
      queryClient.setQueryData(['age-review-active-case', PK], { success: true, case: before });
      fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Case changed since you opened it' })));
      expect(queryClient.getQueryData(['age-review-active-case', PK])).toBeUndefined();
    });

    // A case opened before #313 can be stored under another spelling. The
    // lowercase entry, which the hand-off, the Ban warning and the results
    // panel ask with, can then only hold another case of the account, so a
    // transition of this one leaves it alone.
    it('leaves the lowercase entry alone for a case stored under another spelling', async () => {
      const UPPER = 'AB'.repeat(32);
      const LOWER = UPPER.toLowerCase();
      const other = makeCase({ id: 'case-2', pubkey: LOWER });
      const before = makeCase({ pubkey: UPPER });
      const after = makeCase({ pubkey: UPPER, state: 'denied_closed', version: 1 });
      updateAgeReviewCase.mockResolvedValueOnce({ success: true, case: after, enforcementComplete: true });
      const { queryClient } = renderDetail(before);
      queryClient.setQueryData(['age-review-active-case', LOWER], { success: true, case: other });
      fireEvent.click(screen.getByRole('button', { name: /Deny.*Close/ }));
      await waitFor(() => expect(queryClient.getQueryData(['age-review-active-case', UPPER])).toEqual({ success: true, case: null }));
      expect(queryClient.getQueryData(['age-review-active-case', LOWER])).toEqual({ success: true, case: other });
    });
  });

  it('shows Deny & Close without confirmation when auto-delete is off', () => {
    renderDetail(makeCase());
    expect(screen.getByRole('button', { name: /Deny.*Close/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Deny.*Delete/ })).not.toBeInTheDocument();
  });

  it.each([/Deny.*Delete/, /Approve as protected minor/])('dismisses %s confirmation when an appeal arrives', async name => {
    getAgeReviewConfig.mockResolvedValue({ auto_delete_on_deny: true });
    const { rerender, queryClient } = renderDetail(makeCase({ version: 2 }));
    fireEvent.click(await screen.findByRole('button', { name }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgeReviewDetail caseData={makeCase({ version: 3, clock_paused: 1, appeal_deadline_at: '2026-12-27T00:00:00Z' })} />
      </QueryClientProvider>
    );
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(updateAgeReviewCase).not.toHaveBeenCalled();
  });

  it('acknowledges the displayed appeal in a moderator decision', async () => {
    const due = '2020-01-01T00:00:00Z';
    renderDetail(makeCase({ version: 3, clock_paused: 1, appeal_deadline_at: due }));
    fireEvent.click(screen.getByRole('button', { name: /Deny.*Close/ }));
    await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalledWith('case-1', expect.objectContaining({
      state: 'denied_closed', expected_version: 3, expected_appeal_deadline_at: due,
    })));
  });

  it('shows Deny & Delete with confirmation when auto-delete is on', async () => {
    getAgeReviewConfig.mockResolvedValue({ auto_delete_on_deny: true });
    renderDetail(makeCase());
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Deny.*Delete/ })).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Deny.*Close/ })).not.toBeInTheDocument();
  });

  it('copies the raw hex pubkey from the moderator control', async () => {
    const caseData = makeCase();
    renderDetail(caseData);

    fireEvent.click(screen.getByRole('button', { name: /Hex pubkey:/ }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(caseData.pubkey);
    });
  });

  it('renders the claim link and expiry for a minor_onboarding case', () => {
    renderDetail(makeCase({
      state: 'cleared',
      created_via: 'minor_onboarding',
      resolution_note: 'Approved via parental consent (minor onboarding)',
      claim_link_url: 'https://login.test/claim/xyz',
      claim_link_expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    }));

    expect(screen.getByText('Claim Link')).toBeInTheDocument();
    expect(screen.getByText(/Expires:/)).toBeInTheDocument();
    expect(screen.queryByText('Expired')).not.toBeInTheDocument();
  });

  it('shows an Expired badge when the claim link expiry is in the past', () => {
    renderDetail(makeCase({
      state: 'cleared',
      created_via: 'minor_onboarding',
      resolution_note: 'Approved via parental consent (minor onboarding)',
      claim_link_url: 'https://login.test/claim/xyz',
      claim_link_expires_at: new Date(Date.now() - 1000).toISOString(),
    }));

    expect(screen.getByText('Expired')).toBeInTheDocument();
  });

  it('shows N/A expiry and no Expired badge when claim link has no expiry', () => {
    renderDetail(makeCase({
      state: 'cleared',
      created_via: 'minor_onboarding',
      resolution_note: 'Approved via parental consent (minor onboarding)',
      claim_link_url: 'https://login.test/claim/xyz',
      claim_link_expires_at: null,
      account_name: null,
      account_nip05: null,
      account_vine_username: null,
      identity_captured_at: null,
    }));

    expect(screen.getByText('Claim Link')).toBeInTheDocument();
    expect(screen.getByText(/Expires: N\/A/)).toBeInTheDocument();
    expect(screen.queryByText('Expired')).not.toBeInTheDocument();
  });

  it('does not render the claim link for a non-minor-onboarding terminal case', () => {
    renderDetail(makeCase({
      state: 'cleared',
      created_via: 'report',
      resolution_note: 'Cleared after review',
      claim_link_url: 'https://login.test/claim/xyz',
    }));

    expect(screen.queryByText('Claim Link')).not.toBeInTheDocument();
  });

  it('does not render the claim link for a minor_onboarding case missing the link', () => {
    renderDetail(makeCase({
      state: 'cleared',
      created_via: 'minor_onboarding',
      resolution_note: 'Approved via parental consent (minor onboarding)',
      claim_link_url: null,
    }));

    expect(screen.queryByText('Claim Link')).not.toBeInTheDocument();
  });

  it('shows the approved-protected-minor badge when verified_minor is true', async () => {
    getAccountStatus.mockResolvedValue({
      success: true,
      verified_minor: true,
      verified_minor_at: '2026-06-30T12:00:00Z',
    });

    renderDetail(makeCase());

    expect(
      await screen.findByText('Approved protected minor (13-15)')
    ).toBeInTheDocument();
    // The approved date renders (UTC), distinct from the badge label.
    expect(screen.getByText(/approved \d/i)).toHaveTextContent('2026');
  });

  it('renders the badge but omits the date when verified_minor_at is malformed', async () => {
    getAccountStatus.mockResolvedValue({
      success: true,
      verified_minor: true,
      verified_minor_at: 'not-a-date',
    });

    renderDetail(makeCase());

    expect(
      await screen.findByText('Approved protected minor (13-15)')
    ).toBeInTheDocument();
    expect(screen.queryByText(/approved \d/i)).not.toBeInTheDocument();
  });

  it('does not show the protected-minor badge when verified_minor is false', async () => {
    getAccountStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false, protected_minor: false });

    const { queryClient } = renderDetail(makeCase());

    // Wait for query settlement, not just the fetch call — asserting against a
    // still-loading tree would pass even if the gating were broken.
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(
      screen.queryByText(/approved protected minor/i)
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/status unavailable/i)
    ).not.toBeInTheDocument();
  });

  it('shows status-unavailable when the account status could not be loaded', async () => {
    getAccountStatus.mockResolvedValue({ success: false });

    renderDetail(makeCase());

    expect(
      await screen.findByText(/protected-minor status unavailable/i)
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/approved protected minor/i)
    ).not.toBeInTheDocument();
  });

  it('lists the adult content lock and the DM restriction under "apply to this account"', async () => {
    getAccountStatus.mockResolvedValue({
      success: true,
      verified_minor: true,
      verified_minor_at: '2026-06-30T12:00:00Z',
    });

    renderDetail(makeCase());

    // Content lock (#175, shipped): forced-hidden adult content + disabled
    // 18+ toggle — inside the applied-protections section.
    const appliedHeading = await screen.findByText(/protections that apply to this account/i);
    const appliedSection = appliedHeading.closest('div') as HTMLElement;
    expect(within(appliedSection).getByText(/adult content is hidden/i)).toBeInTheDocument();
    expect(within(appliedSection).getByText(/18\+ visibility toggle is disabled/i)).toBeInTheDocument();
    // DM restriction (divinevideo/support-trust-safety#176): released in mobile 1.0.16, so
    // it is an applied protection. The row names the pinned accounts by
    // canonical NIP-05 handle (display names are impersonable), both directions.
    expect(within(appliedSection).getByText(/DM restriction/i)).toBeInTheDocument();
    expect(within(appliedSection).getByText(/_@divinehq\.divine\.video/)).toBeInTheDocument();
    expect(within(appliedSection).getByText(/moderation@divine\.video/)).toBeInTheDocument();
    expect(within(appliedSection).getByText(/blocked on send and hidden on receive/i)).toBeInTheDocument();
    // Key export: keycast refuses export and change-key for a verified minor.
    expect(within(appliedSection).getByText(/Key export blocked/i)).toBeInTheDocument();
  });

  it('has no rolling-out section now that every protection is released', async () => {
    getAccountStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: true });

    renderDetail(makeCase());

    await screen.findByText(/protections that apply to this account/i);
    expect(screen.queryByText(/rolling out/i)).not.toBeInTheDocument();
  });

  it('frames the protections as policy-derived, not per-device confirmed', async () => {
    getAccountStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: true });

    renderDetail(makeCase());

    // The whole point of the honest framing: enforced by the apps per policy,
    // never asserted as observed on the user's device.
    expect(
      await screen.findByText(/enforced client-side by the Divine apps/i)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/not confirmed per device/i)
    ).toBeInTheDocument();
  });

  it('does not show the protections block when verified_minor is false', async () => {
    getAccountStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false, protected_minor: false });

    const { queryClient } = renderDetail(makeCase());

    // Wait for query settlement, not just the fetch call — asserting against a
    // still-loading tree would pass even if the gating were broken.
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(
      screen.queryByText(/protections that apply to this account/i)
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/DM restriction/i)).not.toBeInTheDocument();
  });

  it('does not show the protections block when the account status is unavailable', async () => {
    // A keycast blip must not read as "protected": the badge branch already
    // shows "status unavailable"; the protections list must stay absent too.
    getAccountStatus.mockResolvedValue({ success: false });

    renderDetail(makeCase());

    expect(
      await screen.findByText(/protected-minor status unavailable/i)
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/protections that apply to this account/i)
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/DM restriction/i)).not.toBeInTheDocument();
  });

  it('renders the account-type indicator (self-custody) for a not_found account', async () => {
    getAccountStatus.mockResolvedValue({ success: false, not_found: true });

    renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));

    expect(await screen.findByText('No Divine login account')).toBeInTheDocument();
  });

  it('does not show "protected-minor status unavailable" for a self-custody (not_found) account the registry has answered for (review)', async () => {
    getAccountStatus.mockResolvedValue({ success: false, not_found: true, protected_minor: false });

    const { queryClient } = renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));

    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    // not_found plus a registry answer is definitive: the "unavailable" label is
    // reserved for a source that could not answer.
    expect(screen.queryByText(/protected-minor status unavailable/i)).not.toBeInTheDocument();
  });

  it('shows status-unavailable when the account-status query rejects', async () => {
    getAccountStatus.mockRejectedValue(new Error('network'));

    renderDetail(makeCase());

    expect(
      await screen.findByText(/protected-minor status unavailable/i)
    ).toBeInTheDocument();
  });

  describe('protected-minor registry (#192)', () => {
    it('shows the approved badge with an own-key note for a registry-protected self-custody account', async () => {
      getAccountStatus.mockResolvedValue({ success: false, not_found: true, protected_minor: true });

      renderDetail(makeCase());

      expect(await screen.findByText('Approved protected minor (13-15)')).toBeInTheDocument();
      expect(screen.getByText('holds own key: only report auto-clear applies')).toBeInTheDocument();
      // The app-protections list is keycast's and does not apply to this account.
      expect(screen.queryByText(/protections that apply to this account/i)).not.toBeInTheDocument();
    });

    it('shows the badge and not "status unavailable" when keycast is down but the registry is protected', async () => {
      getAccountStatus.mockResolvedValue({ success: false, error: '500', protected_minor: true });

      renderDetail(makeCase());

      expect(await screen.findByText('Approved protected minor (13-15)')).toBeInTheDocument();
      expect(screen.getByText('app protections unknown: keycast unavailable')).toBeInTheDocument();
      expect(screen.queryByText(/protected-minor status unavailable/i)).not.toBeInTheDocument();
    });

    it('shows "status unavailable" for a self-custody account whose registry read failed', async () => {
      getAccountStatus.mockResolvedValue({ success: false, not_found: true, protected_minor: null });

      renderDetail(makeCase());

      expect(await screen.findByText(/protected-minor status unavailable/i)).toBeInTheDocument();
    });

    it('tells the moderator "clear without approval" keeps protections on when the account is protected', async () => {
      getAccountStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: true, protected_minor: true });

      renderDetail(makeCase());

      expect(await screen.findByText('Already an approved protected minor. "Clear without approval" closes this case and keeps protections on; Deny bans the account and lifts its protections.')).toBeInTheDocument();
    });

    it('shows that note for a minor only the registry knows, one who holds their own key', async () => {
      getAccountStatus.mockResolvedValue({ success: false, not_found: true, protected_minor: true });

      renderDetail(makeCase());

      expect(await screen.findByText('Already an approved protected minor. "Clear without approval" closes this case and keeps protections on; Deny bans the account and lifts its protections.')).toBeInTheDocument();
    });

    it('refetches account status after a decision so the badge follows the registry', async () => {
      getAccountStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false, protected_minor: false });
      const { queryClient } = renderDetail(makeCase());
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      const callsBefore = getAccountStatus.mock.calls.length;

      fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));

      await waitFor(() => expect(getAccountStatus.mock.calls.length).toBeGreaterThan(callsBefore));
    });

    // A clock or note edit cannot change registry or Keycast status; refetching on it
    // costs a keycast round trip per click.
    it('does not refetch account status after an edit that is not a decision', async () => {
      const { queryClient } = renderDetail(makeCase());
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      const callsBefore = getAccountStatus.mock.calls.length;

      fireEvent.click(await screen.findByRole('button', { name: 'Pause Clock' }));

      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalledWith(
        'case-1', expect.objectContaining({ clock_paused: true }),
      ));
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(getAccountStatus.mock.calls.length).toBe(callsBefore);
    });

    it('invalidates only the decided case\'s account status, not other accounts\' cached status', async () => {
      const { queryClient } = renderDetail(makeCase());
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      const otherKey = accountStatusKey('https://api.test.divine.video', 'c'.repeat(64));
      queryClient.setQueryData(otherKey, { success: true, status: 'active', verified_minor: false, protected_minor: false });

      fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));

      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false);
    });

    it('refetches account status after a version conflict, which may follow a committed write', async () => {
      updateAgeReviewCase.mockRejectedValueOnce(
        new ApiError('Case was modified by another request', 409, 'Conflict', 'version_conflict', 5),
      );
      const { queryClient } = renderDetail(makeCase());
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      const callsBefore = getAccountStatus.mock.calls.length;

      fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));

      await waitFor(() => expect(getAccountStatus.mock.calls.length).toBeGreaterThan(callsBefore));
    });

    // The edit that lost was not a decision, but the write that won may have been.
    it('refetches account status when a clock edit loses a version conflict', async () => {
      updateAgeReviewCase.mockRejectedValueOnce(
        new ApiError('Case was modified by another request', 409, 'Conflict', 'version_conflict', 5),
      );
      const { queryClient } = renderDetail(makeCase());
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      const callsBefore = getAccountStatus.mock.calls.length;

      fireEvent.click(await screen.findByRole('button', { name: 'Pause Clock' }));

      await waitFor(() => expect(getAccountStatus.mock.calls.length).toBeGreaterThan(callsBefore));
    });

    // The status query is keyed by the lowercased pubkey; a case that stored a
    // mixed-case `p` tag must still refresh its badge.
    it('refetches account status after a decision on a case whose pubkey is not lowercase', async () => {
      const { queryClient } = renderDetail(makeCase({ pubkey: 'A'.repeat(64) }));
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      const callsBefore = getAccountStatus.mock.calls.length;

      fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));

      await waitFor(() => expect(getAccountStatus.mock.calls.length).toBeGreaterThan(callsBefore));
    });

    it('does not show "status unavailable" while account status is still loading', async () => {
      getAccountStatus.mockReturnValue(new Promise(() => {}));

      renderDetail(makeCase());

      await screen.findByRole('button', { name: 'Clear without approval' });
      expect(screen.queryByText(/protected-minor status unavailable/i)).not.toBeInTheDocument();
    });

    it('omits that note when the account is not protected', async () => {
      getAccountStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false, protected_minor: false });

      const { queryClient } = renderDetail(makeCase());

      await screen.findByRole('button', { name: 'Clear without approval' });
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(screen.queryByText(/Already an approved protected minor/)).not.toBeInTheDocument();
    });

    it('approve confirm says only auto-clear applies for an account that holds its own key', async () => {
      getAccountStatus.mockResolvedValue({ success: false, not_found: true, protected_minor: false });

      const { queryClient } = renderDetail(makeCase());
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      fireEvent.click(await screen.findByRole('button', { name: /Approve as protected minor/ }));

      expect(await screen.findByText(/This account holds its own key, so Divine can't apply the adult content lock/)).toBeInTheDocument();
    });

    it('approve confirm promises app protections for a Divine login account', async () => {
      getAccountStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false, protected_minor: false });

      const { queryClient } = renderDetail(makeCase());
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      fireEvent.click(await screen.findByRole('button', { name: /Approve as protected minor/ }));

      expect(await screen.findByText(/Minor DM limits and the adult content lock apply, key export is blocked/)).toBeInTheDocument();
    });
  });

  describe('clearing a case', () => {
    it('offers approval as a protected minor only on a 13-15 case', async () => {
      renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
      expect(await screen.findByRole('button', { name: /Approve as protected minor/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Clear without approval' })).toBeInTheDocument();
    });

    // The worker only records an approval for a lowercase 64-char hex pubkey. A
    // case opened before #313 stored the report's p tag verbatim, so a mixed-case
    // pubkey is possible there and can never be approved; offering the button
    // would fail every time. Cases are opened in lowercase now.
    it('hides approval, and says why, when the case pubkey is not lowercase hex', async () => {
      renderDetail(makeCase({ suspected_age_band: 'age_13_15', pubkey: 'A'.repeat(64) }));
      await screen.findByRole('button', { name: 'Clear without approval' });
      expect(screen.queryByRole('button', { name: /Approve as protected minor/ })).not.toBeInTheDocument();
      expect(screen.getByText(/cannot be approved as a protected minor/)).toBeInTheDocument();
    });

    it('hides approval outside the 13-15 band', async () => {
      renderDetail(makeCase({ suspected_age_band: 'age_16_plus_claimed' }));
      await screen.findByRole('button', { name: 'Clear without approval' });
      expect(screen.queryByRole('button', { name: /Approve as protected minor/ })).not.toBeInTheDocument();
    });

    it('sends approved_minor only after the moderator confirms', async () => {
      renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
      fireEvent.click(await screen.findByRole('button', { name: /Approve as protected minor/ }));
      expect(updateAgeReviewCase).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalledWith(
        'case-1', expect.objectContaining({ state: 'cleared', resolution: 'approved_minor' }),
      ));
    });

    it('cancelling the confirm sends nothing', async () => {
      renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
      fireEvent.click(await screen.findByRole('button', { name: /Approve as protected minor/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
      expect(updateAgeReviewCase).not.toHaveBeenCalled();
    });

    it('Clear without approval sends not_minor immediately', async () => {
      renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));
      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalledWith(
        'case-1', expect.objectContaining({ state: 'cleared', resolution: 'not_minor' }),
      ));
    });

    it('shows how a closed case was resolved', async () => {
      renderDetail(makeCase({ state: 'cleared', clear_resolution: 'approved_minor' }));
      expect(await screen.findByText('Approved minor')).toBeInTheDocument();
    });

    it('labels a not_minor resolution by the action, "Cleared without approval", true for any account', async () => {
      renderDetail(makeCase({ state: 'cleared', clear_resolution: 'not_minor', suspected_age_band: 'age_16_plus_claimed' }));
      expect(await screen.findByText('Cleared without approval')).toBeInTheDocument();
    });

    async function confirmApproval() {
      renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
      fireEvent.click(await screen.findByRole('button', { name: /Approve as protected minor/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
    }
    const approvalOk = {
      success: true, enforcementComplete: true,
      enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok', subjectActivate: 'ok', keycastMinorSet: 'ok' },
    };
    const notRecorded = 'The case is closed, but the account was NOT recorded as a protected minor, so it is restored without minor protections. Escalate now; it cannot be re-approved from this case.';
    const anyNotRecorded = expect.objectContaining({ description: expect.stringContaining('NOT recorded as a protected minor') });

    it('qualifies app protections in the confirm when keycast cannot say what kind of account this is', async () => {
      getAccountStatus.mockResolvedValue({ success: false, error: '500', protected_minor: false });
      const { queryClient } = renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      fireEvent.click(await screen.findByRole('button', { name: /Approve as protected minor/ }));
      expect(await screen.findByText(
        'This account is restored and marked as an approved 13-15 minor, and future under-16 reports clear automatically. For Divine login accounts, minor DM limits and the adult content lock also apply and key export is blocked.',
      )).toBeInTheDocument();
    });

    // A stale replay must not approve on top of another moderator's change.
    it('closes the confirm on a version_conflict so it cannot be replayed', async () => {
      updateAgeReviewCase.mockRejectedValueOnce(
        new ApiError('Case was modified by another request', 409, 'Conflict', 'version_conflict', 5),
      );
      await confirmApproval();
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument());
    });

    it('keeps the confirm open on any other error so the moderator can retry', async () => {
      updateAgeReviewCase.mockRejectedValueOnce(new ApiError('server error', 500, 'Server Error'));
      await confirmApproval();
      await waitFor(() => expect(screen.getByText(/Failed to update/)).toBeInTheDocument());
      expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    });

    // The inline error sits under the confirm's overlay, so the failure must also toast.
    it('toasts any other approval error, which the open confirm would hide', async () => {
      updateAgeReviewCase.mockRejectedValueOnce(new ApiError(
        'Approval may not have been recorded. Reload the case before retrying.', 500, 'Server Error',
      ));
      await confirmApproval();
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Approval failed',
        description: 'Approval may not have been recorded. Reload the case before retrying.',
        variant: 'destructive',
      })));
    });

    it('says an unclaimed refusal is retried and applies once the account is claimed', async () => {
      updateAgeReviewCase.mockResolvedValueOnce({
        ...approvalOk, success: false, enforcementComplete: false,
        enforcement: { ...approvalOk.enforcement, keycastMinorSet: 'failed', keycastMinorSetUnclaimed: true },
      });
      await confirmApproval();
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Approved, but keycast refused the minor flag',
        description: "Recorded as a protected minor, so future under-16 reports clear automatically. Keycast refused the minor flag because this account has no login credentials, so the app protections and key-export block do not apply yet. The flag is retried automatically and applies once the account is claimed.",
        variant: 'destructive',
      })));
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Enforcement incomplete' }));
    });

    it('does not follow an unclaimed refusal with an all-clear toast', async () => {
      updateAgeReviewCase.mockResolvedValueOnce({
        ...approvalOk, success: false, enforcementComplete: false,
        enforcement: { ...approvalOk.enforcement, keycast: 'not_applicable', keycastMinorSet: 'failed', keycastMinorSetUnclaimed: true },
      });
      await confirmApproval();
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Approved, but keycast refused the minor flag' })));
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Case updated' }));
    });

    // The app's toast store keeps one toast (TOAST_LIMIT = 1), so a second toast()
    // call evicts the first. The refusal must reach the moderator in the
    // same toast that names the other failed legs.
    it('reports other failed legs in the same toast as an unclaimed refusal', async () => {
      updateAgeReviewCase.mockResolvedValueOnce({
        ...approvalOk, success: false, enforcementComplete: false,
        enforcement: { ...approvalOk.enforcement, relay: 'failed', keycastMinorSet: 'failed', keycastMinorSetUnclaimed: true },
      });
      await confirmApproval();
      await waitFor(() => expect(toast).toHaveBeenCalled());
      expect(toast).toHaveBeenCalledTimes(1);
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Approved, but keycast refused the minor flag',
        description: expect.stringMatching(/Keycast refused the minor flag.*Also did not apply: relay \(existing posts and feed\)\. These steps are not retried automatically; escalate if they still need to apply\./),
        variant: 'destructive',
      }));
      expect(toast.mock.calls[0][0].description).not.toMatch(/automated retry will continue/i);
    });

    it('does not report success when the worker did not record a protected subject', async () => {
      // A worker that predates approvals (Pages deployed first) answers without subjectActivate.
      updateAgeReviewCase.mockResolvedValueOnce({
        success: true, enforcementComplete: true, enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok' },
      });
      await confirmApproval();
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        description: notRecorded, variant: 'destructive',
      })));
    });

    it('reports a failed subject activation as not recorded', async () => {
      updateAgeReviewCase.mockResolvedValueOnce({
        ...approvalOk, success: false, enforcementComplete: false,
        enforcement: { ...approvalOk.enforcement, subjectActivate: 'failed' },
      });
      await confirmApproval();
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ description: notRecorded })));
    });

    // The not-recorded toast is the only one shown, so it must carry the other failures too.
    it('names other failed legs in the not-recorded toast', async () => {
      updateAgeReviewCase.mockResolvedValueOnce({
        ...approvalOk, success: false, enforcementComplete: false,
        enforcement: { ...approvalOk.enforcement, relay: 'failed', bulk: 'failed', subjectActivate: 'failed', keycastMinorSet: 'not_attempted' },
      });
      await confirmApproval();
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        description: `${notRecorded} Also did not apply: relay (existing posts and feed), media and content.`,
        variant: 'destructive',
      })));
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Enforcement incomplete' }));
    });

    it('raises no not-recorded warning when the subject was activated', async () => {
      updateAgeReviewCase.mockResolvedValueOnce(approvalOk);
      await confirmApproval();
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument());
      expect(toast).not.toHaveBeenCalledWith(anyNotRecorded);
    });

    it('applies the not-recorded check only to approvals', async () => {
      updateAgeReviewCase.mockResolvedValueOnce({ success: true, enforcementComplete: true, enforcement: { relay: 'ok' } });
      renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));
      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
      expect(toast).not.toHaveBeenCalledWith(anyNotRecorded);
    });

    it('names a failed verified_minor set in the incomplete-enforcement toast', async () => {
      updateAgeReviewCase.mockResolvedValueOnce({
        success: false, enforcementComplete: false,
        enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok', subjectActivate: 'ok', keycastMinorSet: 'failed' },
      });
      renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        description: expect.stringContaining('protected-minor account flag'),
      })));
    });
  });
});

// Which failed enforcement steps converge on their own: only the
// protected-minor ones, which the deadline cron retries.
// Restrict suspends the account, clear unsuspends it and deny bans it, so each
// changes what the relay shows of it. The shared authored-content reads
// (report detail, event detail) would otherwise keep the other state's count
// for their staleTime (lib/userStatsCache).
describe('AgeReviewDetail drops cached authored-content reads after a decision', () => {
  const STATS_KEY = ['user-stats', 'wss://relay.test', 'a'.repeat(64)];

  beforeEach(() => {
    vi.clearAllMocks();
    updateAgeReviewCase.mockResolvedValue({ success: true });
  });

  it('after a restrict', async () => {
    const { queryClient } = renderDetail(makeCase());
    queryClient.setQueryData(STATS_KEY, { postCount: 3 });

    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

    await waitFor(() => expect(queryClient.getQueryData(STATS_KEY)).toBeUndefined());
  });

  it('after a clear, which also starts the unsuspend window', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // The window needs the relay's unsuspend confirmed in the response, and
      // a case that had suspended the account (a restricted state).
      updateAgeReviewCase.mockResolvedValue({ success: true, enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok' } });
      const { queryClient } = renderDetail(makeCase({ state: 'restricted_pending_user_response' }));
      queryClient.setQueryData(STATS_KEY, { postCount: 0 });

      fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));

      await waitFor(() => expect(queryClient.getQueryData(STATS_KEY)).toBeUndefined());
      const { result } = renderHook(() => useJustRestored('a'.repeat(64)));
      expect(result.current).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(RESTORE_SETTLE_MS + 1); });
    } finally {
      vi.useRealTimers();
    }
  });

  // The account actions embedded under a denied case (when auto-delete is off)
  // are UserActions', which resets on its own (item: every host gets it).
  it("after an account action from the denied case's embedded actions", async () => {
    getAgeReviewConfig.mockResolvedValue({ auto_delete_on_deny: false });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    queryClient.setQueryData(STATS_KEY, { postCount: 3 });
    // UserActions routes guard refusals to the case, so it needs a router.
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider><AgeReviewDetail caseData={makeCase({ state: 'denied_closed' })} /></TooltipProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Suspend User/i }));
    // Suspend asks for a length and a reason first.
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Length'), { target: { value: '3' } });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Reason' }), { target: { value: 'harassment_dms' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Suspend' }));

    await waitFor(() => expect(suspendPubkey).toHaveBeenCalledWith('a'.repeat(64), 'Suspended by moderator', { value: 3, unit: 'days' }, { reason: 'harassment_dms' }));
    await waitFor(() => expect(queryClient.getQueryData(STATS_KEY)).toBeUndefined());
    // The embedded suspend goes through asModerator(token) like the case's own actions (#178).
    expect(tokensFor(moderatorApi, 'suspendPubkey')).toEqual([MOD_TOKEN]);
  });

  // The window says the account was just restored. Only a clear whose relay
  // unsuspend the worker confirmed restored it; the reset is harmless either way.
  describe('opens the restore window only when the relay restoration is confirmed', () => {
    // A restricted case by default: restricting is what suspends the account.
    const clearCase = async (pk: string, state: AgeReviewState = 'restricted_pending_user_response') => {
      const { queryClient } = renderDetail(makeCase({ pubkey: pk, state }));
      queryClient.setQueryData(['user-stats', 'wss://relay.test', pk], { postCount: 0 });
      fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));
      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      return queryClient;
    };

    it('not after a rejected clear, but still resets', async () => {
      const pk = '4'.repeat(64);
      updateAgeReviewCase.mockRejectedValue(new ApiError('Case was modified by another request', 409, 'Conflict', 'version_conflict', 5));

      const queryClient = await clearCase(pk);

      await waitFor(() => expect(queryClient.getQueryData(['user-stats', 'wss://relay.test', pk])).toBeUndefined());
      expect(renderHook(() => useJustRestored(pk)).result.current).toBe(false);
    });

    it('not when the relay leg failed', async () => {
      const pk = '5'.repeat(64);
      updateAgeReviewCase.mockResolvedValue({ success: true, enforcementComplete: false, enforcement: { relay: 'failed', bulk: 'ok', keycast: 'ok' } });

      const queryClient = await clearCase(pk);

      await waitFor(() => expect(queryClient.getQueryData(['user-stats', 'wss://relay.test', pk])).toBeUndefined());
      expect(renderHook(() => useJustRestored(pk)).result.current).toBe(false);
    });

    // Restrict suspends the account; its relay leg succeeding hides it.
    it('not after a restrict, whose relay leg also reports ok', async () => {
      const pk = '7'.repeat(64);
      updateAgeReviewCase.mockResolvedValue({ success: true, enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok' } });
      const { queryClient } = renderDetail(makeCase({ pubkey: pk }));
      queryClient.setQueryData(['user-stats', 'wss://relay.test', pk], { postCount: 3 });

      fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

      await waitFor(() => expect(queryClient.getQueryData(['user-stats', 'wss://relay.test', pk])).toBeUndefined());
      expect(renderHook(() => useJustRestored(pk)).result.current).toBe(false);
    });

    // Restrict suspends and deny bans: a window left from an earlier restore
    // would print "just restored" for an account hidden again.
    it('ends a window left open when a restrict hides the account again', async () => {
      const pk = '8'.repeat(64);
      const { result } = renderHook(() => useJustRestored(pk));
      await act(async () => { await markRestored(new QueryClient(), pk, undefined); });
      updateAgeReviewCase.mockResolvedValue({ success: true, enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok' } });
      renderDetail(makeCase({ pubkey: pk }));

      fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

      await waitFor(() => expect(result.current).toBe(false));
    });

    it('ends a window left open when a deny bans the account', async () => {
      const pk = '0f'.repeat(32);
      const { result } = renderHook(() => useJustRestored(pk));
      await act(async () => { await markRestored(new QueryClient(), pk, undefined); });
      updateAgeReviewCase.mockResolvedValue({ success: true, enforcement: { relay: 'ok', bulk: 'not_attempted', keycast: 'ok' } });
      renderDetail(makeCase({ pubkey: pk, suspected_age_band: 'age_13_15', state: 'restricted_pending_user_response' }));

      fireEvent.click(screen.getByRole('button', { name: 'Deny & Close' }));

      await waitFor(() => expect(result.current).toBe(false));
    });

    // A deny bans first and purges after. The worker reports the relay leg
    // failed when only the purge was not confirmed (worker/src/age-review.ts,
    // failUnlessPurgeConfirmed), but the ban is in effect, so the window ends.
    it('ends a window when a deny banned the account but its content removal was not confirmed', async () => {
      const pk = '2e'.repeat(32);
      const { result } = renderHook(() => useJustRestored(pk));
      await act(async () => { await markRestored(new QueryClient(), pk, undefined); });
      updateAgeReviewCase.mockResolvedValue({
        success: false,
        enforcementComplete: false,
        enforcement: {
          relay: 'failed',
          relayError: 'Ban applied; content removal not confirmed: purge timed out',
          bulk: 'not_attempted',
          keycast: 'ok',
        },
      });
      renderDetail(makeCase({ pubkey: pk, suspected_age_band: 'age_13_15', state: 'restricted_pending_user_response' }));

      fireEvent.click(screen.getByRole('button', { name: 'Deny & Close' }));

      await waitFor(() => expect(result.current).toBe(false));
    });

    // The ban itself failed: the account is not hidden, so the window stays.
    it('keeps the window when a deny\'s ban did not apply', async () => {
      const pk = '3f'.repeat(32);
      const { result } = renderHook(() => useJustRestored(pk));
      await act(async () => { await markRestored(new QueryClient(), pk, undefined); });
      updateAgeReviewCase.mockResolvedValue({
        success: false,
        enforcementComplete: false,
        enforcement: { relay: 'failed', relayError: 'banpubkey RPC failed', bulk: 'not_attempted', keycast: 'ok' },
      });
      const { queryClient } = renderDetail(makeCase({ pubkey: pk, suspected_age_band: 'age_13_15', state: 'restricted_pending_user_response' }));

      fireEvent.click(screen.getByRole('button', { name: 'Deny & Close' }));

      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(result.current).toBe(true);
    });

    it("keeps the window when the restrict's relay leg failed", async () => {
      const pk = '9'.repeat(64);
      const { result } = renderHook(() => useJustRestored(pk));
      await act(async () => { await markRestored(new QueryClient(), pk, undefined); });
      updateAgeReviewCase.mockResolvedValue({ success: false, enforcementComplete: false, enforcement: { relay: 'failed', bulk: 'ok', keycast: 'ok' } });
      const { queryClient } = renderDetail(makeCase({ pubkey: pk }));

      fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));

      await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(result.current).toBe(true);
    });

    // The worker calls unsuspendpubkey on every clear, but only entering a
    // restricted state suspends. A case cleared from review never suspended
    // the account, so nothing was lifted: reset the reads, open no window.
    it('not after a clear of a case that never restricted the account', async () => {
      const pk = '1d'.repeat(32);
      updateAgeReviewCase.mockResolvedValue({ success: true, enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok' } });

      const queryClient = await clearCase(pk, 'under_moderator_review');

      await waitFor(() => expect(queryClient.getQueryData(['user-stats', 'wss://relay.test', pk])).toBeUndefined());
      expect(renderHook(() => useJustRestored(pk)).result.current).toBe(false);
    });

    it('when the relay leg succeeded and another leg failed', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const pk = '6'.repeat(64);
        // The worker answers success: false when any leg failed (enforcementComplete).
        updateAgeReviewCase.mockResolvedValue({ success: false, enforcementComplete: false, enforcement: { relay: 'ok', bulk: 'failed', keycast: 'ok' } });

        await clearCase(pk);

        expect(renderHook(() => useJustRestored(pk)).result.current).toBe(true);
        await act(async () => { await vi.advanceTimersByTimeAsync(RESTORE_SETTLE_MS + 1); });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('keeps them after an edit that is not a decision', async () => {
    const { queryClient } = renderDetail(makeCase());
    queryClient.setQueryData(STATS_KEY, { postCount: 3 });

    fireEvent.click(await screen.findByRole('button', { name: 'Pause Clock' }));

    await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(queryClient.getQueryData(STATS_KEY)).toEqual({ postCount: 3 });
  });
});

describe('AgeReviewDetail enforcement-incomplete toast', () => {
  beforeEach(() => {
    updateAgeReviewCase.mockReset();
    toast.mockClear();
  });

  it('does not promise a retry for steps nothing retries, nor call a restricted case closed', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: false,
      case: makeCase({ state: 'restricted_pending_user_response' }),
      enforcementComplete: false,
      enforcement: { relay: 'ok', bulk: 'failed', keycast: 'ok', bulkFailures: ['enumeration:x:y'] },
    });
    renderDetail(makeCase());
    fireEvent.click(screen.getByRole('button', { name: 'Restrict Account' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    const description = toast.mock.calls[0][0].description as string;
    expect(description).not.toMatch(/automated retry will continue/i);
    expect(description).not.toMatch(/now closed/i);
    expect(description).toMatch(/not retried automatically/i);
    expect(description).toMatch(/1 problem\(s\) are listed at the top of this case/);
  });

  it('says the protected-minor steps are retried when one of them is what failed', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: false,
      case: makeCase({ state: 'denied_closed' }),
      enforcementComplete: false,
      enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok', keycastMinorClear: 'failed' },
    });
    renderDetail(makeCase({ state: 'restricted_pending_user_response' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deny & Close' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0].description).toMatch(/protected-minor steps are retried automatically/i);
  });

  // The projection cron re-applies a failed minor-flag set (main's #301 leg).
  it("says the protected-minor steps are retried when the approval's minor flag failed", async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: false,
      case: makeCase({ state: 'cleared' }),
      enforcementComplete: false,
      enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok', subjectActivate: 'ok', keycastMinorSet: 'failed' },
    });
    renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Clear without approval' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    const description = toast.mock.calls[0][0].description as string;
    expect(description).toMatch(/protected-minor steps are retried automatically/i);
    expect(description).not.toMatch(/not retried automatically/i);
  });
});

// #299: the bulk leg's results (files a clear left hidden, other accounts'
// files, and its problems) come back on the transition's response and are kept
// under the case, so the screen shows them at once and again on reopen, until
// the moderator dismisses them.
describe('AgeReviewDetail bulk notes', () => {
  const HIDDEN_A = '1'.repeat(64);
  const HIDDEN_B = '2'.repeat(64);

  beforeEach(() => {
    updateAgeReviewCase.mockReset();
    toast.mockClear();
    getAgeReviewBulkNotesJob.mockReset().mockResolvedValue({ jobId: null });
    getBulkJobNotes.mockReset().mockResolvedValue({ notes: [], next: null });
  });

  // The case does not store a transition's notes; bulk_job_notes does, under
  // the case. Opening the case again (a reload) reads them back.
  it('shows the notes kept from an earlier transition when the case is opened again, until dismissed', async () => {
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:3:cleared', state: 'cleared' });
    getBulkJobNotes
      .mockResolvedValueOnce({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_A }], next: '1' })
      .mockResolvedValueOnce({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_B }], next: null });
    renderDetail(makeCase({ state: 'cleared', version: 3 }));
    expect(await screen.findByText(HIDDEN_A)).toBeInTheDocument();
    expect(await screen.findByText(HIDDEN_B)).toBeInTheDocument();
    expect(getAgeReviewBulkNotesJob).toHaveBeenCalledWith('case-1');
    expect(getBulkJobNotes).toHaveBeenNthCalledWith(1, 'age-review:case-1:3:cleared', undefined);
    expect(getBulkJobNotes).toHaveBeenNthCalledWith(2, 'age-review:case-1:3:cleared', '1');
    expect(screen.getAllByRole('button', { name: /restore/i })).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText(HIDDEN_A)).not.toBeInTheDocument();
  });

  it('shows a later transition\'s notes after earlier ones were dismissed, and reads the kept notes again', async () => {
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:3:restricted_pending_user_response', state: 'restricted_pending_user_response' });
    getBulkJobNotes.mockResolvedValue({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_A }], next: null });
    renderDetail(makeCase());
    expect(await screen.findByText(HIDDEN_A)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText(HIDDEN_A)).not.toBeInTheDocument();

    clearedWith({ bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_B }] });
    const readsBefore = getAgeReviewBulkNotesJob.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    expect(await screen.findByText(HIDDEN_B)).toBeInTheDocument();
    await waitFor(() => expect(getAgeReviewBulkNotesJob.mock.calls.length).toBeGreaterThan(readsBefore));
  });

  it('lists the failures kept beside the notes, and says which step they came from and when', async () => {
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:3:cleared', state: 'cleared', keptAt: '2026-10-14T09:30:00.000Z' });
    getBulkJobNotes.mockResolvedValue({
      notes: [{ kind: 'still-hidden', sha256: HIDDEN_A }],
      failures: ['enumeration:x:the list could not be read'],
      next: null,
    });
    renderDetail(makeCase({ state: 'cleared', version: 4 }));
    const panel = await screen.findByRole('region', { name: /results to look at/i });
    expect(panel).toHaveTextContent(/When this case was cleared \(/);
    expect(within(panel).getByRole('heading', { name: /problems \(1\)/i })).toBeInTheDocument();
    expect(within(panel).getByText('The list could not be read.')).toBeInTheDocument();
    expect(within(panel).getByText(HIDDEN_A)).toBeInTheDocument();
  });

  it("labels an earlier step's kept notes with that step, not the case's latest", async () => {
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:2:restricted_pending_user_response', state: 'restricted_pending_user_response', keptAt: '2026-10-13T09:30:00.000Z' });
    getBulkJobNotes.mockResolvedValue({ notes: [{ kind: 'not-owned', sha256: HIDDEN_A, owner: 'b'.repeat(64) }], next: null });
    renderDetail(makeCase({ state: 'cleared', version: 5 }));
    const panel = await screen.findByRole('region', { name: /results to look at/i });
    expect(panel).toHaveTextContent(/When this case was restricted/);
    expect(panel).not.toHaveTextContent(/cleared/i);
  });

  it('says on its own, and not as a finished action, that kept results could not be read', async () => {
    getAgeReviewBulkNotesJob.mockRejectedValue(new ApiError('HTTP 500: Internal Server Error', 500, 'Internal Server Error'));
    renderDetail(makeCase({ state: 'open_reported' }));
    expect(await screen.findByText(/could not check this case for results to look at/i)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /results to look at/i })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/finished/i);
  });

  it('moves focus to the case summary when the panel is dismissed', async () => {
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:3:cleared', state: 'cleared' });
    getBulkJobNotes.mockResolvedValue({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_A }], next: null });
    renderDetail(makeCase({ state: 'cleared' }));
    fireEvent.click(await screen.findByRole('button', { name: /dismiss/i }));
    expect(document.activeElement).toBe(screen.getByRole('group', { name: /case summary/i }));
  });

  it("points to the panel after a clear that left results, and lists the transition's failures in it", async () => {
    clearedWith({
      bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_A }, { kind: 'still-hidden', sha256: HIDDEN_B }],
      bulkFailures: ['enumeration:x:the list could not be read'],
    });
    renderDetail(makeCase());
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    const panel = await screen.findByRole('region', { name: /results to look at/i });
    expect(within(panel).getByText('The list could not be read.')).toBeInTheDocument();
    expect(panel).toHaveTextContent(/When this case was cleared/);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Case updated',
      description: '1 problem(s) and 2 file(s) to check are listed at the top of this case.',
    })));
  });

  it('does not say nothing was left outstanding after a self-custody clear that left results', async () => {
    clearedWith({ keycast: 'not_applicable', bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_A }] });
    renderDetail(makeCase());
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    const description = toast.mock.calls[0][0].description as string;
    expect(description).toMatch(/no Divine login/i);
    expect(description).not.toMatch(/nothing else was left outstanding/i);
    expect(description).toMatch(/1 file\(s\) to check are listed at the top of this case/);
  });

  it('says nothing else was left outstanding after a self-custody clear that left none', async () => {
    clearedWith({ keycast: 'not_applicable' });
    renderDetail(makeCase());
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0].description).toMatch(/nothing else was left outstanding/i);
  });

  it('reads no notes for a case that kept none', async () => {
    renderDetail(makeCase({ state: 'cleared' }));
    await waitFor(() => expect(getAgeReviewBulkNotesJob).toHaveBeenCalled());
    expect(getBulkJobNotes).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: /to look at/i })).not.toBeInTheDocument();
  });

  it('shows no notes, and no error, when the worker predates kept notes', async () => {
    getAgeReviewBulkNotesJob.mockRejectedValue(new ApiError('Not found', 404, 'Not Found'));
    renderDetail(makeCase({ state: 'cleared' }));
    await waitFor(() => expect(getAgeReviewBulkNotesJob).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('region', { name: /to look at/i })).not.toBeInTheDocument();
  });

  it('says why the kept notes could not be loaded, and tries again on request', async () => {
    getAgeReviewBulkNotesJob
      .mockRejectedValueOnce(new ApiError('HTTP 500: Internal Server Error', 500, 'Internal Server Error'))
      .mockResolvedValueOnce({ jobId: 'age-review:case-1:3:cleared', state: 'cleared' });
    getBulkJobNotes.mockResolvedValue({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_A }], next: null });
    renderDetail(makeCase({ state: 'cleared' }));
    expect(await screen.findByText(/HTTP 500/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByText(HIDDEN_A)).toBeInTheDocument();
  });

  function clearedWith(enforcement: Record<string, unknown>) {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: true,
      case: makeCase({ state: 'cleared' }),
      enforcementComplete: true,
      enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok', ...enforcement },
    });
  }

  it('lists the notes from a clear until the moderator dismisses them, without calling the clear a failure', async () => {
    clearedWith({ bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_A }, { kind: 'still-hidden', sha256: HIDDEN_B }] });
    const { rerender, queryClient } = renderDetail(makeCase());
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    expect(await screen.findByText(HIDDEN_A)).toBeInTheDocument();
    expect(screen.getByText(HIDDEN_B)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Enforcement incomplete' }));
    // The detail re-renders with the cleared case; the panel stays.
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgeReviewDetail caseData={makeCase({ state: 'cleared', version: 1 })} />
      </QueryClientProvider>,
    );
    expect(screen.getByText(HIDDEN_A)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText(HIDDEN_A)).not.toBeInTheDocument();
  });

  it('drops the notes when another case is opened', async () => {
    clearedWith({ bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_A }] });
    const { rerender, queryClient } = renderDetail(makeCase());
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    expect(await screen.findByText(HIDDEN_A)).toBeInTheDocument();
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgeReviewDetail caseData={makeCase({ id: 'case-2', pubkey: 'c'.repeat(64) })} />
      </QueryClientProvider>,
    );
    expect(screen.queryByText(HIDDEN_A)).not.toBeInTheDocument();
  });

  function switchCase(rerender: (ui: React.ReactElement) => void, queryClient: QueryClient, caseData: AgeReviewCase) {
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgeReviewDetail caseData={caseData} />
      </QueryClientProvider>,
    );
  }

  async function restoreFrom(hash: string) {
    const row = screen.getByText(hash).closest('li') as HTMLElement;
    const button = within(row).getByRole('button', { name: `Restore file ${hash}` });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /restore file/i }));
    expect(await within(row).findByText('Restored')).toBeInTheDocument();
  }

  // The detail stays mounted across a case switch on the page. A file
  // restored here reads Restored when the case is opened again: the kept
  // results, read again, carry restoredAt, and the stale response is dropped.
  it('shows a file restored from a fresh transition as Restored after another case and back', async () => {
    clearedWith({ bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_A }] });
    const { rerender, queryClient } = renderDetail(makeCase());
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    expect(await screen.findByText(HIDDEN_A)).toBeInTheDocument();
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:2:cleared', state: 'cleared' });
    getBulkJobNotes.mockResolvedValue({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_A, restoredAt: '2026-10-14T10:00:00.000Z' }], next: null });
    await restoreFrom(HIDDEN_A);

    switchCase(rerender, queryClient, makeCase({ id: 'case-2', pubkey: 'c'.repeat(64) }));
    switchCase(rerender, queryClient, makeCase({ state: 'cleared', version: 2 }));

    const row = (await screen.findByText(HIDDEN_A)).closest('li') as HTMLElement;
    expect(await within(row).findByText('Restored')).toBeInTheDocument();
    expect(within(row).queryByText(/still hidden/i)).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /restore/i })).not.toBeInTheDocument();
  });

  // The app keeps a query fresh for 60 s; the kept results are read again on
  // every open regardless, so a restore made meanwhile shows.
  it('reads the kept results again when the case is opened again within the app\'s fresh window', async () => {
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:3:cleared', state: 'cleared' });
    getBulkJobNotes.mockResolvedValueOnce({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_A }], next: null });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 }, mutations: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AgeReviewDetail caseData={makeCase({ state: 'cleared' })} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Still hidden after this step.')).toBeInTheDocument();
    getBulkJobNotes.mockResolvedValue({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_A, restoredAt: '2026-10-14T10:00:00.000Z' }], next: null });
    switchCase(rerender, queryClient, makeCase({ id: 'case-2', pubkey: 'c'.repeat(64) }));
    switchCase(rerender, queryClient, makeCase({ state: 'cleared' }));
    expect(await screen.findByText('Restored')).toBeInTheDocument();
  });

  it('shows a file the kept results call restored as Restored, over the transition response that called it hidden', async () => {
    clearedWith({ bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_A }, { kind: 'still-hidden', sha256: HIDDEN_B }] });
    renderDetail(makeCase());
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:2:cleared', state: 'cleared' });
    getBulkJobNotes.mockResolvedValue({
      notes: [{ kind: 'still-hidden', sha256: HIDDEN_A, restoredAt: '2026-10-14T10:00:00.000Z' }, { kind: 'still-hidden', sha256: HIDDEN_B }],
      next: null,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    const rowA = (await screen.findByText(HIDDEN_A)).closest('li') as HTMLElement;
    expect(await within(rowA).findByText('Restored')).toBeInTheDocument();
    const rowB = screen.getByText(HIDDEN_B).closest('li') as HTMLElement;
    expect(within(rowB).getByText('Still hidden after this step.')).toBeInTheDocument();
  });

  // A later step, kept while another case was open, replaces this visit's
  // response: the panel shows the case's latest results, labelled with their
  // own step.
  it("shows the case's latest kept step after another case and back, not an earlier visit's response", async () => {
    clearedWith({ bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_A }] });
    const { rerender, queryClient } = renderDetail(makeCase());
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    expect(await screen.findByText(HIDDEN_A)).toBeInTheDocument();
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:4:restricted_pending_user_response', state: 'restricted_pending_user_response' });
    getBulkJobNotes.mockResolvedValue({ notes: [{ kind: 'not-owned', sha256: HIDDEN_B, owner: 'b'.repeat(64) }], next: null });

    switchCase(rerender, queryClient, makeCase({ id: 'case-2', pubkey: 'c'.repeat(64) }));
    switchCase(rerender, queryClient, makeCase({ state: 'restricted_pending_user_response', version: 4 }));

    const panel = await screen.findByRole('region', { name: /results to look at/i });
    expect(await within(panel).findByText(HIDDEN_B)).toBeInTheDocument();
    expect(panel).toHaveTextContent(/When this case was restricted/);
    expect(within(panel).queryByText(HIDDEN_A)).not.toBeInTheDocument();
  });

  // Read again on each open, but not on every window focus: that would page
  // through up to 5,000 rows each time the moderator returns to the tab.
  it('does not read the kept results again when the window regains focus', async () => {
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:3:cleared', state: 'cleared' });
    getBulkJobNotes.mockResolvedValue({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_A }], next: null });
    renderDetail(makeCase({ state: 'cleared' }));
    expect(await screen.findByText(HIDDEN_A)).toBeInTheDocument();
    const before = [getAgeReviewBulkNotesJob.mock.calls.length, getBulkJobNotes.mock.calls.length];
    try {
      act(() => { focusManager.setFocused(false); });
      act(() => { focusManager.setFocused(true); });
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      focusManager.setFocused(undefined);
    }
    expect([getAgeReviewBulkNotesJob.mock.calls.length, getBulkJobNotes.mock.calls.length]).toEqual(before);
  });

  it('shows a dismissed panel again when the case is opened again', async () => {
    getAgeReviewBulkNotesJob.mockResolvedValue({ jobId: 'age-review:case-1:3:cleared', state: 'cleared' });
    getBulkJobNotes.mockResolvedValue({ notes: [{ kind: 'still-hidden', sha256: HIDDEN_A }], next: null });
    const { rerender, queryClient } = renderDetail(makeCase({ state: 'cleared' }));
    fireEvent.click(await screen.findByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText(HIDDEN_A)).not.toBeInTheDocument();
    switchCase(rerender, queryClient, makeCase({ id: 'case-2', pubkey: 'c'.repeat(64) }));
    switchCase(rerender, queryClient, makeCase({ state: 'cleared' }));
    expect(await screen.findByText(HIDDEN_A)).toBeInTheDocument();
  });

  async function confirmApproval() {
    renderDetail(makeCase({ suspected_age_band: 'age_13_15' }));
    fireEvent.click(await screen.findByRole('button', { name: /Approve as protected minor/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
  }

  it('points to the panel from an approval that was not recorded but left results', async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: false, enforcementComplete: false,
      case: makeCase({ state: 'cleared' }),
      enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok', subjectActivate: 'failed', bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_A }] },
    });
    await confirmApproval();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Protected-minor approval not recorded',
      description: expect.stringMatching(/re-approved from this case\. 1 file\(s\) to check are listed at the top of this case\.$/),
    })));
  });

  it("points to the panel from an approval keycast's minor flag refused, when it left results", async () => {
    updateAgeReviewCase.mockResolvedValueOnce({
      success: false, enforcementComplete: false,
      case: makeCase({ state: 'cleared' }),
      enforcement: {
        relay: 'ok', bulk: 'ok', keycast: 'ok', subjectActivate: 'ok', keycastMinorSet: 'failed', keycastMinorSetUnclaimed: true,
        bulkNotes: [{ kind: 'still-hidden', sha256: HIDDEN_A }],
      },
    });
    await confirmApproval();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Approved, but keycast refused the minor flag',
      description: expect.stringMatching(/applies once the account is claimed\. 1 file\(s\) to check are listed at the top of this case\.$/),
    })));
  });

  it('shows no panel when the response has no notes, as from a worker that predates them', async () => {
    clearedWith({});
    renderDetail(makeCase());
    fireEvent.click(screen.getByRole('button', { name: 'Clear without approval' }));
    await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
    expect(screen.queryByRole('region', { name: /to look at/i })).not.toBeInTheDocument();
  });
});

// A restriction suspends the account: a banned-event read cached before it must
// not show the account's post outside the audited viewer (#445).
describe('AgeReviewDetail and cached banned-event reads', () => {
  const API = 'https://api.review.test';
  const ctx = { config: { relayUrl: 'wss://relay.review.test', apiUrl: API, theme: 'light' }, updateConfig: () => {} } as AppContextType;
  const EVENT = 'c'.repeat(64);
  const KEY = bannedEventQueryKey(API, EVENT);
  const post: NostrEvent = { id: EVENT, pubkey: 'a'.repeat(64), created_at: 1, kind: 1, tags: [], content: 'post', sig: 'b'.repeat(128) };

  beforeEach(() => { vi.clearAllMocks(); });

  const run = async (button: string, state: AgeReviewState | undefined, response: Record<string, unknown>) => {
    updateAgeReviewCase.mockResolvedValue({ success: true, ...response });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    queryClient.setQueryData(KEY, post);
    render(
      <AppContext.Provider value={ctx}>
        <QueryClientProvider client={queryClient}><AgeReviewDetail caseData={makeCase(state ? { state } : {})} /></QueryClientProvider>
      </AppContext.Provider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: button }));
    await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    return queryClient;
  };

  it('taints the account\'s cached post after a restriction the relay applied', async () => {
    const queryClient = await run('Restrict Account', undefined, { enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok' } });
    await waitFor(() => expect(isBannedEventReadTainted(queryClient, API, EVENT)).toBe(true));
    expect(queryClient.getQueryState(KEY)?.isInvalidated).toBe(true);
  });

  // A suspend whose relay call failed or timed out may still have applied:
  // showing the post outside the audited viewer is the costly mistake, a re-read
  // is not.
  it('also taints it when the relay leg of the restriction failed or is uncertain', async () => {
    const queryClient = await run('Restrict Account', undefined, { enforcementComplete: false, enforcement: { relay: 'failed', bulk: 'ok', keycast: 'ok' } });
    await waitFor(() => expect(isBannedEventReadTainted(queryClient, API, EVENT)).toBe(true));
  });

  it('marks the environment the restriction started in, even if it lands after a switch', async () => {
    const OTHER = 'https://api.switched.review.test';
    let land: (v: unknown) => void = () => {};
    updateAgeReviewCase.mockImplementation(() => new Promise(r => { land = r; }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    queryClient.setQueryData(KEY, post);
    queryClient.setQueryData(bannedEventQueryKey(OTHER, EVENT), post);
    const tree = (apiUrl: string) => (
      <AppContext.Provider value={{ ...ctx, config: { ...ctx.config, apiUrl } }}>
        <QueryClientProvider client={queryClient}><AgeReviewDetail caseData={makeCase()} /></QueryClientProvider>
      </AppContext.Provider>
    );
    const { rerender } = render(tree(API));
    fireEvent.click(await screen.findByRole('button', { name: 'Restrict Account' }));
    await waitFor(() => expect(updateAgeReviewCase).toHaveBeenCalled());
    rerender(tree(OTHER));
    await act(async () => { land({ success: true, enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok' } }); });
    await waitFor(() => expect(isBannedEventReadTainted(queryClient, API, EVENT)).toBe(true));
    expect(isBannedEventReadTainted(queryClient, OTHER, EVENT)).toBe(false);
  });

  it('leaves it alone after a clear, which unsuspends', async () => {
    const queryClient = await run('Clear without approval', 'restricted_pending_user_response', { enforcement: { relay: 'ok', bulk: 'ok', keycast: 'ok' } });
    expect(isBannedEventReadTainted(queryClient, API, EVENT)).toBe(false);
  });
});
