// ABOUTME: Pins what a moderator's action inside a list's report item records: the version's
// ABOUTME: own decision, and the list's address, which is what the queue groups by.

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ReportDetail } from './ReportDetail';
import type { NostrEvent } from '@nostrify/nostrify';
import { moderationStatusMock } from '@/test/moderationStatusMock';
import { withAsModerator } from '@/test/adminApiMock';
import { isHumanHandling } from '../../shared/handling';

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
}));

vi.mock('@/components/AccountTypeBadge', () => ({ AccountTypeLabel: () => null }));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => withAsModerator(api) }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ toast }) }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { pubkey: MOD_PUBKEY }, getModeratorToken: () => 'moderator-login-token' }),
}));
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ config: { relayUrl: 'wss://relay.example' } }),
}));
vi.mock('@/hooks/useModerationStatus', () => ({
  useModerationStatus: () => moderationStatusMock({ isUserBanned: false, isEventGone: false }),
}));
vi.mock('@/hooks/useBannedEvent', () => ({ useBannedEvent: () => ({ data: null, isLoading: false }) }));
vi.mock('@/hooks/useUserSummary', () => ({ useUserSummary: () => ({ data: null, isLoading: false }) }));
vi.mock('@/hooks/useSeries', () => ({ useSeries: () => ({ status: 'error' }) }));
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
  tags: [['d', 'faves'], ['title', 'Best clips']],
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
vi.mock('@/hooks/useReportContext', () => ({
  useReportContext: () => ({
    target: { type: 'event', value: VERSION_ID },
    thread: { event: LIST_EVENT, ancestors: [], replies: [] },
    threadLoading: false,
    accountCheck: 'confirmed',
    reportedUser: { profile: undefined, pubkey: REPORTED_PUBKEY, isFunnelcakeUser: false },
    userStats: undefined,
    isLoading: false,
    error: null,
    relayHint: undefined,
    reportTags: REPORT.tags,
  }),
}));

vi.mock('@/components/ThreadContext', () => ({ ThreadContext: () => null }));
vi.mock('@/components/UserProfileCard', () => ({
  UserProfileCard: ({ onDeleteEvent }: { onDeleteEvent?: (eventId: string) => void }) => (
    onDeleteEvent ? <button onClick={() => onDeleteEvent('7'.repeat(64))}>Delete recent post</button> : null
  ),
}));
vi.mock('@/components/AISummary', () => ({ AISummary: () => null }));
vi.mock('@/components/HiveAIReport', () => ({ HiveAIReport: () => null }));
vi.mock('@/components/AIDetectionReport', () => ({ AIDetectionReport: () => null }));
vi.mock('@/components/MediaPreview', () => ({ MediaPreview: () => null }));
vi.mock('@/components/ThreadModal', () => ({ ThreadModal: () => null }));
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

function renderDetail(props: Partial<React.ComponentProps<typeof ReportDetail>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <ReportDetail
          report={REPORT}
          groupTarget={{ type: 'address', value: ADDR }}
          {...props}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { invalidate };
}

function dismiss() {
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss Report' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Dismiss Report' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  seen.eventActions.length = 0;
  seen.userActions.length = 0;
  seen.bulkDelete.length = 0;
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
  });

  it("keeps Dismiss's own toast when only the version write fails", async () => {
    api.logDecision.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(undefined);
    renderDetail();

    dismiss();

    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      title: 'Marked as false positive',
      description: 'A resolution label has been created; audit log not recorded',
    }));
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

  it('offers Reopen for handling recorded only on the address', async () => {
    rows.address = [{ id: 5, action: 'ban_event', created_at: '2026-10-02 10:00:00', target_type: 'address', target_id: ADDR, moderator_pubkey: MOD_PUBKEY }];
    renderDetail();

    expect(await screen.findByRole('button', { name: /reopen/i })).toBeInTheDocument();
    expect(screen.getByText(/Last action: ban event/)).toBeInTheDocument();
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
      run: async () => async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Delete recent post' }));
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Event deleted' })));
        const { action } = toast.mock.calls.find(([arg]) => arg.title === 'Event deleted')![0] as {
          action: React.ReactElement<{ onClick: () => Promise<void> }>;
        };
        // The delete writes its own audit rows; only the undo is under test.
        await new Promise((r) => setTimeout(r, 30));
        api.logDecision.mockClear();
        toast.mockClear(); // what the delete said is not what the undo says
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

  describe.each(sites)('$name', ({ name, action, run, called }) => {
    it('records on the address once, after the action, and not on the event', async () => {
      const click = await run();
      renderDetail();

      await click();

      await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(called()).toHaveBeenCalledTimes(1);
      expect(api.logDecision).toHaveBeenCalledTimes(1);
      expect(lastCalls(api.logDecision)[0]).toMatchObject({ targetType: 'address', targetId: ADDR, action });
    });

    it('refreshes the queue only after the address write has landed', async () => {
      const click = await run();
      let settle!: () => void;
      api.logDecision.mockImplementation(() => new Promise<void>((resolve) => { settle = resolve; }));
      const { invalidate } = renderDetail();
      // Look at the refreshes after the action has finished and its address write is out.
      // A button's click starts the mutation, whose first state update (the
      // button showing it is working) lands right after the click, so the click
      // is made inside act(). The Undo is a toast action that waits on the held
      // write, so it is not awaited here.
      const pending = name === 'Undo delete'
        ? click()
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
