// ABOUTME: Drives the report pane's own delete and Undo with its real action bar on one post.
// ABOUTME: A missing row, a late failure or a restore's relay state must not be lost.

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { TooltipProvider } from '@/components/ui/tooltip';
import { withAsModerator } from '@/test/adminApiMock';
import { getToasts } from '@/hooks/useToast';
import { ReportDetail } from './ReportDetail';

// The report pane keys the queue on the app config's apiUrl and its action bar
// (EventActions) on useAdminApi's. The real useAdminApi takes its apiUrl from
// that same config, so both mocks below hand back one value, as the app does.

const POST: NostrEvent = {
  id: 'c'.repeat(64),
  pubkey: 'd'.repeat(64),
  created_at: 1751000100,
  kind: 1,
  tags: [],
  content: 'reported content',
  sig: 'c'.repeat(128),
};
const REPORT: NostrEvent = {
  id: 'f'.repeat(64),
  pubkey: 'a'.repeat(64),
  created_at: 1751000000,
  kind: 1984,
  tags: [['e', POST.id], ['p', POST.pubkey]],
  content: 'spam',
  sig: 'b'.repeat(128),
};

// Inside a list's report item: the version the panel shows names the post, so
// the post's delete and its Undo are also recorded on the list's address.
const LIST_ADDR = `30005:${'d'.repeat(64)}:faves`;
const list = vi.hoisted(() => ({
  version: {
    id: '9'.repeat(64),
    pubkey: 'd'.repeat(64),
    created_at: 1751000200,
    kind: 30005,
    tags: [['d', 'faves'], ['e', 'c'.repeat(64)]],
    content: '',
    sig: '9'.repeat(128),
  },
}));
vi.mock('@/components/SeriesPanel', async () => {
  const { useEffect } = await import('react');
  return {
    SeriesPanel: ({ onShownVersion }: { onShownVersion?: (version: NostrEvent | null) => void }) => {
      useEffect(() => { onShownVersion?.(list.version as NostrEvent); }, [onShownVersion]);
      return null;
    },
  };
});

const api = vi.hoisted(() => ({
  deleteEvent: vi.fn(),
  hideEvent: vi.fn(),
  restoreEvent: vi.fn(),
  logDecision: vi.fn(),
  apiUrl: 'https://api.example.test',
}));
const moderatorApi = withAsModerator(api);

vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => moderatorApi }));
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ config: { relayUrl: 'wss://relay.example', apiUrl: 'https://api.example.test' } }),
}));
// The real toast store: one screen's late result meets the other's open toast.
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { pubkey: 'e'.repeat(64) }, getModeratorToken: () => 'moderator-login-token' }),
}));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@/hooks/useModerationStatus', async () => {
  const { moderationStatusMock } = await import('@/test/moderationStatusMock');
  return { useModerationStatus: () => moderationStatusMock() };
});

// Report pane reads.
vi.mock('@/hooks/useDecisionLog', () => ({
  useDecisionLog: () => ({
    hasDecisions: false,
    hasHandlingDecisions: false,
    isPendingReview: false,
    isDeleted: false,
    isAutoHidden: false,
    isAutoHideRestored: false,
    isAutoHideRestoreFailed: false,
    decisions: [],
    refetch: vi.fn(),
  }),
}));
vi.mock('@/hooks/useBannedEvent', () => ({ useBannedEvent: () => ({ data: null, isLoading: false }) }));
vi.mock('@/hooks/useUserSummary', () => ({ useUserSummary: () => ({ data: null, isLoading: false }) }));
vi.mock('@/hooks/useMediaStatus', () => ({ useMediaStatus: () => ({ results: [] }) }));
vi.mock('@/hooks/useReportContext', () => ({
  useReportContext: () => ({
    target: { type: 'event', value: 'c'.repeat(64) },
    thread: { event: undefined, ancestors: [], replies: [] },
    threadLoading: false,
    accountCheck: 'confirmed',
    reportedUser: { profile: undefined, pubkey: 'd'.repeat(64), isFunnelcakeUser: false },
    userStats: undefined,
    isLoading: false,
    error: null,
    relayHint: undefined,
    reportTags: [],
  }),
}));
// The report pane's writer: deleting the post from the reported user's card.
vi.mock('@/components/UserProfileCard', () => ({
  UserProfileCard: ({ onDeleteEvent }: { onDeleteEvent?: (eventId: string) => void }) => (
    onDeleteEvent ? (
      <>
        <button onClick={() => onDeleteEvent('c'.repeat(64))}>Delete recent post</button>
        <button onClick={() => onDeleteEvent('e'.repeat(64))}>Delete other recent post</button>
      </>
    ) : null
  ),
}));

// Event viewer reads.
vi.mock('@/hooks/useNostr', () => ({ useNostr: () => ({ nostr: { query: vi.fn().mockResolvedValue([]) } }) }));
vi.mock('@/hooks/useAuthor', () => ({ useAuthor: () => ({ data: undefined, isLoading: false }) }));
vi.mock('@/hooks/useUserStats', () => ({ useUserStats: () => ({ data: undefined, isLoading: false }) }));
vi.mock('@/hooks/useAgeReviewGuardRedirect', () => ({
  useAgeReviewGuardRedirect: () => ({ redirectIfGuarded: () => false }),
}));

// Heavy children of either screen, irrelevant to the queue.
vi.mock('@/components/AccountTypeBadge', () => ({ AccountTypeLabel: () => null }));
vi.mock('@/components/ThreadContext', () => ({ ThreadContext: () => null }));
vi.mock('@/components/AISummary', () => ({ AISummary: () => null }));
vi.mock('@/components/HiveAIReport', () => ({ HiveAIReport: () => null }));
vi.mock('@/components/AIDetectionReport', () => ({ AIDetectionReport: () => null }));
vi.mock('@/components/SceneClassification', () => ({ SceneClassification: () => null }));
vi.mock('@/components/TranscriptAnalysis', () => ({ TranscriptAnalysis: () => null }));
vi.mock('@/components/MediaPreview', () => ({ MediaPreview: () => null }));
vi.mock('@/components/ThreadModal', () => ({ ThreadModal: () => null }));
vi.mock('@/components/UserActions', () => ({ UserActions: () => null }));
vi.mock('@/components/BulkDeleteByKind', () => ({ BulkDeleteByKind: () => null }));
vi.mock('@/components/ReporterCard', () => ({ ReporterInline: () => null, ReporterList: () => null }));
vi.mock('@/components/UserIdentifier', () => ({ UserIdentifier: () => null }));

function renderPane(props: Partial<React.ComponentProps<typeof ReportDetail>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ReportDetail report={REPORT} authorBanned={false} {...props} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const openToasts = () => getToasts().filter((t) => t.open);
const shownText = () => openToasts().map((t) => `${String(t.title)} ${String(t.description ?? '')}`).join(' | ');
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function banFromActionBar() {
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /^Ban Event$/ })); });
  await waitFor(() => expect(api.hideEvent).toHaveBeenCalled());
}

describe("the report pane's delete and Undo meet its action bar on one post (#182)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.logDecision.mockReset();
    api.deleteEvent.mockResolvedValue(undefined);
    api.hideEvent.mockResolvedValue({ success: true, recorded: true });
  });

  it("reports the pane delete's missing row once the action bar's row, queued behind it, lands", async () => {
    let failDeleteRow!: () => void;
    api.logDecision
      .mockReturnValueOnce(new Promise<void>((_resolve, reject) => { failDeleteRow = () => reject(new Error('D1 unavailable')); }))
      .mockResolvedValue(undefined);
    renderPane();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    await banFromActionBar();
    await settle();
    // The ban's row waits for the delete's.
    expect(api.logDecision).toHaveBeenCalledTimes(1);

    await act(async () => { failDeleteRow(); });
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await settle();

    expect(shownText()).toMatch(/earlier action not recorded in the audit log/i);
  });

  it("adds the action bar's late audit failure to the pane's open Undo toast rather than replacing it", async () => {
    let failBanRow!: () => void;
    api.logDecision
      .mockReturnValueOnce(new Promise<void>((_resolve, reject) => { failBanRow = () => reject(new Error('D1 unavailable')); }))
      .mockResolvedValue(undefined);
    renderPane();

    await banFromActionBar();
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(api.deleteEvent).toHaveBeenCalled());
    await settle();

    await act(async () => { failBanRow(); });
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await settle();

    const open = openToasts();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ title: 'Event deleted' });
    expect(open[0].action).toBeTruthy();
    expect(String(open[0].description)).toMatch(/Action applied; audit log not recorded/);
  });

  it("keeps an Undo's uncertain relay state when the action bar's row queues behind it", async () => {
    api.restoreEvent.mockResolvedValue({ success: true, recorded: true, reconciled: false });
    let finishUndoRow!: () => void;
    api.logDecision
      .mockResolvedValueOnce(undefined) // the delete's row
      .mockReturnValueOnce(new Promise<void>((resolve) => { finishUndoRow = resolve; })) // the Undo's row
      .mockResolvedValue(undefined);
    renderPane();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    await settle();
    const undo = openToasts().find((t) => t.title === 'Event deleted')!.action as unknown as React.ReactElement<{ onClick: () => Promise<void> }>;
    // Started inside an act() that returns at once; awaited in a later one.
    let undone!: Promise<void>;
    await act(async () => { undone = undo.props.onClick(); });
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await banFromActionBar();

    await act(async () => { finishUndoRow(); await undone; });
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(3));
    await settle();

    expect(shownText()).toMatch(/Restore recorded; final relay state uncertain/);
  });

  it("keeps a superseded Undo's unmarked list item when its address write fails", async () => {
    api.restoreEvent.mockResolvedValue({ success: true, recorded: true, reconciled: true });
    let finishUndoRow!: () => void;
    api.logDecision.mockImplementation((row: { targetType: string; action: string }) => {
      if (row.action !== 'restore_event') return Promise.resolve();
      if (row.targetType === 'address') return Promise.reject(new Error('address down'));
      return new Promise<void>((resolve) => { finishUndoRow = resolve; });
    });
    renderPane({ groupTarget: { type: 'address', value: LIST_ADDR } });
    // The panel reports the version it shows after the first render.
    await settle();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    // The delete's event row, then its address row.
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await settle();
    const undo = openToasts().find((t) => t.title === 'Event deleted')!.action as unknown as React.ReactElement<{ onClick: () => Promise<void> }>;
    // Started inside an act() that returns at once; awaited in a later one.
    let undone!: Promise<void>;
    await act(async () => { undone = undo.props.onClick(); });
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledWith(expect.objectContaining({ targetType: 'event', action: 'restore_event' })));
    // A newer action on the post queues behind the Undo's row.
    fireEvent.click(screen.getByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(api.deleteEvent).toHaveBeenCalledTimes(2));

    await act(async () => { finishUndoRow(); await undone; });
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledWith(expect.objectContaining({ targetType: 'address', action: 'restore_event' })));
    await settle();

    expect(shownText()).toMatch(/the list's report item was not marked handled/);
  });

  it("waits for an open warning without an Undo before showing a recent-post delete's late audit failure", async () => {
    let failDeleteRow!: () => void;
    api.hideEvent.mockResolvedValueOnce({ success: true, recorded: false });
    api.logDecision
      .mockReturnValueOnce(new Promise<void>((_resolve, reject) => { failDeleteRow = () => reject(new Error('D1 unavailable')); }))
      .mockResolvedValue(undefined);
    renderPane();

    // Delete another recent post (not the reported one) so Ban Event on the
    // reported post does not supersede its queue entry.
    fireEvent.click(await screen.findByRole('button', { name: 'Delete other recent post' }));
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));

    // Ban Event shows a red warning toast without an action, replacing the delete toast.
    await banFromActionBar();
    await settle();
    expect(shownText()).toMatch(/Event banned; review state not recorded/);

    // The delete's late audit failure must not replace that open red warning.
    await act(async () => { failDeleteRow(); });
    await settle();
    expect(shownText()).toMatch(/Event banned; review state not recorded/);
    expect(shownText()).not.toMatch(/Action applied; audit log not recorded/);

    // Once the warning closes, the deferred audit failure appears.
    await act(async () => { openToasts()[0].onOpenChange?.(false); });
    await settle();
    expect(shownText()).toMatch(/Action applied; audit log not recorded/);
  });
});
