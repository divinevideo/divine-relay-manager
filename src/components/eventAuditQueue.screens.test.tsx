// ABOUTME: Drives two real screens that write audit rows for the same post through one queue.
// ABOUTME: Fails if the report pane and the event viewer key the shared queue differently.

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { TooltipProvider } from '@/components/ui/tooltip';
import { withAsModerator } from '@/test/adminApiMock';
import { getToasts } from '@/hooks/useToast';
import { ReportDetail } from './ReportDetail';
import { EventDetail } from './EventDetail';

// The two screens key the queue on different reads of the environment: the
// report pane on the app config's apiUrl, the event viewer on useAdminApi's.
// The real useAdminApi takes its apiUrl from that same config, so both mocks
// below hand back one value, as the app does.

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

const api = vi.hoisted(() => ({
  deleteEvent: vi.fn(),
  verifyEventDeleted: vi.fn(),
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
    onDeleteEvent ? <button onClick={() => onDeleteEvent('c'.repeat(64))}>Delete recent post</button> : null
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
vi.mock('@/components/EventActions', () => ({ EventActions: () => null }));
vi.mock('@/components/UserActions', () => ({ UserActions: () => null }));
vi.mock('@/components/BulkDeleteByKind', () => ({ BulkDeleteByKind: () => null }));
vi.mock('@/components/ReporterCard', () => ({ ReporterInline: () => null, ReporterList: () => null }));
vi.mock('@/components/UserIdentifier', () => ({ UserIdentifier: () => null }));

function renderBoth() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ReportDetail report={REPORT} authorBanned={false} />
        <EventDetail event={POST} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

async function deleteFromEventViewer() {
  fireEvent.click(await screen.findByRole('button', { name: /^Ban Event$/ }));
  const buttons = await screen.findAllByRole('button', { name: /^Ban Event$/ });
  await act(async () => { fireEvent.click(buttons[buttons.length - 1]); });
}

describe('the report pane and the event viewer share one audit queue per post (#182)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.logDecision.mockReset();
  });

  // The report pane's Undo toast names its post, so a warning about the same
  // post joins it without saying it is about another post.
  it("an event viewer warning about the report pane's post joins its toast as the same post", async () => {
    api.deleteEvent.mockResolvedValue(undefined);
    api.verifyEventDeleted.mockResolvedValue(true);
    api.logDecision.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('D1 unavailable'));
    renderBoth();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    await deleteFromEventViewer();
    await waitFor(() => expect(api.verifyEventDeleted).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // The confirmed check repeats the note, since the first may have been
    // replaced before it was seen: a repeat, never a loss.
    expect(getToasts().filter((t) => t.open)).toEqual([expect.objectContaining({
      title: 'Event deleted',
      description: 'The event has been removed from the relay. Event deleted; audit log not recorded. '
        + 'Deletion Verified; audit log not recorded. Event is confirmed deleted from relay',
    })]);
  });

  it("the event viewer's row for a post waits for the report pane's earlier row", async () => {
    api.deleteEvent.mockResolvedValue(undefined);
    api.verifyEventDeleted.mockResolvedValue(true);
    let finishPaneRow!: () => void;
    api.logDecision
      .mockReturnValueOnce(new Promise<void>((resolve) => { finishPaneRow = resolve; }))
      .mockResolvedValue(undefined);
    renderBoth();

    // The report pane deletes the post; its row is still being written.
    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));

    // The event viewer deletes the same post.
    await deleteFromEventViewer();
    await waitFor(() => expect(api.deleteEvent).toHaveBeenCalledTimes(2));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(api.logDecision).toHaveBeenCalledTimes(1);

    await act(async () => { finishPaneRow(); });
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    expect(api.logDecision.mock.calls.map(([row]) => row.reason)).toEqual([
      'Deleted from report review',
      'Deleted from event viewer',
    ]);
  });
});
