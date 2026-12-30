// ABOUTME: Tests what the shared age-review case update tells the moderator about the person's message.
// ABOUTME: The rest of the update's behaviour is pinned through AgeReviewDetail's suites, which use this hook.

import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { withAsModerator } from '@/test/adminApiMock';
import type { AgeReviewCase, AgeReviewEnforcement } from '../../shared/age-review';
import { useAgeReviewCaseUpdate } from './useAgeReviewCaseUpdate';
import { onAccountAction } from '@/lib/accountNoticeRefresh';

const updateAgeReviewCase = vi.fn();
const toast = vi.fn();
const moderatorApi = withAsModerator({ updateAgeReviewCase });

vi.mock('@/hooks/useAdminApi', () => ({
  useApiUrl: () => 'https://api.test.divine.video',
  useAdminApi: () => moderatorApi,
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: undefined, users: [], getModeratorToken: () => 'token' }),
}));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ toast }) }));

const reviewCase = {
  id: 'case-1',
  pubkey: 'a'.repeat(64),
  state: 'open_reported',
  suspected_age_band: 'age_13_15',
  version: 2,
} as AgeReviewCase;

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const allOk: AgeReviewEnforcement = { relay: 'ok', bulk: 'ok', keycast: 'ok' };

async function restrictWith(enforcement: AgeReviewEnforcement) {
  updateAgeReviewCase.mockResolvedValue({
    success: true,
    enforcementComplete: true,
    case: { ...reviewCase, state: 'restricted_pending_user_response', version: 3 },
    enforcement,
  });
  const { result } = renderHook(() => useAgeReviewCaseUpdate(reviewCase), { wrapper });
  act(() => { result.current.mutate({ state: 'restricted_pending_user_response' }); });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
}

describe('useAgeReviewCaseUpdate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  });

  // The decision row the worker wrote moves the account's under-16 reports out of
  // the queue, so the queue's reads must be fetched again, not served from cache.
  it("refreshes the queue's decision reads after a decision", async () => {
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    await restrictWith({ ...allOk, notice: 'ok', decision: 'ok' });
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['resolution-state'] }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['decisions'] });
  });

  it('sends the case version with the update', async () => {
    await restrictWith({ ...allOk, notice: 'ok' });
    expect(updateAgeReviewCase).toHaveBeenCalledWith('case-1', { state: 'restricted_pending_user_response', expected_version: 2 });
  });

  it('says the account is restricted and the message was sent', async () => {
    await restrictWith({ ...allOk, notice: 'ok' });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Account restricted',
      description: expect.stringContaining('Message sent'),
    }));
    // A paused clock sends the message with no date, so the toast promises none.
    expect(toast.mock.calls[0][0].description).not.toMatch(/deadline/);
  });

  it('says when the message to the person was not confirmed', async () => {
    await restrictWith({ ...allOk, notice: 'failed' });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('The message to the person was not confirmed'),
    }));
  });

  // A clear or deny now messages the person too (restored, banned), so the
  // moderator hears whether it went, even when nothing else needs saying.
  it.each([
    ['cleared', { state: 'cleared', resolution: 'not_minor' }],
    ['denied_closed', { state: 'denied_closed' }],
  ] as const)('says whether the person was told when a case is %s', async (state, updates) => {
    updateAgeReviewCase.mockResolvedValue({
      success: true, enforcementComplete: true,
      case: { ...reviewCase, state, version: 3 },
      enforcement: { ...allOk, notice: 'failed' },
    });
    const { result } = renderHook(() => useAgeReviewCaseUpdate(reviewCase), { wrapper });
    act(() => { result.current.mutate(updates); });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('The message to the person was not confirmed'),
    }));
  });

  // An approved minor's clear sends the restored message too, so the two
  // approval toasts that replace the plain one must still say how it went.
  it.each([
    ['the protected-minor approval was not recorded', { subjectActivate: 'failed' }, 'Protected-minor approval not recorded'],
    ['keycast refused the minor flag as unclaimed', { subjectActivate: 'ok', keycastMinorSet: 'failed', keycastMinorSetUnclaimed: true }, 'Approved, but keycast refused the minor flag'],
  ] as const)('adds the message line when %s', async (_, legs, title) => {
    updateAgeReviewCase.mockResolvedValue({
      success: true, enforcementComplete: false,
      case: { ...reviewCase, state: 'cleared', version: 3 },
      enforcement: { ...allOk, ...legs, notice: 'failed' },
    });
    const { result } = renderHook(() => useAgeReviewCaseUpdate(reviewCase), { wrapper });
    act(() => { result.current.mutate({ state: 'cleared', resolution: 'approved_minor' }); });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(toast).toHaveBeenCalledTimes(1);
    const [{ title: shown, description }] = toast.mock.calls[0];
    expect(shown).toBe(title);
    expect(description).toContain('The message to the person was not confirmed');
  });

  // Restrict, clear and deny can each message the person, and the worker records
  // the message as it goes, so an open account history must read again. Settled,
  // not success: a lost response can follow a transition that did run.
  it.each([
    ['answered', () => updateAgeReviewCase.mockResolvedValue({
      success: true, enforcementComplete: true, case: { ...reviewCase, state: 'cleared', version: 3 }, enforcement: { ...allOk, notice: 'ok' },
    })],
    ['lost', () => updateAgeReviewCase.mockRejectedValue(new Error('network'))],
  ] as const)("refreshes the account's message history after a clear whose response was %s", async (_, answer) => {
    answer();
    const acted: string[] = [];
    const stop = onAccountAction((pubkey) => acted.push(pubkey));
    try {
      const { result } = renderHook(() => useAgeReviewCaseUpdate(reviewCase), { wrapper });
      act(() => { result.current.mutate({ state: 'cleared', resolution: 'not_minor' }); });
      await waitFor(() => expect(acted).toEqual([reviewCase.pubkey]));
    } finally {
      stop();
    }
  });

  it('refreshes message history when undo sends a corrected deadline without a state change', async () => {
    const restricted = { ...reviewCase, state: 'restricted_pending_user_response' as const };
    updateAgeReviewCase.mockResolvedValue({
      success: true, case: { ...restricted, version: 3 }, enforcement: { noticeOutcome: 'sent' },
    });
    const acted: string[] = [];
    const stop = onAccountAction(pubkey => acted.push(pubkey));
    try {
      const { result } = renderHook(() => useAgeReviewCaseUpdate(restricted), { wrapper });
      act(() => { result.current.mutate({ undo_appeal: true }); });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(acted).toEqual([restricted.pubkey]);
    } finally {
      stop();
    }
  });

  // The worker says what became of the message (noticeOutcome), so the toast can
  // tell a message that was not needed, or could not be checked, from one that
  // may have arrived, rather than send the moderator to an empty history.
  it.each([
    ['skipped', 'No message was sent to the person.'],
    ['unchecked', 'No message was sent to the person: the relay could not be read'],
    ['pending', 'still sending. Check the account history for confirmation'],
  ] as const)('says what became of the message when its outcome is %s', async (noticeOutcome, line) => {
    updateAgeReviewCase.mockResolvedValue({
      success: true, enforcementComplete: true,
      case: { ...reviewCase, state: 'cleared', version: 3 },
      enforcement: { ...allOk, keycast: 'ok', notice: noticeOutcome === 'skipped' ? 'not_attempted' : 'failed', noticeOutcome },
    });
    const { result } = renderHook(() => useAgeReviewCaseUpdate(reviewCase), { wrapper });
    act(() => { result.current.mutate({ state: 'cleared', resolution: 'not_minor' }); });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(toast).toHaveBeenCalledTimes(1);
    const [{ description }] = toast.mock.calls[0];
    expect(description).toContain(line);
    expect(description).not.toContain('check the account history');
  });

  // A banned Divine login cannot decrypt messages, so a person who signs in only
  // with it cannot read the ban message; the moderator has to know.
  it('says a person with a banned Divine login may not be able to read the ban message', async () => {
    updateAgeReviewCase.mockResolvedValue({
      success: true, enforcementComplete: true,
      case: { ...reviewCase, state: 'denied_closed', version: 3 },
      enforcement: { ...allOk, keycast: 'ok', notice: 'ok', noticeOutcome: 'sent' },
    });
    const { result } = renderHook(() => useAgeReviewCaseUpdate(reviewCase), { wrapper });
    act(() => { result.current.mutate({ state: 'denied_closed' }); });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const [{ description }] = toast.mock.calls[0];
    expect(description).toContain('Message sent to the person.');
    expect(description).toContain('contact them another way');
  });

  it('says nothing about the login for a self-custody account', async () => {
    updateAgeReviewCase.mockResolvedValue({
      success: true, enforcementComplete: true,
      case: { ...reviewCase, state: 'denied_closed', version: 3 },
      enforcement: { ...allOk, keycast: 'not_applicable', notice: 'ok', noticeOutcome: 'sent' },
    });
    const { result } = renderHook(() => useAgeReviewCaseUpdate(reviewCase), { wrapper });
    act(() => { result.current.mutate({ state: 'denied_closed' }); });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const [{ description }] = toast.mock.calls[0];
    expect(description).not.toContain('contact them another way');
  });

  it('adds the message line to the Keycast-not-applicable toast rather than replacing it', async () => {
    await restrictWith({ ...allOk, keycast: 'not_applicable', notice: 'failed' });
    expect(toast).toHaveBeenCalledTimes(1);
    const [{ description }] = toast.mock.calls[0];
    expect(description).toContain('no Divine login');
    expect(description).toContain('The message to the person was not confirmed');
  });
});
