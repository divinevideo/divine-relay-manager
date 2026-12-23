// ABOUTME: Pins what a moderator's action inside a list's report item records: the version's
// ABOUTME: own decision, and the list's address, which is what the queue groups by.

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { startTransition, Suspense, useLayoutEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReportDetail } from './ReportDetail';
import type { NostrEvent } from '@nostrify/nostrify';
import { nip19 } from 'nostr-tools';
import { moderationStatusMock } from '@/test/moderationStatusMock';
import { withAsModerator } from '@/test/adminApiMock';
import { isHumanHandling, VERSION_DECISIONS_COUNT_BEFORE } from '../../shared/handling';

const REPORTED_PUBKEY = 'd'.repeat(64);
const MOD_PUBKEY = 'e'.repeat(64);
const VERSION_ID = 'c'.repeat(64);
const ADDR = `30005:${REPORTED_PUBKEY}:faves`;

const api = vi.hoisted(() => ({
  deleteEvent: vi.fn(),
  restoreEvent: vi.fn(),
  markAsReviewed: vi.fn(),
  logDecision: vi.fn(),
  deleteDecisions: vi.fn(),
  getDecisions: vi.fn(),
  confirmAutoHide: vi.fn(),
}));
const toast = vi.hoisted(() => vi.fn());
const seen = vi.hoisted(() => ({
  eventActions: [] as Record<string, unknown>[],
  userActions: [] as Record<string, unknown>[],
  bulkDelete: [] as Record<string, unknown>[],
  profileCard: [] as Record<string, unknown>[],
  threadModalOpen: [] as string[],
}));

vi.mock('@/components/AccountTypeBadge', () => ({ AccountTypeLabel: () => null }));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => withAsModerator(api) }));
// What the toast store reports on screen; empty unless a test puts a toast there.
const toastsOnScreen = vi.hoisted(() => ({ value: [] as Array<{ id: string; open: boolean }> }));
// Warnings waiting for the open toast to close (whenNoToastOpen); a test runs them.
const waitingForToasts = vi.hoisted(() => ({ value: [] as Array<() => void> }));
vi.mock('@/hooks/useToast', () => ({
  useToast: () => ({ toast }),
  getToasts: () => toastsOnScreen.value,
  whenNoToastOpen: (run: () => void) => {
    if (toastsOnScreen.value.some((t) => t.open)) waitingForToasts.value.push(run);
    else run();
  },
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { pubkey: MOD_PUBKEY }, getModeratorToken: () => 'moderator-login-token' }),
}));
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ config: { relayUrl: 'wss://relay.example' } }),
}));
const eventGone = vi.hoisted(() => ({ value: false }));
// The live check's answer for the pane's account (not the list owner's ban,
// which the queue hands over as authorBanned).
const userBanned = vi.hoisted(() => ({ value: false }));
vi.mock('@/hooks/useModerationStatus', () => ({
  useModerationStatus: () => moderationStatusMock({ isUserBanned: userBanned.value, isEventGone: eventGone.value }),
}));
vi.mock('@/hooks/useBannedEvent', () => ({ useBannedEvent: () => ({ data: null, isLoading: false }) }));
vi.mock('@/hooks/useUserSummary', () => ({ useUserSummary: () => ({ data: null, isLoading: false }) }));
const seriesRead = vi.hoisted(() => ({ value: { status: 'error' } as Record<string, unknown> }));
vi.mock('@/hooks/useSeries', () => ({ useSeries: () => seriesRead.value }));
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
vi.mock('@/hooks/useRelayBanLists', async (orig) => ({
  ...(await orig<typeof import('@/hooks/useRelayBanLists')>()),
  useBannedEvents: () => ({ isError: false, data: [] }),
}));
vi.mock('@/hooks/useMediaStatus', () => ({ useMediaStatus: () => ({ results: [] }) }));

const LIST_EVENT: NostrEvent = {
  id: VERSION_ID,
  pubkey: REPORTED_PUBKEY,
  created_at: 1751000000,
  kind: 30005,
  // The profile card's "Delete recent post" deletes POST_ID, one of this
  // plain list's entries (an e ref), so it counts for the list's item.
  tags: [['d', 'faves'], ['title', 'Best clips'], ['e', '7'.repeat(64)]],
  content: '',
  sig: 'b'.repeat(128),
};
const REPORT: NostrEvent = {
  id: 'f'.repeat(64),
  pubkey: 'a'.repeat(64),
  created_at: 1751000000,
  kind: 1984,
  tags: [['e', VERSION_ID], ['p', REPORTED_PUBKEY], ['a', ADDR]],
  content: 'harassment',
  sig: 'b'.repeat(128),
};
// What the report's own tags resolve to. Each test starts from the list version
// the report names (resetContext); a test can change the target, the event read,
// or the account.
const reportCtx = vi.hoisted(() => ({
  target: null as { type: string; value: string } | null,
  event: null as NostrEvent | null,
  pubkey: null as string | null,
  recentPosts: undefined as NostrEvent[] | undefined,
  // The list owner the pane last handed the hook.
  listOwner: undefined as string | undefined,
}));
function resetContext() {
  reportCtx.target = { type: 'event', value: VERSION_ID };
  reportCtx.event = LIST_EVENT;
  reportCtx.pubkey = REPORTED_PUBKEY;
  reportCtx.recentPosts = undefined;
  reportCtx.listOwner = undefined;
}
vi.mock('@/hooks/useReportContext', () => ({
  useReportContext: (_report: unknown, listOwner?: string) => {
    reportCtx.listOwner = listOwner;
    return {
      target: reportCtx.target,
      thread: reportCtx.event ? { event: reportCtx.event, ancestors: [], replies: [] } : null,
      threadLoading: false,
      accountCheck: 'confirmed',
      reportedUser: { profile: undefined, pubkey: reportCtx.pubkey, isFunnelcakeUser: false },
      userStats: reportCtx.recentPosts ? { recentPosts: reportCtx.recentPosts } : undefined,
      isLoading: false,
      error: null,
      relayHint: undefined,
      reportTags: REPORT.tags,
    };
  },
}));

vi.mock('@/components/ThreadContext', () => ({
  ThreadContext: ({ onViewFullThread }: { onViewFullThread?: () => void }) => (
    <div data-testid="thread-context"><button onClick={onViewFullThread}>View full thread</button></div>
  ),
}));
vi.mock('@/components/UserProfileCard', () => ({
  UserProfileCard: (props: { onDeleteEvent?: (eventId: string) => void }) => {
    seen.profileCard.push(props as Record<string, unknown>);
    const { onDeleteEvent } = props;
    return onDeleteEvent ? <button onClick={() => onDeleteEvent('7'.repeat(64))}>Delete recent post</button> : null;
  },
}));
vi.mock('@/components/AISummary', () => ({ AISummary: () => null }));
vi.mock('@/components/HiveAIReport', () => ({ HiveAIReport: () => null }));
vi.mock('@/components/AIDetectionReport', () => ({ AIDetectionReport: () => null }));
vi.mock('@/components/MediaPreview', () => ({
  MediaPreview: ({ event }: { event: NostrEvent }) => <div data-testid="media-preview" data-event={event.id} />,
}));
vi.mock('@/components/ThreadModal', () => ({
  ThreadModal: ({ open, eventId }: { open: boolean; eventId: string }) => {
    if (open) seen.threadModalOpen.push(eventId);
    return open ? <div data-testid="thread-modal" /> : null;
  },
}));
vi.mock('@/components/EventActions', () => ({
  EventActions: (props: Record<string, unknown>) => { seen.eventActions.push(props); return null; },
}));
vi.mock('@/components/UserActions', () => ({
  UserActions: (props: Record<string, unknown>) => { seen.userActions.push(props); return null; },
}));
vi.mock('@/components/BulkDeleteByKind', () => ({
  BulkDeleteByKind: (props: Record<string, unknown>) => { seen.bulkDelete.push(props); return null; },
}));
vi.mock('@/components/ReporterCard', () => ({ ReporterInline: () => null }));
vi.mock('@/components/UserIdentifier', () => ({ UserIdentifier: () => null }));
vi.mock('@/components/RelatedReportsCard', () => ({
  RelatedReportsCard: ({ currentTarget }: { currentTarget: unknown }) => (
    <div data-testid="related" data-target={JSON.stringify(currentTarget)} />
  ),
}));

type Row = { id: number; action: string; created_at: string; target_type: string; target_id: string; moderator_pubkey?: string };
const rows = vi.hoisted(() => ({ version: [] as Row[], address: [] as Row[] }));

const lastCalls = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map(([p]) => p);

// A D1 created_at (UTC, no zone), `days` either side of the cutoff, so the
// cutoff tests hold wherever the constant is set at deploy.
const daysFromCutoff = (days: number) =>
  new Date((VERSION_DECISIONS_COUNT_BEFORE + days * 86_400) * 1000).toISOString().replace('T', ' ').slice(0, 19);

function renderDetail(props: Partial<React.ComponentProps<typeof ReportDetail>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const tree = (p: Partial<React.ComponentProps<typeof ReportDetail>>) => (
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <ReportDetail
          report={REPORT}
          groupTarget={{ type: 'address', value: ADDR }}
          {...p}
        />
      </TooltipProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(tree(props));
  // The pane stays mounted from one report to the next, as in the queue.
  return { invalidate, rerender: (p: Partial<React.ComponentProps<typeof ReportDetail>>) => rerender(tree(p)) };
}

function dismiss() {
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss Report' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Dismiss Report' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetContext();
  eventGone.value = false;
  userBanned.value = false;
  toastsOnScreen.value = [];
  waitingForToasts.value = [];
  seriesRead.value = { status: 'error' };
  panelProps.calls.length = 0;
  seen.eventActions.length = 0;
  seen.userActions.length = 0;
  seen.bulkDelete.length = 0;
  seen.profileCard.length = 0;
  seen.threadModalOpen.length = 0;
  rows.version = [];
  rows.address = [];
  api.markAsReviewed.mockResolvedValue({ recorded: true, reconciled: true });
  api.logDecision.mockResolvedValue(undefined);
  api.deleteDecisions.mockResolvedValue({ deleted: 1 });
  api.confirmAutoHide.mockResolvedValue({ success: true, recorded: true });
  api.restoreEvent.mockResolvedValue({ success: true, recorded: true, reconciled: true });
  api.deleteEvent.mockResolvedValue({ success: true });
  api.getDecisions.mockImplementation(async (_id: string, type?: string) => (type === 'address' ? rows.address : rows.version));
});

describe('ReportDetail inside a list item', () => {
  it('reads the address decision log, by type', async () => {
    renderDetail();

    await waitFor(() => expect(api.getDecisions).toHaveBeenCalledWith(ADDR, 'address'));
    // The version's own log is still read: it drives the delete and auto-hide flags.
    expect(api.getDecisions).toHaveBeenCalledWith(VERSION_ID);
  });

  it('Dismiss writes the version decision, then the address decision', async () => {
    renderDetail();

    dismiss();

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    expect(lastCalls(api.logDecision)).toEqual([
      expect.objectContaining({ targetType: 'event', targetId: VERSION_ID, action: 'dismissed' }),
      expect.objectContaining({ targetType: 'address', targetId: ADDR, action: 'dismissed', reportId: REPORT.id }),
    ]);
  });

  it('refreshes the queue only after the address write has landed', async () => {
    let settleAddress!: () => void;
    api.logDecision
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { settleAddress = resolve; }));
    const { invalidate } = renderDetail();
    // markAsReviewed's own onSuccess refreshes the queue early; that read can
    // only be the old one. Count the refreshes after both writes were sent.
    dismiss();
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    const before = invalidate.mock.calls.filter(([f]) => f?.queryKey?.[0] === 'resolution-state').length;

    settleAddress();

    await waitFor(() =>
      expect(invalidate.mock.calls.filter(([f]) => f?.queryKey?.[0] === 'resolution-state').length).toBeGreaterThan(before));
  });

  // The address row is what marks the list's item handled, so Dismiss is done
  // only once that write has been tried and has settled, behind the version's own.
  it('closes the pane only after the version write, then the address write, has settled', async () => {
    let openVersion!: () => void;
    const versionHeld = new Promise<void>((resolve) => { openVersion = resolve; });
    let settleAddress!: () => void;
    const addressHeld = new Promise<void>((resolve) => { settleAddress = resolve; });
    api.logDecision.mockImplementation((p: { targetType: string }) => (p.targetType === 'address' ? addressHeld : versionHeld));
    const onDismiss = vi.fn();
    renderDetail({ onDismiss });

    dismiss();
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(onDismiss).not.toHaveBeenCalled();

    await act(async () => { openVersion(); });
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(onDismiss).not.toHaveBeenCalled();

    await act(async () => { settleAddress(); });
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
  });

  it('closes the pane only once the address write has failed, with its warning already shown', async () => {
    let failAddress!: () => void;
    api.logDecision
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { failAddress = () => reject(new Error('down')); }));
    // What was on screen when the pane closed.
    let lastToastAtClose: unknown;
    const onDismiss = vi.fn(() => { lastToastAtClose = toast.mock.calls.at(-1)?.[0]; });
    renderDetail({ onDismiss });

    dismiss();
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();

    await act(async () => { failAddress(); });

    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
    expect(lastToastAtClose).toEqual({
      title: "Action applied; the list's report item was not marked handled",
      description: 'Marked as false positive. A resolution label has been created',
    });
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Failed to mark as reviewed' }));
  });

  it('does not close another report the moderator opened while the address write ran', async () => {
    let settleAddress!: () => void;
    api.logDecision
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { settleAddress = resolve; }));
    const onDismiss = vi.fn();
    const { rerender } = renderDetail({ onDismiss });

    dismiss();
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    rerender({ onDismiss, report: { ...REPORT, id: '9'.repeat(64) } });
    await act(async () => { settleAddress(); });
    await new Promise((r) => setTimeout(r, 20));

    expect(onDismiss).not.toHaveBeenCalled();
  });

  // TanStack hands the mutation the latest callbacks in a passive effect, after
  // the render that shows the new report has committed. A write that settles in
  // that gap must still see the new report, not the one in the old callbacks.
  it('does not close a report that was shown in the same moment the address write settled', async () => {
    let settleAddress!: () => void;
    api.logDecision
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { settleAddress = resolve; }));
    const onDismiss = vi.fn();
    const OTHER = { ...REPORT, id: '9'.repeat(64) };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    let show!: (r: typeof REPORT) => void;
    // Settles the write as the other report commits. The commit then runs past
    // React's 5ms slice, as a full pane render can, so React yields before the
    // passive effects and the write's callbacks run in between.
    function SettleOnCommit({ id }: { id: string }) {
      useLayoutEffect(() => {
        if (id !== OTHER.id) return;
        settleAddress();
        const until = performance.now() + 20;
        while (performance.now() < until) { /* hold the commit task past the slice */ }
      }, [id]);
      return null;
    }
    function Host() {
      const [shown, setShown] = useState(REPORT);
      show = setShown;
      return (
        <QueryClientProvider client={qc}>
          <TooltipProvider>
            <ReportDetail report={shown} groupTarget={{ type: 'address', value: ADDR }} onDismiss={onDismiss} />
            <SettleOnCommit id={shown.id} />
          </TooltipProvider>
        </QueryClientProvider>
      );
    }
    render(<Host />);

    dismiss();
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    // Outside act and as a non-urgent update (a queue refresh, not a click), so
    // React runs the passive effects as a task of their own after the commit.
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const wasAct = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      startTransition(() => show(OTHER));
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = wasAct;
    }

    expect(toast).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  // A report that was rendered but never shown (its transition suspended) is
  // not the one on screen: the Dismiss still closes the report it was for.
  it('closes its report when a switch to another one is suspended and never shown', async () => {
    let settleAddress!: () => void;
    api.logDecision
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { settleAddress = resolve; }));
    const onDismiss = vi.fn();
    const OTHER = { ...REPORT, id: '9'.repeat(64) };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    let show!: (r: typeof REPORT) => void;
    const never = new Promise<never>(() => {});
    function SuspendOn({ id }: { id: string }) {
      if (id === OTHER.id) throw never;
      return null;
    }
    function Host() {
      const [shown, setShown] = useState(REPORT);
      show = setShown;
      return (
        <QueryClientProvider client={qc}>
          <TooltipProvider>
            <Suspense fallback={<p>loading</p>}>
              <ReportDetail report={shown} groupTarget={{ type: 'address', value: ADDR }} onDismiss={onDismiss} />
              <SuspendOn id={shown.id} />
            </Suspense>
          </TooltipProvider>
        </QueryClientProvider>
      );
    }
    render(<Host />);

    dismiss();
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await act(async () => { startTransition(() => show(OTHER)); });
    expect(screen.queryByText('loading')).not.toBeInTheDocument();
    await act(async () => { settleAddress(); });

    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
  });

  // A visibility warning keeps the pane open, but Dismiss is still running
  // until its writes settle, and says so once, with what happened to them.
  it('with a visibility warning, keeps Dismiss running until the address write settles, then shows one toast', async () => {
    api.markAsReviewed.mockResolvedValue({ recorded: true, reconciled: false });
    let settleAddress!: () => void;
    api.logDecision
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { settleAddress = resolve; }));
    const onDismiss = vi.fn();
    renderDetail({ onDismiss });

    dismiss();
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole('button', { name: 'Dismiss Report' })).toBeDisabled();
    expect(toast).not.toHaveBeenCalled();

    await act(async () => { settleAddress(); });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Dismiss Report' })).toBeEnabled());
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Resolution saved; visibility needs attention',
      variant: 'destructive',
    }));
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("adds a failed address write to Dismiss's own toast instead of replacing it", async () => {
    api.logDecision.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('down'));
    renderDetail();

    dismiss();

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: "Action applied; the list's report item was not marked handled",
      description: 'Marked as false positive. A resolution label has been created',
    }));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Action applied; audit log not recorded' }));
  });

  it("keeps Dismiss's visibility warning, and its severity, when the address write fails", async () => {
    api.markAsReviewed.mockResolvedValue({ recorded: false, reconciled: false });
    api.logDecision.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('down'));
    renderDetail();

    dismiss();

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Action applied; the list's report item was not marked handled",
      description: expect.stringContaining('Resolution saved; visibility needs attention'),
      variant: 'destructive',
    })));
  });

  it("says both, in one toast carrying Dismiss's own, when the version and address writes fail", async () => {
    api.logDecision.mockRejectedValue(new Error('down'));
    renderDetail();

    dismiss();

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: "Action applied; the list's report item was not marked handled",
      description: 'Marked as false positive. A resolution label has been created; audit log not recorded',
    }));
    await new Promise((r) => setTimeout(r, 20));
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("keeps Dismiss's own toast when only the version write fails", async () => {
    api.logDecision.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(undefined);
    renderDetail();

    dismiss();

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: 'Marked as false positive',
      description: 'A resolution label has been created; audit log not recorded',
    }));
    await new Promise((r) => setTimeout(r, 20));
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('without a list address, Dismiss writes only the version decision', async () => {
    renderDetail({ groupTarget: { type: 'event', value: VERSION_ID } });

    dismiss();

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(api.logDecision).toHaveBeenCalledTimes(1);
    expect(lastCalls(api.logDecision)[0]).toMatchObject({ targetType: 'event' });
    expect(api.getDecisions).not.toHaveBeenCalledWith(expect.anything(), 'address');
  });

  // Outside a list item the value is labelled as written, as before this work:
  // a report naming an account by a non-hex p (an npub, say) must still be
  // dismissable, or no one can clear it from the queue.
  it('outside a list item, Dismiss still labels a p that is not 64-hex', async () => {
    reportCtx.target = { type: 'pubkey', value: 'npub1notanid' };
    const onDismiss = vi.fn();
    renderDetail({
      report: { ...REPORT, tags: [['p', 'npub1notanid']] },
      groupTarget: { type: 'pubkey', value: 'npub1notanid' },
      onDismiss,
    });

    dismiss();

    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(api.markAsReviewed).toHaveBeenCalledWith('pubkey', 'npub1notanid', 'dismissed', expect.anything());
    expect(lastCalls(api.logDecision)).toEqual([
      expect.objectContaining({ targetType: 'pubkey', targetId: 'npub1notanid', action: 'dismissed' }),
    ]);
  });

  // A report on a list with no a tag: the panel reads the list by the
  // version's coordinate, which skips a d tag with no value.
  it("reads the panel by the shown list's first valued d when the report has no a tag", () => {
    reportCtx.event = { ...LIST_EVENT, tags: [['d'], ['d', 'faves'], ['title', 'Best clips']] };
    renderDetail({
      report: { ...REPORT, tags: [['e', VERSION_ID], ['p', REPORTED_PUBKEY]] },
      groupTarget: { type: 'event', value: VERSION_ID },
    });
    expect(panelProps.calls.at(-1)!.list).toEqual({ kind: 30005, pubkey: REPORTED_PUBKEY, d: 'faves' });
  });

  it('hands the list address to the event and account actions, and nothing without one', () => {
    renderDetail();
    expect(seen.eventActions.at(-1)).toMatchObject({ seriesAddress: ADDR });
    expect(seen.userActions.at(-1)).toMatchObject({ seriesAddress: ADDR });
    expect(seen.bulkDelete.at(-1)).toMatchObject({ seriesAddress: ADDR });
  });

  it('hands no address to the actions outside a list item', () => {
    renderDetail({ groupTarget: { type: 'event', value: VERSION_ID } });
    expect(seen.eventActions.at(-1)?.seriesAddress).toBeUndefined();
    expect(seen.userActions.at(-1)?.seriesAddress).toBeUndefined();
    expect(seen.bulkDelete.at(-1)?.seriesAddress).toBeUndefined();
  });

  it('Reopen on a list item reopens the address, not the version', async () => {
    rows.address = [{ id: 5, action: 'dismissed', created_at: '2026-10-02 10:00:00', target_type: 'address', target_id: ADDR, moderator_pubkey: MOD_PUBKEY }];
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: /reopen/i }));

    await waitFor(() => expect(api.deleteDecisions).toHaveBeenCalledWith(ADDR, 'address'));
    expect(api.deleteDecisions).toHaveBeenCalledTimes(1);
  });

  it('shows the decision history and offers Reopen for handling recorded only on the address', async () => {
    rows.address = [{ id: 5, action: 'ban_event', created_at: '2026-10-02 10:00:00', target_type: 'address', target_id: ADDR, moderator_pubkey: MOD_PUBKEY }];
    renderDetail();

    expect(await screen.findByRole('button', { name: /reopen/i })).toBeInTheDocument();
    expect(screen.getByText(/Last action: ban event/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'List actions' })).toHaveTextContent('ban event');
  });

  it('reopens an address even when the reported version is gone', async () => {
    eventGone.value = true;
    reportCtx.event = null;
    rows.address = [{ id: 5, action: 'dismissed', created_at: daysFromCutoff(1), target_type: 'address', target_id: ADDR }];
    renderDetail({ authorBanned: false });

    fireEvent.click(await screen.findByRole('button', { name: /reopen/i }));

    await waitFor(() => expect(api.deleteDecisions).toHaveBeenCalledWith(ADDR, 'address'));
  });

  it("does not offer Reopen for a p-only list report based on the account's old decisions", async () => {
    reportCtx.target = { type: 'pubkey', value: REPORTED_PUBKEY };
    reportCtx.event = null;
    rows.version = [{ id: 5, action: 'dismissed', created_at: daysFromCutoff(-1), target_type: 'pubkey', target_id: REPORTED_PUBKEY }];
    renderDetail({ authorBanned: false });

    expect(await screen.findByText(/Decision History/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /reopen/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Last action:/)).not.toBeInTheDocument();
  });

  // The list stays handled by its owner's ban, not by a ban on another account
  // a p-only report names.
  it('offers Reopen on a p-only list report when only the named non-owner account is banned', async () => {
    const OTHER = '9'.repeat(64);
    userBanned.value = true;
    reportCtx.target = { type: 'pubkey', value: OTHER };
    reportCtx.pubkey = OTHER;
    reportCtx.event = null;
    rows.address = [{ id: 5, action: 'dismissed', created_at: daysFromCutoff(1), target_type: 'address', target_id: ADDR }];
    renderDetail({ authorBanned: false });

    expect(await screen.findByRole('button', { name: /reopen/i })).toBeInTheDocument();
  });

  // Option B: the version's own actions, written once the address grouping
  // began, do not handle the list's item; older ones still do.
  it.each(['ban_event', 'delete_event_permanent', 'delete_event_and_media', 'restore_event'])(
    'does not read %s on the version, written after the cutoff, as handling the item',
    async (action) => {
      rows.version = [{ id: 1, action, created_at: daysFromCutoff(7), target_type: 'event', target_id: VERSION_ID, moderator_pubkey: MOD_PUBKEY }];
      renderDetail();

      await waitFor(() => expect(api.getDecisions).toHaveBeenCalledWith(ADDR, 'address'));
      expect(await screen.findByText(/Decision History/)).toBeInTheDocument();
      expect(screen.queryByText(/Already Handled/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Last action:/)).not.toBeInTheDocument();
    },
  );

  it('still reads a version ban from before the cutoff as handling the item', async () => {
    rows.version = [{ id: 1, action: 'ban_event', created_at: daysFromCutoff(-1), target_type: 'event', target_id: VERSION_ID, moderator_pubkey: MOD_PUBKEY }];
    renderDetail();

    expect(await screen.findByText(/Already Handled/)).toBeInTheDocument();
  });

  it('does not offer Reopen once the address was reopened after the version was handled', async () => {
    rows.version = [{ id: 1, action: 'ban_event', created_at: '2026-10-02 10:00:00', target_type: 'event', target_id: VERSION_ID, moderator_pubkey: MOD_PUBKEY }];
    rows.address = [{ id: 2, action: 'reopened', created_at: '2026-10-03 10:00:00', target_type: 'address', target_id: ADDR, moderator_pubkey: MOD_PUBKEY }];
    renderDetail();

    await waitFor(() => expect(api.getDecisions).toHaveBeenCalledWith(ADDR, 'address'));
    await waitFor(() => expect(screen.getByText(/Decision History/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /reopen/i })).not.toBeInTheDocument();
  });

  it("says it is still checking, not that the item is unhandled, while the address log loads", async () => {
    let settle!: (r: Row[]) => void;
    api.getDecisions.mockImplementation((_id: string, type?: string) => (type === 'address'
      ? new Promise<Row[]>((resolve) => { settle = resolve; })
      : Promise.resolve([])));
    renderDetail();

    // Fails if the pane renders its unhandled state (no banner, no Reopen) as settled while the address log is out.
    expect(await screen.findByText("Checking whether this list's report item was handled")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /reopen/i })).not.toBeInTheDocument();

    await act(async () => {
      settle([{ id: 5, action: 'dismissed', created_at: '2026-10-02 10:00:00', target_type: 'address', target_id: ADDR, moderator_pubkey: MOD_PUBKEY }]);
    });

    expect(await screen.findByRole('button', { name: /reopen/i })).toBeInTheDocument();
    expect(screen.queryByText("Checking whether this list's report item was handled")).not.toBeInTheDocument();
  });

  it('shows no address-log check outside a list item', async () => {
    renderDetail({ groupTarget: { type: 'event', value: VERSION_ID } });
    await waitFor(() => expect(api.getDecisions).toHaveBeenCalledWith(VERSION_ID));
    expect(screen.queryByText("Checking whether this list's report item was handled")).not.toBeInTheDocument();
  });

  it('reads related reports by the list address', () => {
    renderDetail();
    expect(JSON.parse(screen.getByTestId('related').dataset.target!)).toEqual({ type: 'address', value: ADDR });
  });
});

// The auto-hide confirm, the auto-hide restore and the delete's Undo have no
// browser audit write of their own: the worker records them. Inside a list item
// each is then recorded on the address, after the action, before the queue is
// refreshed.
describe('ReportDetail auto-hide and undo inside a list item', () => {
  const HIDDEN: Row = { id: 9, action: 'auto_hidden', created_at: '2026-10-02 10:00:00', target_type: 'event', target_id: VERSION_ID };
  const isQueueRefresh = ([f]: unknown[]) => (f as { queryKey?: string[] } | undefined)?.queryKey?.[0] === 'resolution-state';

  const sites = [
    {
      name: 'Confirm Hide',
      // A human handling action, which the queue counts: auto_hide_confirmed is
      // an auto-hide row the queue leaves out, so the item would never move.
      action: 'reviewed',
      run: async () => {
        rows.version = [HIDDEN];
        return async () => { fireEvent.click(await screen.findByRole('button', { name: 'Confirm Hide' })); };
      },
      called: () => api.confirmAutoHide,
    },
    {
      name: 'Restore Content',
      action: 'restore_event',
      run: async () => {
        rows.version = [HIDDEN];
        return async () => { fireEvent.click(await screen.findByRole('button', { name: 'Restore Content' })); };
      },
      called: () => api.restoreEvent,
    },
    {
      name: 'Undo delete',
      action: 'restore_event',
      // The Undo writes its own event row (#182) before the address row.
      eventRow: true,
      run: async () => async (beforeUndo?: () => void) => {
        fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Event deleted' })));
        const { action } = toast.mock.calls.find(([arg]) => arg.title === 'Event deleted')![0] as {
          action: React.ReactElement<{ onClick: () => Promise<void> }>;
        };
        // The delete writes its own audit rows; only the undo is under test.
        await new Promise((r) => setTimeout(r, 30));
        api.logDecision.mockClear();
        toast.mockClear(); // what the delete said is not what the undo says
        beforeUndo?.();
        await act(action.props.onClick);
      },
      called: () => api.restoreEvent,
    },
  ] as const;

  it("Confirm Hide's address row is one the queue counts as a person's handling, as the pane does", async () => {
    rows.version = [HIDDEN];
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Hide' }));

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    const written = lastCalls(api.logDecision)[0] as { action: string };
    // The queue's rule (getHandlingRows + handlingByTarget) and the pane's banner both read it as handled.
    expect(isHumanHandling({ action: written.action, moderator_pubkey: MOD_PUBKEY })).toBe(true);
  });

  describe.each(sites)('$name', (site) => {
    const { name, action, run, called } = site;
    const eventRow = 'eventRow' in site && site.eventRow;
    it('records on the address once, after the action and its own event row, if any', async () => {
      const click = await run();
      renderDetail();

      await click();

      const writes = eventRow ? ['event', 'address'] : ['address'];
      await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(writes.length));
      await new Promise((r) => setTimeout(r, 20));
      expect(called()).toHaveBeenCalledTimes(1);
      expect(lastCalls(api.logDecision).map((p) => p.targetType)).toEqual(writes);
      expect(lastCalls(api.logDecision).at(-1)).toMatchObject({ targetType: 'address', targetId: ADDR, action });
    });

    it('refreshes the queue only after the address write has landed', async () => {
      const click = await run();
      let settle!: () => void;
      // Only the address write is held: the Undo's event row must land first,
      // and its delete's writes must settle before the Undo is clicked.
      const hold = () => api.logDecision.mockImplementation((p: { targetType: string }) => (
        p.targetType === 'address' ? new Promise<void>((resolve) => { settle = resolve; }) : Promise.resolve()
      ));
      if (name !== 'Undo delete') hold();
      const { invalidate } = renderDetail();
      // Look at the refreshes after the action has finished and its address write is out.
      // A button's click starts the mutation, whose first state update (the
      // button showing it is working) lands right after the click, so the click
      // is made inside act(). The Undo is a toast action that waits on the held
      // write, so it is not awaited here.
      const pending = name === 'Undo delete'
        ? click(hold)
        : (async () => {
          const button = await screen.findByRole('button', { name });
          await act(async () => { fireEvent.click(button); });
        })();
      // The mutation tells React it is running a tick after the click; waiting for
      // the button to say so keeps that update inside act().
      if (name !== 'Undo delete') {
        await pending;
        await screen.findByRole('button', { name: /Confirming|Restoring/ });
      }
      await waitFor(() => expect(called()).toHaveBeenCalled());
      await waitFor(() => expect(api.logDecision.mock.calls.some(([p]) => p.targetType === 'address')).toBe(true));
      const before = invalidate.mock.calls.filter(isQueueRefresh).length;
      await new Promise((r) => setTimeout(r, 20));
      expect(invalidate.mock.calls.filter(isQueueRefresh).length).toBe(before);
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Auto-hide confirmed' }));

      // The Undo handler runs inside its own act(); the buttons need one here.
      // The mutation finishes after the held write settles, so stay inside act()
      // until its success handling has run.
      if (name === 'Undo delete') {
        settle();
        await pending;
      } else {
        await act(async () => {
          settle();
          await pending;
          await new Promise((r) => setTimeout(r, 20));
        });
      }

      await waitFor(() => expect(invalidate.mock.calls.filter(isQueueRefresh).length).toBeGreaterThan(before));
    });

    it('shows one toast, naming the list item, when the address write fails', async () => {
      const click = await run();
      api.logDecision.mockRejectedValue(new Error('down'));
      renderDetail();

      await click();

      await waitFor(() => expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Action applied; the list's report item was not marked handled" }),
      ));
    });

    it('without a list address, writes nothing on an address', async () => {
      const click = await run();
      renderDetail({ groupTarget: { type: 'event', value: VERSION_ID } });

      await click();

      await waitFor(() => expect(called()).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(lastCalls(api.logDecision).filter((p) => p.targetType === 'address')).toEqual([]);
    });
  });
});

// The pane trusts the group address, not the opened report's own e tag: a
// report can name a list in `a` and any other event in `e`. The panel is read
// from the address, and nothing done to an event that is not a version of that
// list marks the list's item handled.
describe('ReportDetail: the list item is the address, not the report\'s own event', () => {
  const MISMATCH = "This report's event isn't a version of this list";
  const OTHER_AUTHOR = '9'.repeat(64);
  const DECOY: NostrEvent = { ...LIST_EVENT, id: '8'.repeat(64), pubkey: OTHER_AUTHOR, tags: [['d', 'decoy'], ['title', 'Decoy']] };
  const mainEventActions = () => seen.eventActions.filter((p) => p.eventId === reportCtx.target?.value).at(-1);

  it('reads the panel from the address, and hands its own version to it', () => {
    renderDetail();
    const props = panelProps.calls.at(-1)!;
    expect(props.list).toEqual({ kind: 30005, pubkey: REPORTED_PUBKEY, d: 'faves' });
    expect((props.reportedVersion as NostrEvent).id).toBe(VERSION_ID);
    expect(props.seriesAddress).toBe(ADDR);
    expect(screen.queryByText(MISMATCH)).not.toBeInTheDocument();
  });

  it("gives the pane's post actions the address, as a version of the list", () => {
    renderDetail();
    // LIST_EVENT is a plain video list: no series marker.
    expect(mainEventActions()).toMatchObject({ seriesAddress: ADDR, listVersion: 'list' });
  });

  it('calls a marked series version a version of a series', () => {
    reportCtx.event = { ...LIST_EVENT, tags: [...LIST_EVENT.tags, ['series', 'true']] };
    renderDetail();
    expect(mainEventActions()).toMatchObject({ seriesAddress: ADDR, listVersion: 'series' });
  });

  it("calls a people list's version a version of a list, not of a series", () => {
    const PEOPLE_ADDR = `30000:${REPORTED_PUBKEY}:faves`;
    reportCtx.event = { ...LIST_EVENT, kind: 30000 };
    renderDetail({
      report: { ...REPORT, tags: [['e', VERSION_ID], ['p', REPORTED_PUBKEY], ['a', PEOPLE_ADDR]] },
      groupTarget: { type: 'address', value: PEOPLE_ADDR },
    });
    expect(mainEventActions()).toMatchObject({ seriesAddress: PEOPLE_ADDR, listVersion: 'list' });
  });

  describe('a crafted report: a names the list, e names an unrelated event by another account', () => {
    beforeEach(() => {
      reportCtx.target = { type: 'event', value: DECOY.id };
      reportCtx.event = DECOY;
      reportCtx.pubkey = OTHER_AUTHOR;
    });

    it('warns, and still reads the panel from the address with no reported version', () => {
      renderDetail();
      expect(screen.getByText(MISMATCH)).toBeInTheDocument();
      const props = panelProps.calls.at(-1)!;
      expect(props.list).toEqual({ kind: 30005, pubkey: REPORTED_PUBKEY, d: 'faves' });
      expect(props.reportedVersion).toBeNull();
      expect(props.seriesAddress).toBe(ADDR);
    });

    it('omits event actions and does not attach the list address to account actions', () => {
      renderDetail();
      expect(mainEventActions()).toBeUndefined();
      expect(seen.userActions.at(-1)?.seriesAddress).toBeUndefined();
      expect(seen.bulkDelete.at(-1)?.seriesAddress).toBeUndefined();
    });

    it("keeps auto-hide controls off the pane even after the unrelated event's decision log loads", async () => {
      rows.version = [{ id: 9, action: 'auto_hidden', created_at: '2026-10-02 10:00:00', target_type: 'event', target_id: DECOY.id }];
      rows.address = [{ id: 10, action: 'dismissed', created_at: '2026-10-03 10:00:00', target_type: 'address', target_id: ADDR }];
      renderDetail();

      expect(await screen.findByText(/Last action: dismissed/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Confirm Hide' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Restore Content' })).not.toBeInTheDocument();
      expect(mainEventActions()).toBeUndefined();
    });

    // The owner's ban keeps the list handled, but the banner must not name the
    // other account's history as what handled it.
    it("does not show the other account's history as the list's last action", async () => {
      rows.version = [{ id: 9, action: 'ban_user', created_at: daysFromCutoff(-1), target_type: 'pubkey', target_id: OTHER_AUTHOR, moderator_pubkey: MOD_PUBKEY }];
      renderDetail({ authorBanned: true });

      expect(await screen.findByText(MISMATCH)).toBeInTheDocument();
      await waitFor(() => expect(api.getDecisions).toHaveBeenCalledWith(OTHER_AUTHOR));
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByText(/Last action:/)).not.toBeInTheDocument();
    });

    it("a delete from the account's card writes nothing on the address", async () => {
      renderDetail();

      fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));

      await waitFor(() => expect(api.logDecision).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(lastCalls(api.logDecision).filter((p) => p.targetType === 'address')).toEqual([]);
    });
  });

  // Each differs from the list's address in one field only.
  it.each([
    ['kind', { kind: 30000 }],
    ['author', { pubkey: OTHER_AUTHOR }],
    ['d tag', { tags: [['d', 'faves2'], ['title', 'Best clips']] }],
  ] as const)('treats an event with another %s as not a version', (_field, change) => {
    const other = { ...LIST_EVENT, id: '8'.repeat(64), ...change } as NostrEvent;
    reportCtx.target = { type: 'event', value: other.id };
    reportCtx.event = other;
    renderDetail();
    expect(screen.getByText(MISMATCH)).toBeInTheDocument();
    expect(mainEventActions()?.seriesAddress).toBeUndefined();
    expect(panelProps.calls.at(-1)!.reportedVersion).toBeNull();
  });

  it("keeps the address on the account's actions when the unrelated event is by the list's own author", () => {
    reportCtx.target = { type: 'event', value: '8'.repeat(64) };
    reportCtx.event = { ...LIST_EVENT, id: '8'.repeat(64), kind: 1, tags: [] };
    renderDetail();
    expect(screen.getByText(MISMATCH)).toBeInTheDocument();
    expect(mainEventActions()?.seriesAddress).toBeUndefined();
    expect(seen.userActions.at(-1)?.seriesAddress).toBe(ADDR);
  });

  it('reads the panel from the address when the reported version cannot be read', () => {
    reportCtx.event = null;
    renderDetail();
    const props = panelProps.calls.at(-1)!;
    expect(props.list).toEqual({ kind: 30005, pubkey: REPORTED_PUBKEY, d: 'faves' });
    expect(props.reportedVersion).toBeNull();
    // Not known to be a version, so nothing on it marks the item handled.
    expect(mainEventActions()?.seriesAddress).toBeUndefined();
    expect(screen.queryByText(MISMATCH)).not.toBeInTheDocument();
  });

  it("an episode's actions in the panel still record on the address, unlike the version's", () => {
    const EPISODE: NostrEvent = { ...LIST_EVENT, id: '6'.repeat(64), kind: 34236, tags: [['d', 'ep1'], ['title', 'Ep 1']] };
    seriesRead.value = {
      status: 'ready', version: LIST_EVENT, moreCount: 0,
      items: [{ ref: { kind: 'address', address: `34236:${REPORTED_PUBKEY}:ep1`, videoKind: 34236, pubkey: REPORTED_PUBKEY, d: 'ep1' }, event: EPISODE }],
    };
    renderDetail();

    fireEvent.click(screen.getByRole('button', { name: /Ep 1/ }));

    const episode = seen.eventActions.filter((p) => p.eventId === EPISODE.id).at(-1);
    expect(episode).toMatchObject({ seriesAddress: ADDR });
    expect(episode?.listVersion).toBeFalsy();
  });
});

// A report naming a list only by its `a` tag, with no usable e or p (Matt: show
// the series, allow Dismiss).
describe('ReportDetail: an address-only report', () => {
  const ADDRESS_ONLY: NostrEvent = { ...REPORT, tags: [['a', ADDR]] };
  beforeEach(() => {
    reportCtx.target = null;
    reportCtx.event = null;
    reportCtx.pubkey = null;
  });

  it('opens to the series panel, read from the address', () => {
    renderDetail({ report: ADDRESS_ONLY });
    expect(panelProps.calls.at(-1)!.list).toEqual({ kind: 30005, pubkey: REPORTED_PUBKEY, d: 'faves' });
    expect(screen.getByRole('region', { name: 'Reported list' })).toBeInTheDocument();
  });

  it("hands the list's owner to the report context, as the account to show", () => {
    renderDetail({ report: ADDRESS_ONLY });
    expect(reportCtx.listOwner).toBe(REPORTED_PUBKEY);
  });

  it('loads the people list card from an address-only report', () => {
    const address = `30000:${REPORTED_PUBKEY}:crew`;
    const version = { ...LIST_EVENT, kind: 30000, tags: [['d', 'crew'], ['title', 'Crew']] };
    seriesRead.value = { status: 'ready', version, items: [], moreCount: 0 };
    renderDetail({
      report: { ...ADDRESS_ONLY, tags: [['a', address]] },
      groupTarget: { type: 'address', value: address },
    });

    expect(screen.getByRole('region', { name: 'Reported list' })).toHaveTextContent('Crew');
  });

  it('Dismiss writes only the address decision, with no resolution label, and leaves the queue', async () => {
    const onDismiss = vi.fn();
    const { invalidate } = renderDetail({ report: ADDRESS_ONLY, onDismiss });

    dismiss();

    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(api.markAsReviewed).not.toHaveBeenCalled();
    expect(lastCalls(api.logDecision)).toEqual([
      expect.objectContaining({ targetType: 'address', targetId: ADDR, action: 'dismissed', reportId: REPORT.id }),
    ]);
    expect(invalidate.mock.calls.some(([f]) => f?.queryKey?.[0] === 'resolution-state')).toBe(true);
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ description: 'No target' }));
  });

  // An e or p whose value is not an id still makes a target object; it names
  // nothing a label can go on, so the address is the whole Dismiss.
  it.each([
    ['an e that is not 64-hex', { type: 'event', value: 'not-an-id' }],
    ['a p that is not 64-hex', { type: 'pubkey', value: 'npub1notanid' }],
    ['an e of 63 hex', { type: 'event', value: 'a'.repeat(63) }],
  ])('takes the address-only Dismiss for a report with %s', async (_why, target) => {
    reportCtx.target = target;
    const onDismiss = vi.fn();
    renderDetail({ report: ADDRESS_ONLY, onDismiss });

    dismiss();

    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(api.markAsReviewed).not.toHaveBeenCalled();
    expect(lastCalls(api.logDecision)).toEqual([
      expect.objectContaining({ targetType: 'address', targetId: ADDR, action: 'dismissed' }),
    ]);
  });

  // An e or p tag with no value at all still makes a target object, with an
  // undefined value. The pane must open, and Dismiss must take the address.
  it.each([
    ['an e with no value', { type: 'event', value: undefined as unknown as string }],
    ['a p with no value', { type: 'pubkey', value: undefined as unknown as string }],
  ])('opens and dismisses by the address a report with %s', async (_why, target) => {
    reportCtx.target = target;
    const onDismiss = vi.fn();
    renderDetail({ report: { ...REPORT, tags: [['a', ADDR], [target.type === 'event' ? 'e' : 'p']] }, onDismiss });

    dismiss();

    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(api.markAsReviewed).not.toHaveBeenCalled();
    expect(lastCalls(api.logDecision)).toEqual([
      expect.objectContaining({ targetType: 'address', targetId: ADDR, action: 'dismissed' }),
    ]);
  });

  it('a failed address write fails the Dismiss, and the report stays', async () => {
    api.logDecision.mockRejectedValue(new Error('down'));
    const onDismiss = vi.fn();
    renderDetail({ report: ADDRESS_ONLY, onDismiss });

    dismiss();

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Failed to mark as reviewed', variant: 'destructive' })));
    expect(onDismiss).not.toHaveBeenCalled();
  });
});

// The app shows one toast at a time. The delete's toast carries its Undo, so a
// failed write after it changes it in place rather than replacing it.
describe("ReportDetail: a delete from the account's card keeps its Undo", () => {
  const slowFailure = () => new Promise((_, reject) => setTimeout(() => reject(new Error('down')), 20));
  afterEach(() => toast.mockReset()); // clearAllMocks keeps an implementation
  const shownDelete = () => {
    toastsOnScreen.value = [{ id: 'delete-toast', open: true }];
    const handle = { id: 'delete-toast', update: vi.fn(), dismiss: vi.fn() };
    toast.mockImplementation((arg: { title?: string }) => (arg.title === 'Event deleted' ? handle : { id: 'other', update: vi.fn(), dismiss: vi.fn() }));
    return handle;
  };

  // handleActionComplete refreshes the queue, which must not read the item
  // before its address row exists.
  it('reports the delete done only once the address write has settled', async () => {
    let settleAddress!: () => void;
    api.logDecision
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { settleAddress = resolve; }));
    shownDelete();
    const { invalidate } = renderDetail();
    const completed = () => invalidate.mock.calls.some(([f]) => f?.queryKey?.[0] === 'linked-tickets');

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(completed()).toBe(false);

    await act(async () => { settleAddress(); });
    await waitFor(() => expect(completed()).toBe(true));
  });

  it("adds a failed address write to the delete's toast, which keeps its Undo", async () => {
    api.logDecision.mockResolvedValueOnce(undefined).mockImplementationOnce(slowFailure);
    const handle = shownDelete();
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));

    await waitFor(() => expect(handle.update).toHaveBeenCalledWith({
      id: 'delete-toast',
      title: "Action applied; the list's report item was not marked handled",
      description: 'Event deleted. The event has been removed from the relay.',
    }));
    // Changed in place, so the Undo the delete's toast carries stays on it.
    expect(toast.mock.calls.map(([arg]) => (arg as { title: string }).title)).toEqual(['Event deleted']);
  });

  it("adds a failed audit write to the delete's toast too", async () => {
    api.logDecision.mockImplementationOnce(slowFailure).mockResolvedValueOnce(undefined);
    const handle = shownDelete();
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));

    await waitFor(() => expect(handle.update).toHaveBeenCalledWith(expect.objectContaining({
      id: 'delete-toast',
      title: 'Event deleted',
      description: expect.stringMatching(/audit log not recorded/i),
    })));
    expect(toast.mock.calls.map(([arg]) => (arg as { title: string }).title)).toEqual(['Event deleted']);
  });

  // Once the delete toast is gone, the delete's copy is out of date (an Undo
  // may have run), so a late failure says only what failed, on its own toast.
  it('says it on a toast of its own, without the delete copy, once the delete toast is closed', async () => {
    api.logDecision.mockResolvedValueOnce(undefined).mockImplementationOnce(slowFailure);
    shownDelete();
    toastsOnScreen.value = [{ id: 'delete-toast', open: false }];
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));

    await waitFor(() => expect(toast).toHaveBeenLastCalledWith({
      title: "Action applied; the list's report item was not marked handled",
    }));
  });

  it("waits for Undo's toast rather than replacing it when the failure lands after the restore", async () => {
    let failAddress!: () => void;
    api.logDecision
      .mockResolvedValueOnce(undefined) // the delete's event row
      .mockImplementationOnce(() => new Promise((_, reject) => { failAddress = () => reject(new Error('down')); }))
      .mockResolvedValue(undefined); // the Undo's address row
    shownDelete();
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(2));
    const { action } = toast.mock.calls.find(([arg]) => arg.title === 'Event deleted')![0] as {
      action: React.ReactElement<{ onClick: () => Promise<void> }>;
    };
    // Undo runs and its toast replaces the delete's.
    await act(action.props.onClick);
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith({ title: 'Event restored' }));
    toastsOnScreen.value = [{ id: 'delete-toast', open: false }, { id: 'restored', open: true }];
    const shownBefore = toast.mock.calls.length;

    await act(async () => { failAddress(); await new Promise((r) => setTimeout(r, 20)); });

    // Nothing replaces "Event restored", and the delete copy never comes back.
    expect(toast.mock.calls.length).toBe(shownBefore);
    expect(toast.mock.calls.filter(([arg]) => (arg as { title: string }).title === 'Event deleted')).toHaveLength(1);

    toastsOnScreen.value = [{ id: 'restored', open: false }];
    act(() => waitingForToasts.value.splice(0).forEach((run) => run()));
    expect(toast).toHaveBeenLastCalledWith({ title: "Action applied; the list's report item was not marked handled" });
  });
});

// Ruling F22: a single post deleted from the author's card counts for the
// list's item only when it is one of the list's own entries in the version
// shown; its Undo follows the delete.
describe("ReportDetail: a single post deleted from the author's card", () => {
  const POST_ID = '7'.repeat(64);
  const addressWrites = () => lastCalls(api.logDecision).filter((p) => p.targetType === 'address');
  const deleteThenUndo = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Event deleted' })));
    await new Promise((r) => setTimeout(r, 30));
    const deleteWrites = addressWrites();
    const { action } = toast.mock.calls.find(([arg]) => arg.title === 'Event deleted')![0] as {
      action: React.ReactElement<{ onClick: () => Promise<void> }>;
    };
    api.logDecision.mockClear();
    await act(action.props.onClick);
    await waitFor(() => expect(api.restoreEvent).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    return { deleteWrites, undoWrites: addressWrites() };
  };

  it("records nothing on the address, nor does its Undo, for a post that isn't one of the list's entries", async () => {
    reportCtx.event = { ...LIST_EVENT, tags: [['d', 'faves'], ['title', 'Best clips']] };
    renderDetail();

    const { deleteWrites, undoWrites } = await deleteThenUndo();

    expect(deleteWrites).toEqual([]);
    expect(undoWrites).toEqual([]);
  });

  it("records a series' own episode on the address, and its Undo too", async () => {
    reportCtx.event = { ...LIST_EVENT, tags: [['d', 'faves'], ['series', 'true'], ['a', `34236:${REPORTED_PUBKEY}:ep1`]] };
    reportCtx.recentPosts = [{ ...LIST_EVENT, id: POST_ID, kind: 34236, tags: [['d', 'ep1']] }];
    renderDetail();

    const { deleteWrites, undoWrites } = await deleteThenUndo();

    expect(deleteWrites).toEqual([expect.objectContaining({ targetId: ADDR, action: 'delete_event' })]);
    expect(undoWrites).toEqual([expect.objectContaining({ targetId: ADDR, action: 'restore_event' })]);
  });

  // Membership is read from the version the panel shows: the newest version at
  // the address once it is read, the reported one only until then.
  const versionWith = (d: string, id = '9'.repeat(64)): NostrEvent =>
    ({ ...LIST_EVENT, id, created_at: LIST_EVENT.created_at + 10, tags: [['d', 'faves'], ['series', 'true'], ['a', `34236:${REPORTED_PUBKEY}:${d}`]] });

  it('records nothing for an episode the newer version shown has removed, nor does its Undo', async () => {
    reportCtx.event = { ...LIST_EVENT, tags: [['d', 'faves'], ['series', 'true'], ['a', `34236:${REPORTED_PUBKEY}:ep1`]] };
    reportCtx.recentPosts = [{ ...LIST_EVENT, id: POST_ID, kind: 34236, tags: [['d', 'ep1']] }];
    seriesRead.value = { status: 'ready', version: versionWith('ep2'), items: [], moreCount: 0 };
    renderDetail();

    const { deleteWrites, undoWrites } = await deleteThenUndo();

    expect(deleteWrites).toEqual([]);
    expect(undoWrites).toEqual([]);
  });

  it('records an episode the newer version shown has added on the address, and its Undo too', async () => {
    reportCtx.event = { ...LIST_EVENT, tags: [['d', 'faves'], ['series', 'true'], ['a', `34236:${REPORTED_PUBKEY}:ep2`]] };
    reportCtx.recentPosts = [{ ...LIST_EVENT, id: POST_ID, kind: 34236, tags: [['d', 'ep1']] }];
    seriesRead.value = { status: 'ready', version: versionWith('ep1'), items: [], moreCount: 0 };
    renderDetail();

    const { deleteWrites, undoWrites } = await deleteThenUndo();

    expect(deleteWrites).toEqual([expect.objectContaining({ targetId: ADDR, action: 'delete_event' })]);
    expect(undoWrites).toEqual([expect.objectContaining({ targetId: ADDR, action: 'restore_event' })]);
  });

  it("does not read membership from the last list's panel once the pane shows another list", async () => {
    // A video list whose version names the post, then a people list's report
    // in the same pane: the people list shows no panel, so the video list's
    // version is the last one any panel showed.
    seriesRead.value = { status: 'ready', version: LIST_EVENT, items: [], moreCount: 0 };
    const { rerender } = renderDetail();
    await waitFor(() => expect(panelProps.calls.length).toBeGreaterThan(0));
    const PEOPLE = `30000:${REPORTED_PUBKEY}:crew`;
    reportCtx.event = { ...LIST_EVENT, id: '8'.repeat(64), kind: 30000, tags: [['d', 'crew'], ['p', 'a'.repeat(64)]] };
    reportCtx.target = { type: 'event', value: '8'.repeat(64) };
    rerender({
      report: { ...REPORT, id: '6'.repeat(64), tags: [['e', '8'.repeat(64)], ['p', REPORTED_PUBKEY], ['a', PEOPLE]] },
      groupTarget: { type: 'address', value: PEOPLE },
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Event deleted' })));
    await new Promise((r) => setTimeout(r, 30));

    expect(addressWrites()).toEqual([]);
  });

  it("records nothing for a series video by its author that the version shown doesn't name", async () => {
    reportCtx.event = { ...LIST_EVENT, tags: [['d', 'faves'], ['series', 'true'], ['a', `34236:${REPORTED_PUBKEY}:ep1`]] };
    reportCtx.recentPosts = [{ ...LIST_EVENT, id: POST_ID, kind: 34236, tags: [['d', 'ep2']] }];
    renderDetail();

    const { deleteWrites } = await deleteThenUndo();

    expect(deleteWrites).toEqual([]);
  });
});

// Ruling F29: a list item shows only what belongs to the list. A report can
// name the list in `a` and any event in `e`; that event, unless it is a version
// of the list, is not shown (no media, content, thread or repost original),
// only the warning and its id, and Dismiss labels nothing but the list's own
// version or author.
describe("ReportDetail: a list item never shows a report's unverified event", () => {
  const OTHER = '9'.repeat(64);
  const CRAFTED: NostrEvent = {
    id: '8'.repeat(64), pubkey: OTHER, created_at: 1751000000, kind: 34236, sig: 'b'.repeat(128),
    content: 'words from the unrelated event',
    tags: [['d', 'clip'], ['imeta', 'url https://media.example/x.mp4'], ['title', 'Unrelated title']],
  };
  const shortNote = (id: string) => {
    const note = nip19.noteEncode(id);
    return `${note.slice(0, 12)}...${note.slice(-4)}`;
  };
  const crafted = (event: NostrEvent | null, id = CRAFTED.id) => {
    reportCtx.target = { type: 'event', value: id };
    reportCtx.event = event;
    reportCtx.pubkey = OTHER;
  };

  it("shows no media, thread or tags of an event that isn't a version, only the warning and its id", () => {
    crafted(CRAFTED);
    renderDetail({ report: { ...REPORT, tags: [['e', CRAFTED.id], ['p', OTHER], ['a', ADDR]] } });

    expect(screen.queryByTestId('media-preview')).not.toBeInTheDocument();
    expect(screen.queryByTestId('thread-context')).not.toBeInTheDocument();
    expect(screen.queryByText('Reported Event Tags')).not.toBeInTheDocument();
    const alert = screen.getByText("This report's event isn't a version of this list").closest('[role="alert"]') as HTMLElement;
    expect(within(alert).getByText(shortNote(CRAFTED.id))).toBeInTheDocument();
    expect(screen.getAllByText('Event:')).toHaveLength(1);
  });

  it("shows no repost original of an event that isn't a version", () => {
    crafted({ ...CRAFTED, kind: 6, content: '', tags: [['e', 'a'.repeat(64)], ['p', OTHER]] });
    renderDetail();
    expect(screen.queryByText(/This is a Repost/)).not.toBeInTheDocument();
  });

  it("shows no episode banner for an event that isn't a version", () => {
    crafted({ ...CRAFTED, tags: [['d', 'clip'], ['a', `30005:${OTHER}:show`, '', 'series']] });
    seriesRead.value = { status: 'ready', version: { ...LIST_EVENT, pubkey: OTHER, tags: [['d', 'show'], ['series', 'true'], ['a', `34236:${OTHER}:clip`]] }, items: [], moreCount: 0 };
    renderDetail();
    expect(screen.queryByRole('region', { name: 'Episode of a series' })).not.toBeInTheDocument();
  });

  it("shows no list card for a list event that isn't a version of a people list's item", () => {
    const PEOPLE = `30000:${REPORTED_PUBKEY}:crew`;
    crafted({ ...CRAFTED, kind: 30000, tags: [['d', 'other'], ['p', OTHER]] });
    renderDetail({ groupTarget: { type: 'address', value: PEOPLE }, report: { ...REPORT, tags: [['e', CRAFTED.id], ['a', PEOPLE]] } });
    expect(screen.queryByRole('region', { name: 'Reported list' })).not.toBeInTheDocument();
  });

  it('shows no thread for an event that could not be read, so is not known to be a version, only its id', () => {
    crafted(null);
    renderDetail();
    expect(screen.queryByTestId('thread-context')).not.toBeInTheDocument();
    expect(screen.queryByTestId('media-preview')).not.toBeInTheDocument();
    // Its id, beside the "Event:" label rather than only in Technical Details.
    expect(screen.getByText('Event:').parentElement).toHaveTextContent(shortNote(CRAFTED.id));
  });

  it('says an unread event is not yet confirmed as a version', () => {
    crafted(null);
    renderDetail();
    expect(screen.getByText('Not yet confirmed as a version of this list.')).toBeInTheDocument();
  });

  // Ruling F31: the author's card is the other place the event could show.
  it("leaves the event out of the author's recent posts, and starts the card's media hidden", () => {
    crafted(CRAFTED);
    reportCtx.recentPosts = [CRAFTED, { ...CRAFTED, id: '5'.repeat(64) }];
    renderDetail();
    const card = seen.profileCard.at(-1)!;
    expect((card.stats as { recentPosts: NostrEvent[] }).recentPosts.map((p) => p.id)).toEqual(['5'.repeat(64)]);
    expect(card.hideMediaByDefault).toBe(true);
  });

  it("leaves a genuine version's author card as before", () => {
    reportCtx.recentPosts = [LIST_EVENT, { ...LIST_EVENT, id: '5'.repeat(64) }];
    renderDetail();
    const card = seen.profileCard.at(-1)!;
    expect((card.stats as { recentPosts: NostrEvent[] }).recentPosts.map((p) => p.id)).toEqual([VERSION_ID, '5'.repeat(64)]);
    expect(card.hideMediaByDefault).not.toBe(true);
  });

  it("closes the full thread when the pane moves to a report whose event isn't shown", () => {
    const { rerender } = renderDetail();
    fireEvent.click(screen.getByRole('button', { name: 'View full thread' }));
    expect(screen.getByTestId('thread-modal')).toBeInTheDocument();

    crafted(CRAFTED);
    rerender({ report: { ...REPORT, id: '6'.repeat(64), tags: [['e', CRAFTED.id], ['a', ADDR]] } });
    expect(screen.queryByTestId('thread-modal')).not.toBeInTheDocument();
    // Not even for the one render before the close lands: open, the modal
    // would read and show that event's thread.
    expect(seen.threadModalOpen).not.toContain(CRAFTED.id);

    // And it stays closed on the way back, rather than reopening on its own.
    resetContext();
    rerender({ report: REPORT });
    expect(screen.queryByTestId('thread-modal')).not.toBeInTheDocument();
  });

  it('still shows a genuine version as before', () => {
    renderDetail();
    expect(screen.getByTestId('thread-context')).toBeInTheDocument();
    expect(screen.getByTestId('media-preview').dataset.event).toBe(VERSION_ID);
    expect(screen.getByText('Reported Event Tags')).toBeInTheDocument();
    expect(screen.queryByText("This report's event isn't a version of this list")).not.toBeInTheDocument();
  });

  it.each([
    ["an event that isn't a version", () => crafted(CRAFTED)],
    ['an event that could not be read', () => crafted(null)],
  ])('Dismiss on %s labels nothing and records only the address', async (_why, setUp) => {
    setUp();
    const onDismiss = vi.fn();
    renderDetail({ onDismiss });

    dismiss();

    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(api.markAsReviewed).not.toHaveBeenCalled();
    expect(lastCalls(api.logDecision)).toEqual([
      expect.objectContaining({ targetType: 'address', targetId: ADDR, action: 'dismissed' }),
    ]);
  });

  it('Dismiss on a genuine version still labels the version', async () => {
    const onDismiss = vi.fn();
    renderDetail({ onDismiss });

    dismiss();

    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(api.markAsReviewed).toHaveBeenCalledWith('event', VERSION_ID, 'dismissed', expect.anything());
  });

  it("Dismiss on an a+p report labels no account but the list's author", async () => {
    reportCtx.target = { type: 'pubkey', value: OTHER };
    reportCtx.event = null;
    const onDismiss = vi.fn();
    renderDetail({ report: { ...REPORT, tags: [['p', OTHER], ['a', ADDR]] }, onDismiss });

    dismiss();

    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(api.markAsReviewed).not.toHaveBeenCalled();
    expect(lastCalls(api.logDecision)).toEqual([
      expect.objectContaining({ targetType: 'address', targetId: ADDR, action: 'dismissed' }),
    ]);
  });

  it("Dismiss on an a+p report naming the list's author still labels the author", async () => {
    reportCtx.target = { type: 'pubkey', value: REPORTED_PUBKEY.toUpperCase() };
    reportCtx.event = null;
    const onDismiss = vi.fn();
    renderDetail({ report: { ...REPORT, tags: [['p', REPORTED_PUBKEY], ['a', ADDR]] }, onDismiss });

    dismiss();

    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(api.markAsReviewed).toHaveBeenCalledWith('pubkey', REPORTED_PUBKEY.toUpperCase(), 'dismissed', expect.anything());
  });
});
