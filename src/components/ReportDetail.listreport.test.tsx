// ABOUTME: Pins how a report against a Divine list reads to a moderator: the
// ABOUTME: heading names the list type and a card shows its title and description.

import { render, screen, within, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReportDetail } from './ReportDetail';
import type { NostrEvent } from '@nostrify/nostrify';
import type { ModerationStatus } from '@/hooks/useModerationStatus';
import { moderationStatusMock } from '@/test/moderationStatusMock';

const REPORTED_PUBKEY = 'd'.repeat(64);
const MOD_PUBKEY = 'e'.repeat(64);
const LIST_EVENT_ID = 'c'.repeat(64);
const LIST_EVENT = vi.hoisted(() => ({
  value: {
    id: 'c'.repeat(64),
    pubkey: 'd'.repeat(64),
    created_at: 1751000000,
    kind: 30005,
    tags: [['d', 'faves'], ['title', 'Best skate clips'], ['description', 'Only the good ones']],
    content: '',
    sig: 'b'.repeat(128),
  } as NostrEvent,
}));

// Set in beforeEach; tests change single fields.
const status = vi.hoisted(() => ({ value: {} as ModerationStatus }));

// The account-type label has its own tests; here it would need the account-status query.
vi.mock('@/components/AccountTypeBadge', () => ({ AccountTypeLabel: () => null }));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@/hooks/useAdminApi', () => ({
  useAdminApi: () => ({
    deleteEvent: vi.fn(),
    restoreEvent: vi.fn(),
    markAsReviewed: vi.fn(),
    logDecision: vi.fn(),
    deleteDecisions: vi.fn(),
  }),
}));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { pubkey: MOD_PUBKEY }, getModeratorToken: () => 'moderator-login-token' }),
}));
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ config: { relayUrl: 'wss://relay.example' } }),
}));
// The decision log the reported list's id returns. Empty by default.
const decisionRows = vi.hoisted(() => ({
  value: [] as { id: number; action: string; reason: string | null; created_at: string }[],
  handling: false,
}));
vi.mock('@/hooks/useDecisionLog', () => ({
  useDecisionLog: (targetId: string | null) => {
    const decisions = targetId === LIST_EVENT_ID ? decisionRows.value : [];
    const hasHandlingDecisions = targetId === LIST_EVENT_ID && decisionRows.handling;
    return {
      decisions,
      hasDecisions: decisions.length > 0,
      hasHandlingDecisions,
      latestHandlingDecision: hasHandlingDecisions
        ? decisions.find(row => !row.action.startsWith('auto_hide_'))
        : undefined,
      isPendingReview: false,
      isDeleted: false,
      isAutoHidden: false,
      isAutoHideRestored: false,
      refetch: vi.fn(),
    };
  },
}));
vi.mock('@/hooks/useModerationStatus', () => ({
  useModerationStatus: () => status.value,
}));
vi.mock('@/hooks/useBannedEvent', () => ({ useBannedEvent: () => ({ data: null, isLoading: false }) }));
vi.mock('@/hooks/useUserSummary', () => ({ useUserSummary: () => ({ data: null, isLoading: false }) }));
const panelProps = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));
vi.mock('@/components/SeriesPanel', async (orig) => {
  const real = await orig<typeof import('@/components/SeriesPanel')>();
  return {
    SeriesPanel: (props: React.ComponentProps<typeof real.SeriesPanel>) => {
      panelProps.calls.push(props as unknown as Record<string, unknown>);
      return <real.SeriesPanel {...props} />;
    },
  };
});
const seriesRead = vi.hoisted(() => ({ value: { status: 'error' } as { status: string } }));
vi.mock('@/hooks/useSeries', () => ({ useSeries: () => seriesRead.value }));
vi.mock('@/hooks/useRelayBanLists', async (orig) => ({
  ...(await orig<typeof import('@/hooks/useRelayBanLists')>()),
  useBannedEvents: () => ({ isError: false, data: [] }),
}));
vi.mock('@/hooks/useMediaStatus', () => ({ useMediaStatus: () => ({ results: [] }) }));

const reportTarget = vi.hoisted(() => ({
  value: { type: 'event', value: 'c'.repeat(64) } as { type: string; value: string },
}));
vi.mock('@/hooks/useReportContext', () => ({
  useReportContext: () => ({
    target: reportTarget.value,
    thread: { event: LIST_EVENT.value, ancestors: [], replies: [] },
    threadLoading: false,
    reportedUser: { profile: undefined, pubkey: REPORTED_PUBKEY, isFunnelcakeUser: false },
    userStats: undefined,
    isLoading: false,
    error: null,
    relayHint: undefined,
    reportTags: REPORT.tags,
  }),
}));

vi.mock('@/components/ThreadContext', () => ({ ThreadContext: () => null }));
vi.mock('@/components/UserProfileCard', () => ({ UserProfileCard: () => null }));
vi.mock('@/components/AISummary', () => ({ AISummary: () => null }));
vi.mock('@/components/HiveAIReport', () => ({ HiveAIReport: () => null }));
vi.mock('@/components/AIDetectionReport', () => ({ AIDetectionReport: () => null }));
vi.mock('@/components/MediaPreview', () => ({ MediaPreview: () => null }));
vi.mock('@/components/ThreadModal', () => ({ ThreadModal: () => null }));
vi.mock('@/components/EventActions', () => ({ EventActions: () => null }));
vi.mock('@/components/UserActions', () => ({ UserActions: () => null }));
vi.mock('@/components/BulkDeleteByKind', () => ({ BulkDeleteByKind: () => null }));
vi.mock('@/components/ReporterCard', () => ({ ReporterInline: () => null }));
vi.mock('@/components/UserIdentifier', () => ({ UserIdentifier: () => null }));

const REPORT: NostrEvent = {
  id: 'f'.repeat(64),
  pubkey: 'a'.repeat(64),
  created_at: 1751000000,
  kind: 1984,
  tags: [['e', LIST_EVENT_ID], ['p', REPORTED_PUBKEY], ['a', `30005:${REPORTED_PUBKEY}:faves`]],
  content: 'harassment',
  sig: 'b'.repeat(128),
};

function renderDetail(
  groupTarget?: React.ComponentProps<typeof ReportDetail>['groupTarget'],
  extra: Partial<React.ComponentProps<typeof ReportDetail>> = {},
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <ReportDetail report={REPORT} groupTarget={groupTarget} {...extra} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('ReportDetail for a reported list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    status.value = moderationStatusMock({ isUserBanned: false, isEventGone: false });
    decisionRows.value = [];
    decisionRows.handling = false;
    panelProps.calls = [];
  });

  it("names the moderator's action, not a list report's skip logged after it", () => {
    decisionRows.value = [
      {
        id: 2,
        action: 'auto_hide_skipped',
        reason: 'NS-harassment: list report, human review',
        created_at: '2026-10-08T13:00:00Z',
      },
      { id: 1, action: 'mark_ok', reason: null, created_at: '2026-10-08T12:00:00Z' },
    ];
    decisionRows.handling = true;

    renderDetail();

    expect(screen.getByText(/Last action: mark ok/)).toBeInTheDocument();
  });

  describe('after its auto-hide was skipped', () => {
    beforeEach(() => {
      decisionRows.value = [{
        id: 1,
        action: 'auto_hide_skipped',
        reason: 'NS-harassment: list report, human review',
        created_at: '2026-10-08T12:00:00Z',
      }];
      decisionRows.handling = false;
    });

    it('does not present the report as already handled', () => {
      renderDetail();

      expect(screen.queryByText(/Already Handled/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Last action:/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Reopen' })).not.toBeInTheDocument();
    });

    it('still shows the skip in the decision history', () => {
      renderDetail();

      expect(screen.getByText(/Decision History/)).toBeInTheDocument();
      expect(screen.getByText('auto hide skipped')).toBeInTheDocument();
    });
  });

  it('names the list type in the reported-content heading', () => {
    renderDetail();

    expect(screen.getByText('Reported Video List')).toBeInTheDocument();
  });

  it("shows the list's title and description", () => {
    renderDetail();

    // The raw tags also list the title, so look inside the list card itself.
    const card = within(screen.getByRole('region', { name: 'Reported list' }));
    expect(card.getByText('Best skate clips')).toBeInTheDocument();
    expect(card.getByText('Only the good ones')).toBeInTheDocument();
  });

  it('a people list keeps the list card', () => {
    // Fails if a people list (30000) renders the series panel.
    const original = LIST_EVENT.value;
    LIST_EVENT.value = { ...original, kind: 30000, tags: [['d', 'crew'], ['title', 'Crew'], ['p', '1'.repeat(64)]] };
    try {
      renderDetail();
      const card = within(screen.getByRole('region', { name: 'Reported list' }));
      expect(card.getByText('1 person')).toBeInTheDocument();
      expect(screen.queryByText(/the newest version couldn't be read/)).not.toBeInTheDocument();
    } finally {
      LIST_EVENT.value = original;
    }
  });

  it('renders the series panel for a video list and hands it the list address and completion callback', () => {
    // Fails if 30005 renders ReportedListCard, or ReportDetail stops passing seriesAddress / onActionComplete.
    const address = `30005:${REPORTED_PUBKEY}:faves`;
    renderDetail({ type: 'address', value: address });
    const props = panelProps.calls.at(-1)!;
    expect(props.seriesAddress).toBe(address);
    expect(typeof props.onActionComplete).toBe('function');
    expect(props.list).toEqual({ kind: 30005, pubkey: REPORTED_PUBKEY, d: 'faves' });
    expect((props.reportedVersion as NostrEvent).id).toBe(LIST_EVENT_ID);
    expect(screen.getByText(/the newest version couldn't be read/)).toBeInTheDocument();
  });

  it('a people list does not render the series panel', () => {
    const original = LIST_EVENT.value;
    LIST_EVENT.value = { ...original, kind: 30000, tags: [['d', 'crew']] };
    try {
      renderDetail();
      expect(panelProps.calls).toEqual([]);
    } finally {
      LIST_EVENT.value = original;
    }
  });

  describe('episode banner', () => {
    const SERIES_ADDRESS = `30005:${REPORTED_PUBKEY}:show`;
    const withVideo = (tags: string[][]) => {
      LIST_EVENT.value = { ...LIST_EVENT.value, kind: 34236, tags };
    };
    let original: NostrEvent;
    beforeEach(() => {
      original = LIST_EVENT.value;
      seriesRead.value = { status: 'error' };
    });
    afterEach(() => {
      LIST_EVENT.value = original;
    });

    it('shows no banner for a video with no series marker', () => {
      // Fails if the banner renders on every video.
      withVideo([['d', 'vid-1']]);
      renderDetail();
      expect(screen.queryByText(/episode of/i)).not.toBeInTheDocument();
    });

    it('shows the banner for a video marked as an episode', () => {
      withVideo([['d', 'vid-1'], ['a', SERIES_ADDRESS, '', 'series']]);
      renderDetail();
      expect(screen.getByText(/episode of a series that couldn't be found/)).toBeInTheDocument();
    });

    it("opens the series' queue item through the queue's map", () => {
      // Fails if ReportDetail drops seriesItems / onOpenReport or looks the item up by another key.
      withVideo([['d', 'vid-1'], ['a', SERIES_ADDRESS, '', 'series']]);
      seriesRead.value = {
        status: 'ready', items: [], moreCount: 0,
        version: { id: 'e'.repeat(64), pubkey: REPORTED_PUBKEY, created_at: 2, kind: 30005, content: '', sig: 'b'.repeat(128), tags: [['d', 'show'], ['title', 'My Show'], ['series', 'true']] },
      } as unknown as { status: string };
      const queueItem = { ...REPORT, id: '7'.repeat(64) };
      const onOpenReport = vi.fn();
      renderDetail(undefined, { seriesItems: new Map([[SERIES_ADDRESS, queueItem]]), onOpenReport });
      fireEvent.click(screen.getByRole('button', { name: 'Open series item' }));
      expect(onOpenReport).toHaveBeenCalledWith(queueItem);
    });

    it("hands the banner's inline panel the pane's refresh after an action", () => {
      // Fails if ReportDetail mounts the banner without onActionComplete: the
      // inline panel's ban list and media status would stay stale after an action.
      withVideo([['d', 'vid-1'], ['a', SERIES_ADDRESS, '', 'series']]);
      seriesRead.value = {
        status: 'ready', items: [], moreCount: 0,
        version: { id: 'e'.repeat(64), pubkey: REPORTED_PUBKEY, created_at: 2, kind: 30005, content: '', sig: 'b'.repeat(128), tags: [['d', 'show'], ['title', 'My Show'], ['series', 'true']] },
      } as unknown as { status: string };
      const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
      try {
        renderDetail();
        fireEvent.click(screen.getByRole('button', { name: /Show episodes/ }));
        const onActionComplete = panelProps.calls.at(-1)!.onActionComplete as () => void;
        invalidate.mockClear();
        onActionComplete();
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['media-status'] });
      } finally {
        invalidate.mockRestore();
      }
    });
  });
});
