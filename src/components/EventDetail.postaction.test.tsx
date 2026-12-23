// ABOUTME: Pins the post-action ban verification copy in EventDetail.
// ABOUTME: An unreachable relay must not report a banned-list lookup that never ran.

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { EventDetail } from './EventDetail';
import { BanNotConfirmedError } from '@/lib/adminApi';
import { banFailureToast, banSuccessNote } from '@/lib/banFeedback';
import { tokensFor, withAsModerator } from '@/test/adminApiMock';
import { queueEventAudit } from '@/lib/eventAuditQueue';

// The re-verify control was fixed separately (EventDetail.reverify.test.tsx).
// This is the other hop in the same file: the verification that runs straight
// after a ban. Its negative copy is "Warning: User may not be banned - not
// found in banned list", whose trailing clause states the ban list was fetched
// and did not contain the pubkey — precisely what does not happen when the
// check itself failed.

const REPORTED_PUBKEY = 'd'.repeat(64);
const MOD_PUBKEY = 'e'.repeat(64);

const api = vi.hoisted(() => ({
  banPubkey: vi.fn(),
  deleteEvent: vi.fn(),
  unbanPubkey: vi.fn(),
  restoreEvent: vi.fn(),
  verifyPubkeyBanned: vi.fn(),
  verifyPubkeyUnbanned: vi.fn(),
  verifyEventDeleted: vi.fn(),
  logDecision: vi.fn(),
  // The environment the shared event audit queue is keyed by.
  apiUrl: 'https://api.example.test',
}));

const MOD_TOKEN = 'moderator-login-token';
// The live token, read at call time, so a test can switch accounts mid-action.
const session = vi.hoisted(() => ({ token: undefined as string | undefined }));
const moderatorApi = withAsModerator(api);
beforeEach(() => { session.token = MOD_TOKEN; });
vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => moderatorApi }));
const toast = vi.hoisted(() => vi.fn());
// The toasts in the store; a test sets another action's open toast here.
const getToasts = vi.hoisted(() => vi.fn().mockReturnValue([]));
const updateToast = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useToast', () => ({ getToasts, updateToast, useToast: () => ({ toast }) }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: { pubkey: MOD_PUBKEY },
    getModeratorToken: () => session.token,
  }),
}));
vi.mock('@/hooks/useNostr', () => ({ useNostr: () => ({ nostr: { query: vi.fn().mockResolvedValue([]) } }) }));
vi.mock('@/hooks/useAuthor', () => ({ useAuthor: () => ({ data: undefined, isLoading: false }) }));
vi.mock('@/hooks/useUserStats', () => ({ useUserStats: () => ({ data: undefined, isLoading: false }) }));
vi.mock('@/hooks/useAgeReviewGuardRedirect', () => ({
  useAgeReviewGuardRedirect: () => ({ redirectIfGuarded: () => false }),
}));

// Drives which enforcement affordance renders: "Ban User" vs "Unban User".
const modStatus = vi.hoisted(() => ({
  isUserBanned: false as boolean | null,
  isEventGone: false,
  recheck: vi.fn(),
  recheckAfterContentAction: vi.fn(),
  recheckAfterAction: vi.fn(),
}));
vi.mock('@/hooks/useModerationStatus', async () => {
  const { moderationStatusMock } = await import('@/test/moderationStatusMock');
  return { useModerationStatus: () => moderationStatusMock({ ...modStatus }) };
});

vi.mock('@/components/HiveAIReport', () => ({ HiveAIReport: () => null }));
vi.mock('@/components/AIDetectionReport', () => ({ AIDetectionReport: () => null }));
vi.mock('@/components/SceneClassification', () => ({ SceneClassification: () => null }));
vi.mock('@/components/TranscriptAnalysis', () => ({ TranscriptAnalysis: () => null }));
vi.mock('@/components/ReporterCard', () => ({ ReporterList: () => null }));
vi.mock('@/components/MediaPreview', () => ({ MediaPreview: () => null }));
vi.mock('@/components/UserIdentifier', () => ({ UserIdentifier: () => null }));

const EVENT: NostrEvent = {
  id: 'c'.repeat(64),
  pubkey: REPORTED_PUBKEY,
  created_at: 1751000000,
  kind: 1,
  tags: [],
  content: 'reported content',
  sig: 'c'.repeat(128),
};

function renderDetail(queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
})) {
  return render(
    <QueryClientProvider client={queryClient}>
      <EventDetail event={EVENT} />
    </QueryClientProvider>,
  );
}

/** Open the confirm dialog and press its action button. */
async function banTheUser() {
  const trigger = await screen.findByRole('button', { name: /^Ban User$/ });
  await act(async () => {
    fireEvent.click(trigger);
  });
  const buttons = await screen.findAllByRole('button', { name: /^Ban User$/ });
  await act(async () => {
    // The dialog's action button is the one added by opening it.
    fireEvent.click(buttons[buttons.length - 1]);
  });
}

describe('EventDetail post-ban verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modStatus.isUserBanned = false;
    modStatus.isEventGone = false;
    api.banPubkey.mockResolvedValue({ unconfirmed: null });
  });

  it('bans through asModerator(token) (#178)', async () => {
    api.verifyPubkeyBanned.mockResolvedValue(true);

    renderDetail();
    await banTheUser();

    await waitFor(() => expect(api.banPubkey).toHaveBeenCalled());
    expect(tokensFor(moderatorApi, 'banPubkey')).toEqual([MOD_TOKEN]);
  });

  it('confirms the ban when the relay lists the pubkey', async () => {
    api.verifyPubkeyBanned.mockResolvedValue(true);

    renderDetail();
    await banTheUser();

    await waitFor(() => {
      expect(screen.getByText('User ban verified - pubkey is in banned list')).toBeInTheDocument();
    });
  });

  it('reports an unconfirmed ban as not confirmed, not as a destructive failure', async () => {
    const notConfirmed = new BanNotConfirmedError('timed out');
    api.banPubkey.mockRejectedValue(notConfirmed);
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');

    renderDetail();
    await banTheUser();

    await waitFor(() => expect(toast).toHaveBeenCalledWith(banFailureToast(notConfirmed)));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
    // The toast asks for a re-check; the ban lists must not be the stale ones.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['banned-pubkeys'] });
    invalidate.mockRestore();
  });

  // The app shows one toast at a time, so the note rides on the final one.
  it('keeps what the ban left unconfirmed on the final verified toast', async () => {
    api.banPubkey.mockResolvedValue({ unconfirmed: 'removal_running' });
    api.verifyPubkeyBanned.mockResolvedValue(true);

    renderDetail();
    await banTheUser();

    await waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({
        title: 'User banned',
        description: banSuccessNote({ unconfirmed: 'removal_running' }),
      })),
    );
  });

  // The ban list already confirmed this ban inside banPubkey, so a second check
  // that cannot run must not bury the note under a destructive warning.
  it('keeps the note, not a destructive warning, when the second check cannot run', async () => {
    api.banPubkey.mockResolvedValue({ unconfirmed: 'removal_running' });
    api.verifyPubkeyBanned.mockResolvedValue(null);

    renderDetail();
    await banTheUser();

    await waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({
        description: banSuccessNote({ unconfirmed: 'removal_running' }),
      })),
    );
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
  });

  it('warns about the ban list when the relay answered without the pubkey', async () => {
    api.verifyPubkeyBanned.mockResolvedValue(false);

    renderDetail();
    await banTheUser();

    await waitFor(() => {
      expect(
        screen.getByText('Warning: User may not be banned - not found in banned list'),
      ).toBeInTheDocument();
    });
  });

  it('reports inconclusive rather than citing the banned list when the check could not run', async () => {
    api.verifyPubkeyBanned.mockResolvedValue(null);

    renderDetail();
    await banTheUser();

    await waitFor(() => {
      expect(screen.getByText('Verification failed - could not check status')).toBeInTheDocument();
    });
    expect(
      screen.queryByText('Warning: User may not be banned - not found in banned list'),
    ).not.toBeInTheDocument();
  });
});

/** Open the ban-event dialog and press its action button. */
async function banTheEvent() {
  const trigger = await screen.findByRole('button', { name: /^Ban Event$/ });
  await act(async () => {
    fireEvent.click(trigger);
  });
  const buttons = await screen.findAllByRole('button', { name: /^Ban Event$/ });
  await act(async () => {
    fireEvent.click(buttons[buttons.length - 1]);
  });
}

describe('EventDetail post-delete verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modStatus.isUserBanned = false;
    modStatus.isEventGone = false;
    api.deleteEvent.mockResolvedValue(undefined);
  });

  it('confirms the deletion when the relay no longer serves the event', async () => {
    api.verifyEventDeleted.mockResolvedValue(true);

    renderDetail();
    await banTheEvent();

    await waitFor(() => {
      expect(
        screen.getByText('Event deletion verified - no longer accessible on relay'),
      ).toBeInTheDocument();
    });
  });

  it('warns when the relay answered and the event is still there', async () => {
    api.verifyEventDeleted.mockResolvedValue(false);

    renderDetail();
    await banTheEvent();

    await waitFor(() => {
      expect(screen.getByText('Warning: Event may still be accessible on relay')).toBeInTheDocument();
    });
  });

  it('reports inconclusive when the check could not run', async () => {
    api.verifyEventDeleted.mockResolvedValue(null);

    renderDetail();
    await banTheEvent();

    await waitFor(() => {
      expect(screen.getByText('Verification failed - could not check status')).toBeInTheDocument();
    });
    expect(
      screen.queryByText('Warning: Event may still be accessible on relay'),
    ).not.toBeInTheDocument();
  });
});

describe('EventDetail post-unban verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Banned, so the row offers "Unban User".
    modStatus.isUserBanned = true;
    modStatus.isEventGone = false;
    api.unbanPubkey.mockResolvedValue(undefined);
    api.logDecision.mockResolvedValue(undefined);
  });

  async function unbanTheUser() {
    const button = await screen.findByRole('button', { name: /^Unban User$/ });
    await act(async () => {
      fireEvent.click(button);
    });
  }

  it('the unban and its audit write carry the token taken at the click, even after an account switch mid-unban (#178)', async () => {
    api.verifyPubkeyUnbanned.mockResolvedValue(true);
    let release!: () => void;
    api.unbanPubkey.mockReturnValue(new Promise<void>((resolve) => { release = resolve; }));

    renderDetail();
    await unbanTheUser();
    await waitFor(() => expect(api.unbanPubkey).toHaveBeenCalled());
    session.token = 'other-account-token';
    await act(async () => { release(); });

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledWith(expect.objectContaining({ action: 'unban_user' })));
    expect(tokensFor(moderatorApi, 'unbanPubkey')).toEqual([MOD_TOKEN]);
    expect(tokensFor(moderatorApi, 'logDecision')).toEqual([MOD_TOKEN]);
  });

  // #182: the audit write was awaited with no catch, so a failed write after an
  // applied unban read as "Failed to unban user" and invited a retry.
  it('an unban whose audit write fails still stands, with the note on its toast (#182)', async () => {
    api.verifyPubkeyUnbanned.mockResolvedValue(true);
    api.logDecision.mockRejectedValue(new Error('D1 unavailable'));

    renderDetail();
    await unbanTheUser();

    await waitFor(() => expect(screen.getByText('Unban verified - user is no longer in banned list')).toBeInTheDocument());
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'User unbanned; audit log not recorded' }));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Failed to unban user' }));
  });

  it('confirms the unban when the relay no longer lists the pubkey', async () => {
    api.verifyPubkeyUnbanned.mockResolvedValue(true);

    renderDetail();
    await unbanTheUser();

    await waitFor(() => {
      expect(screen.getByText('Unban verified - user is no longer in banned list')).toBeInTheDocument();
    });
  });

  it('warns when the relay answered and the pubkey is still listed', async () => {
    api.verifyPubkeyUnbanned.mockResolvedValue(false);

    renderDetail();
    await unbanTheUser();

    await waitFor(() => {
      expect(screen.getByText('Warning: User may still be banned')).toBeInTheDocument();
    });
  });

  it('reports inconclusive when the check could not run', async () => {
    api.verifyPubkeyUnbanned.mockResolvedValue(null);

    renderDetail();
    await unbanTheUser();

    await waitFor(() => {
      expect(screen.getByText('Verification failed - could not check status')).toBeInTheDocument();
    });
    expect(screen.queryByText('Warning: User may still be banned')).not.toBeInTheDocument();
  });
});

// The account actions now wait for their audit row, so a moderator may have
// deleted a post in the report pane meanwhile. Their results must not replace
// that toast and its Undo (#182).
describe("EventDetail account results meet another action's open toast (#182)", () => {
  const OPEN_UNDO = { id: 'other-delete', open: true, action: {}, title: 'Event deleted', description: 'Removed.' };

  beforeEach(() => {
    vi.clearAllMocks();
    getToasts.mockReturnValue([OPEN_UNDO]);
    modStatus.isEventGone = false;
    api.banPubkey.mockResolvedValue({ unconfirmed: null });
    api.unbanPubkey.mockResolvedValue(undefined);
    api.verifyPubkeyBanned.mockResolvedValue(true);
    api.verifyPubkeyUnbanned.mockResolvedValue(true);
    api.logDecision.mockResolvedValue(undefined);
  });
  afterEach(() => { getToasts.mockReturnValue([]); });

  async function actOnAccount(action: 'ban' | 'unban') {
    modStatus.isUserBanned = action === 'unban';
    renderDetail();
    if (action === 'ban') await banTheUser();
    else await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /^Unban User$/ })); });
    await waitFor(() => expect(action === 'ban' ? api.verifyPubkeyBanned : api.verifyPubkeyUnbanned).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  it.each(['ban', 'unban'] as const)("a plain %s result leaves the open toast alone", async (action) => {
    await actOnAccount(action);

    expect(toast).not.toHaveBeenCalled();
    expect(updateToast).not.toHaveBeenCalled();
  });

  it.each([
    ['ban', 'User banned; audit log not recorded.'],
    ['unban', 'User unbanned; audit log not recorded.'],
  ] as const)("a %s whose audit row failed adds its warning to the open toast, as about the account", async (action, note) => {
    api.logDecision.mockRejectedValue(new Error('D1 unavailable'));

    await actOnAccount(action);

    expect(toast).not.toHaveBeenCalled();
    expect(updateToast).toHaveBeenCalledWith('other-delete', {
      description: expect.stringContaining(`Removed. Account: ${note}`),
    });
    expect(JSON.stringify(updateToast.mock.calls)).not.toContain('Another post');
    expect(JSON.stringify(updateToast.mock.calls)).not.toContain('Verifying');
  });

  it('a ban the relay could not confirm adds its warning to the open toast', async () => {
    api.verifyPubkeyBanned.mockResolvedValue(false);

    await actOnAccount('ban');

    expect(toast).not.toHaveBeenCalled();
    expect(updateToast).toHaveBeenCalledWith('other-delete', {
      description: expect.stringContaining('Removed. Account: Verification Warning.'),
    });
  });
});

describe('EventDetail restore routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modStatus.isUserBanned = false;
    modStatus.isEventGone = true;
    api.restoreEvent.mockResolvedValue({ success: true, recorded: true, reconciled: true });
    api.logDecision.mockResolvedValue(undefined);
  });

  it('uses the recorded restore endpoint before writing the audit entry', async () => {
    renderDetail();

    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: /^Restore Event$/ }));
    });

    await waitFor(() => expect(api.restoreEvent).toHaveBeenCalledWith(
      EVENT.id,
      'Restored from event viewer',
    ));
    expect(api.logDecision).toHaveBeenCalledWith(expect.objectContaining({
      targetType: 'event',
      targetId: EVENT.id,
      action: 'restore_event',
    }));
    // The restore and its audit write go through asModerator(token) (#178).
    expect(tokensFor(moderatorApi, 'restoreEvent')).toEqual([MOD_TOKEN]);
    expect(tokensFor(moderatorApi, 'logDecision')).toEqual([MOD_TOKEN]);
  });
});

// A ban or delete from the event viewer writes a decision row, as unban and
// restore already did (#182). The row is written after the action lands, and a
// failed write leaves the action standing: it is noted on every toast the
// action raises, since the app shows one toast at a time.
describe('EventDetail audit log for ban and delete (#182)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modStatus.isUserBanned = false;
    modStatus.isEventGone = false;
    api.banPubkey.mockResolvedValue({ unconfirmed: null });
    api.deleteEvent.mockResolvedValue(undefined);
    api.logDecision.mockResolvedValue(undefined);
    api.verifyPubkeyBanned.mockResolvedValue(true);
    api.verifyEventDeleted.mockResolvedValue(true);
  });

  it.each(['ban', 'delete', 'unban', 'restore'] as const)('refreshes cached decision history and report queues after %s', async (action) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keys = [['decisions', EVENT.id], ['decisions', REPORTED_PUBKEY], ['resolution-state'], ['reports'], ['reports-resolved']];
    for (const key of keys) client.setQueryData(key, []);
    let finishAudit!: () => void;
    api.logDecision.mockReturnValueOnce(new Promise<void>((resolve) => { finishAudit = resolve; }));
    api.unbanPubkey.mockResolvedValue(undefined);
    api.restoreEvent.mockResolvedValue({ success: true, recorded: true, reconciled: true });
    modStatus.isUserBanned = action === 'unban';
    modStatus.isEventGone = action === 'restore';
    renderDetail(client);

    if (action === 'ban') await banTheUser();
    else if (action === 'delete') await banTheEvent();
    else {
      const name = action === 'unban' ? 'Unban User' : 'Restore Event';
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name })); });
    }
    await waitFor(() => expect(api.logDecision).toHaveBeenCalled());
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(false);

    await act(async () => { finishAudit(); });
    await waitFor(() => {
      for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    });
  });

  it('a ban writes a ban_user row with the token taken at the click, even after an account switch mid-ban', async () => {
    let release!: () => void;
    api.banPubkey.mockReturnValue(new Promise((resolve) => { release = () => resolve({ unconfirmed: null }); }));

    renderDetail();
    await banTheUser();
    await waitFor(() => expect(api.banPubkey).toHaveBeenCalled());
    session.token = 'other-account-token';
    await act(async () => { release(); });

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledWith({
      targetType: 'pubkey',
      targetId: REPORTED_PUBKEY,
      action: 'ban_user',
      reason: 'Banned from event viewer',
    }));
    expect(tokensFor(moderatorApi, 'logDecision')).toEqual([MOD_TOKEN]);
  });

  it('a ban that fails writes no row', async () => {
    api.banPubkey.mockRejectedValue(new Error('relay refused'));

    renderDetail();
    await banTheUser();

    await waitFor(() => expect(toast).toHaveBeenCalledWith(banFailureToast(new Error('relay refused'))));
    expect(api.logDecision).not.toHaveBeenCalled();
  });

  it('a ban whose audit write fails still stands, with the note on every toast', async () => {
    api.logDecision.mockRejectedValue(new Error('D1 unavailable'));

    renderDetail();
    await banTheUser();

    await waitFor(() => expect(screen.getByText('User ban verified - pubkey is in banned list')).toBeInTheDocument());
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'User banned; audit log not recorded' }));
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Ban Verified; audit log not recorded' }));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
  });

  it('a delete writes a delete_event row with the token taken at the click, even after an account switch mid-delete', async () => {
    let release!: () => void;
    api.deleteEvent.mockReturnValue(new Promise<void>((resolve) => { release = resolve; }));

    renderDetail();
    await banTheEvent();
    await waitFor(() => expect(api.deleteEvent).toHaveBeenCalled());
    session.token = 'other-account-token';
    await act(async () => { release(); });

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledWith({
      targetType: 'event',
      targetId: EVENT.id,
      action: 'delete_event',
      reason: 'Deleted from event viewer',
    }));
    expect(tokensFor(moderatorApi, 'logDecision')).toEqual([MOD_TOKEN]);
  });

  it('a delete that fails writes no row', async () => {
    api.deleteEvent.mockRejectedValue(new Error('relay refused'));

    renderDetail();
    await banTheEvent();

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Failed to delete event' })));
    expect(api.logDecision).not.toHaveBeenCalled();
  });

  it('a delete whose audit write fails still stands, with the note on every toast', async () => {
    api.logDecision.mockRejectedValue(new Error('D1 unavailable'));

    renderDetail();
    await banTheEvent();

    await waitFor(() => expect(
      screen.getByText('Event deletion verified - no longer accessible on relay'),
    ).toBeInTheDocument());
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Event deleted; audit log not recorded' }));
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Deletion Verified; audit log not recorded' }));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Failed to delete event' }));
  });
});

// #182: the report pane can still be writing an earlier row for this event (a
// recent-post delete, then its Undo). The viewer's row joins the same queue,
// so it cannot land first and leave the log's newest row out of date.
describe('EventDetail joins the event audit queue (#182)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modStatus.isUserBanned = false;
    api.deleteEvent.mockResolvedValue(undefined);
    api.restoreEvent.mockResolvedValue({ success: true, recorded: true, reconciled: true });
    api.logDecision.mockResolvedValue(undefined);
    api.verifyEventDeleted.mockResolvedValue(true);
  });

  it.each(['delete', 'restore'] as const)("writes a %s row only after the event's earlier queued row lands", async (action) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    modStatus.isEventGone = action === 'restore';
    let finishEarlier!: () => void;
    void queueEventAudit(client, api.apiUrl, EVENT.id, () => new Promise<boolean>((resolve) => {
      finishEarlier = () => resolve(true);
    }));
    renderDetail(client);

    if (action === 'delete') await banTheEvent();
    else await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /^Restore Event$/ })); });
    await waitFor(() => expect(action === 'delete' ? api.deleteEvent : api.restoreEvent).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(api.logDecision).not.toHaveBeenCalled();

    await act(async () => { finishEarlier(); });
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledWith(expect.objectContaining({
      action: action === 'delete' ? 'delete_event' : 'restore_event',
    })));
  });
});

// #182: a result here can wait on the shared queue, so it follows the same
// late-result rule as the report pane, and it reports the queue's result.
describe('EventDetail late results (#182)', () => {
  const OPEN_UNDO = { id: 'other-delete', open: true, action: {}, title: 'Event deleted', description: 'Removed.' };

  beforeEach(() => {
    vi.clearAllMocks();
    getToasts.mockReturnValue([]);
    modStatus.isUserBanned = false;
    api.deleteEvent.mockResolvedValue(undefined);
    api.restoreEvent.mockResolvedValue({ success: true, recorded: true, reconciled: true });
    api.logDecision.mockResolvedValue(undefined);
    api.verifyEventDeleted.mockResolvedValue(true);
  });

  async function run(action: 'delete' | 'restore', client?: QueryClient, onApplied?: () => void) {
    modStatus.isEventGone = action === 'restore';
    renderDetail(client);
    if (action === 'delete') await banTheEvent();
    else await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /^Restore Event$/ })); });
    if (onApplied) {
      await waitFor(() => expect(action === 'delete' ? api.deleteEvent : api.restoreEvent).toHaveBeenCalled());
      await act(async () => { onApplied(); });
    }
    await waitFor(() => expect(modStatus.recheckAfterContentAction).toHaveBeenCalled());
    if (action === 'delete') await waitFor(() => expect(api.verifyEventDeleted).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  it.each(['delete', 'restore'] as const)("a %s reports an earlier queued row's failure", async (action) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    // Still pending when this action queues its row; a settled entry is dropped.
    let failEarlier!: () => void;
    void queueEventAudit(client, api.apiUrl, EVENT.id, () => new Promise<boolean>((resolve) => {
      failEarlier = () => resolve(false);
    }));

    await run(action, client, () => failEarlier());

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: action === 'delete'
        ? 'Event deleted; earlier action not recorded in the audit log'
        : 'Event restored; earlier action not recorded in the audit log',
    }));
    // The verification toast replaces the first one, so it keeps the note.
    if (action === 'delete') {
      expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({
        title: 'Deletion Verified; earlier action not recorded in the audit log',
      }));
    }
  });

  it.each([
    ['not recorded', { success: true, recorded: false, reconciled: true }, 'Restore applied but not recorded'],
    ['uncertain', { success: true, recorded: true, reconciled: false }, 'Restore recorded; final relay state uncertain'],
  ] as const)("a restore whose result is %s still reports an earlier queued row's failure", async (_state, restored, title) => {
    api.restoreEvent.mockResolvedValue(restored);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    let failEarlier!: () => void;
    void queueEventAudit(client, api.apiUrl, EVENT.id, () => new Promise<boolean>((resolve) => {
      failEarlier = () => resolve(false);
    }));

    await run('restore', client, () => failEarlier());

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: `${title}; earlier action not recorded in the audit log`,
    }));
  });

  it("an unrecorded restore notes its own missing row too", async () => {
    api.restoreEvent.mockResolvedValue({ success: true, recorded: false, reconciled: true });
    api.logDecision.mockRejectedValue(new Error('D1 unavailable'));

    await run('restore');

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Restore applied but not recorded; audit log not recorded',
    }));
  });

  // "Repeat rather than lose": the toast that reports a failure can be
  // replaced before it is seen (one toast at a time), so the failure is still
  // passed to the next write on the post, whose result shows it again.
  it.each(['delete', 'restore'] as const)("a %s passes its audit failure to the next write on the post", async (action) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    let failRow!: () => void;
    api.logDecision.mockReturnValue(new Promise<void>((_resolve, reject) => {
      failRow = () => reject(new Error('D1 unavailable'));
    }));
    let next!: Promise<boolean>;
    let carried: boolean | undefined;

    await run(action, client, () => {
      next = queueEventAudit(client, api.apiUrl, EVENT.id, async (earlierRecorded) => {
        carried = earlierRecorded;
        return true;
      });
      failRow();
    });
    await act(async () => { await next; });

    expect(carried).toBe(false);
  });

  // The first warning can be replaced before it is seen, so a failed check
  // added to another toast repeats the audit note.
  it("a failed check keeps the delete's audit note when its first warning was replaced", async () => {
    const store = await vi.importActual<typeof import('@/hooks/useToast')>('@/hooks/useToast');
    getToasts.mockImplementation(store.getToasts);
    updateToast.mockImplementation(store.updateToast);
    toast.mockImplementation(store.toast);
    try {
      api.logDecision.mockRejectedValue(new Error('D1 unavailable'));
      let answerCheck!: (found: boolean) => void;
      api.verifyEventDeleted.mockReturnValue(new Promise<boolean>((resolve) => { answerCheck = resolve; }));
      modStatus.isEventGone = false;
      renderDetail();
      await banTheEvent();
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Event deleted; audit log not recorded' })));

      // Another post's delete toast takes the only slot before this one is seen.
      act(() => { store.toast({ title: 'Event deleted', description: 'Removed.', action: <button data-event-id={'6'.repeat(64)} /> }); });
      await act(async () => { answerCheck(false); });

      expect(store.getToasts().filter((t) => t.open)).toEqual([expect.objectContaining({
        title: 'Event deleted',
        description: 'Removed. Another post: Verification Warning; audit log not recorded. '
          + 'Event may still be accessible - check relay manually',
      })]);
    } finally {
      toast.mockReset();
      getToasts.mockReset().mockReturnValue([]);
      updateToast.mockReset();
    }
  });

  // A check that confirms the delete still repeats the audit note: the
  // first warning may already have been replaced.
  it("a confirmed check keeps the delete's audit note when its first warning was replaced", async () => {
    const store = await vi.importActual<typeof import('@/hooks/useToast')>('@/hooks/useToast');
    getToasts.mockImplementation(store.getToasts);
    updateToast.mockImplementation(store.updateToast);
    toast.mockImplementation(store.toast);
    // The store outlives each test: clear the one slot an earlier test filled.
    act(() => { store.toast({ title: 'cleared' }).dismiss(); });
    try {
      api.logDecision.mockRejectedValue(new Error('D1 unavailable'));
      let answerCheck!: (found: boolean) => void;
      api.verifyEventDeleted.mockReturnValue(new Promise<boolean>((resolve) => { answerCheck = resolve; }));
      modStatus.isEventGone = false;
      renderDetail();
      await banTheEvent();
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Event deleted; audit log not recorded' })));

      act(() => { store.toast({ title: 'Event deleted', description: 'Removed.', action: <button data-event-id={'6'.repeat(64)} /> }); });
      await act(async () => { answerCheck(true); });

      expect(store.getToasts().filter((t) => t.open)).toEqual([expect.objectContaining({
        title: 'Event deleted',
        description: 'Removed. Another post: Deletion Verified; audit log not recorded. '
          + 'Event is confirmed deleted from relay',
      })]);
    } finally {
      toast.mockReset();
      getToasts.mockReset().mockReturnValue([]);
      updateToast.mockReset();
    }
  });

  it.each(['delete', 'restore'] as const)("a %s's carried earlier failure joins another action's open toast", async (action) => {
    getToasts.mockReturnValue([OPEN_UNDO]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    let failEarlier!: () => void;
    void queueEventAudit(client, api.apiUrl, EVENT.id, () => new Promise<boolean>((resolve) => {
      failEarlier = () => resolve(false);
    }));

    await run(action, client, () => failEarlier());

    expect(toast).not.toHaveBeenCalled();
    expect(updateToast).toHaveBeenCalledWith('other-delete', {
      description: expect.stringContaining('earlier action not recorded in the audit log'),
    });
  });

  it.each(['delete', 'restore'] as const)("a plain %s result leaves another action's open toast alone", async (action) => {
    getToasts.mockReturnValue([OPEN_UNDO]);

    await run(action);

    expect(toast).not.toHaveBeenCalled();
    expect(updateToast).not.toHaveBeenCalled();
  });

  it.each([
    ['delete', 'its audit row fails', () => api.logDecision.mockRejectedValue(new Error('D1 unavailable')), 'Event deleted; audit log not recorded.'],
    ['delete', 'the relay may still serve it', () => api.verifyEventDeleted.mockResolvedValue(false), 'Verification Warning.'],
    ['restore', 'its audit row fails', () => api.logDecision.mockRejectedValue(new Error('D1 unavailable')), 'Event restored; audit log not recorded.'],
    ['restore', 'it is not recorded', () => api.restoreEvent.mockResolvedValue({ success: true, recorded: false, reconciled: true }), 'Restore applied but not recorded.'],
    ['restore', 'its relay state is uncertain', () => api.restoreEvent.mockResolvedValue({ success: true, recorded: true, reconciled: false }), 'Restore recorded; final relay state uncertain.'],
  ] as const)("a %s warning (%s) joins another action's open toast", async (action, _cause, arrange, note) => {
    getToasts.mockReturnValue([OPEN_UNDO]);
    arrange();

    await run(action);

    expect(toast).not.toHaveBeenCalled();
    expect(updateToast).toHaveBeenCalledWith('other-delete', {
      description: expect.stringContaining(`Removed. Another post: ${note}`),
    });
    // Nothing follows up a "Verifying..." added to another toast.
    expect(JSON.stringify(updateToast.mock.calls)).not.toContain('Verifying');
  });

  it.each([
    ['delete', 'its audit row fails', () => api.logDecision.mockRejectedValue(new Error('D1 unavailable'))],
    ['delete', 'the relay may still serve it', () => api.verifyEventDeleted.mockResolvedValue(false)],
    ['restore', 'its audit row fails', () => api.logDecision.mockRejectedValue(new Error('D1 unavailable'))],
  ] as const)("a %s warning (%s) joins the same post's open toast without the other-post note", async (action, _cause, arrange) => {
    getToasts.mockReturnValue([{ ...OPEN_UNDO, action: <button data-event-id={EVENT.id} /> }]);
    arrange();

    await run(action);

    expect(updateToast).toHaveBeenCalled();
    for (const [, props] of updateToast.mock.calls) expect(props.description).toMatch(/^Removed\. (?!Another post)/);
  });
});

// A ban or unban ends in the check that treats the account status from before
// it as unconfirmed until it answers; a plain Re-check would keep the
// pre-action status on screen as confirmed while the live check runs. A delete
// or restore refreshes the event-ban list and keeps the confirmed account status.
describe('EventDetail check after each action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modStatus.isEventGone = false;
    api.banPubkey.mockResolvedValue(undefined);
    api.deleteEvent.mockResolvedValue(undefined);
    api.unbanPubkey.mockResolvedValue(undefined);
    api.restoreEvent.mockResolvedValue({ success: true, recorded: true, reconciled: true });
    api.logDecision.mockResolvedValue(undefined);
    api.verifyPubkeyBanned.mockResolvedValue(true);
    api.verifyPubkeyUnbanned.mockResolvedValue(true);
    api.verifyEventDeleted.mockResolvedValue(true);
  });

  async function expectAfterActionCheck() {
    await waitFor(() => expect(modStatus.recheckAfterAction).toHaveBeenCalledTimes(1));
    expect(modStatus.recheck).not.toHaveBeenCalled();
  }

  async function expectContentActionCheck() {
    await waitFor(() => expect(modStatus.recheckAfterContentAction).toHaveBeenCalledTimes(1));
    expect(modStatus.recheck).not.toHaveBeenCalled();
    expect(modStatus.recheckAfterAction).not.toHaveBeenCalled();
  }

  it('after a ban', async () => {
    modStatus.isUserBanned = false;
    renderDetail();
    await banTheUser();
    await expectAfterActionCheck();
  });

  it('after an unban', async () => {
    modStatus.isUserBanned = true;
    renderDetail();
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: /^Unban User$/ }));
    });
    await expectAfterActionCheck();
  });

  it('after a delete', async () => {
    modStatus.isUserBanned = false;
    renderDetail();
    await banTheEvent();
    await expectContentActionCheck();
  });

  it('after a restore', async () => {
    modStatus.isUserBanned = false;
    modStatus.isEventGone = true;
    renderDetail();
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: /^Restore Event$/ }));
    });
    await expectContentActionCheck();
  });
});
