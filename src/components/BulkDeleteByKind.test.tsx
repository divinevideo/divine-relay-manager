import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BulkDeleteByKind } from './BulkDeleteByKind';
import { ApiError } from '@/lib/adminApi';
import { tokensFor, withAsModerator } from '@/test/adminApiMock';

const api = vi.hoisted(() => ({
  bulkModerate: vi.fn(),
  getBulkJobStatus: vi.fn(),
  getBulkKindCounts: vi.fn(),
  logDecision: vi.fn(),
}));
const toast = vi.hoisted(() => vi.fn());
const navigate = vi.hoisted(() => vi.fn());

vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));
const moderatorApi = withAsModerator(api);
vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => moderatorApi }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ toast }) }));

const PUBKEY = 'a'.repeat(64);
const MOD_TOKEN = 'moderator-login-token';
const REPORT_ID = 'f'.repeat(64);
const EVENT_ID = '1'.repeat(64);
const RERUN = "Running it again is safe; it only picks up what's left.";
const HIDDEN = "The relay doesn't list a banned or suspended account's content, so it can't be counted or deleted here.";

function job(over: Partial<Record<string, unknown>> = {}) {
  return {
    jobId: 'job-1', pubkey: PUBKEY, action: 'delete-kind', kind: 7, status: 'done',
    eventsProcessed: 3, mediaProcessed: 0, failures: [], createdAt: 't', updatedAt: 't', ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getBulkKindCounts.mockResolvedValue({ counts: { 1: 800, 7: 3 }, complete: true });
  api.bulkModerate.mockResolvedValue({ success: true, jobId: 'job-1' });
  api.getBulkJobStatus.mockResolvedValue(job());
  api.logDecision.mockResolvedValue(undefined);
});

function renderDialog(
  props: Partial<React.ComponentProps<typeof BulkDeleteByKind>> = {},
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={qc}>
      <BulkDeleteByKind pubkey={PUBKEY} getModeratorToken={() => MOD_TOKEN} {...props} />
    </QueryClientProvider>,
  );
}

function open() {
  fireEvent.click(screen.getByRole('button', { name: /Bulk Delete by Kind/i }));
}

async function openAndPickReactions() {
  open();
  fireEvent.click(await screen.findByRole('button', { name: /Reaction \(3\)/ }));
}

// While the panel says the count is loading, failed, or impossible, the kind
// chips keep their names but drop the earlier numbers, and so does Delete.
function expectNoStaleCounts() {
  expect(screen.getByRole('button', { name: 'Text Note' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Reaction' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/\(800\)|\(3\)/);
  expect(screen.getByRole('button', { name: 'Delete events' })).toBeDisabled();
}

function lastToast() {
  return toast.mock.calls[toast.mock.calls.length - 1][0] as { title: string; description: string; variant?: string; className?: string };
}

describe('BulkDeleteByKind counts', () => {
  it('shows exact counts from a complete listing, and names the kind on the button', async () => {
    renderDialog();
    await openAndPickReactions();

    expect(screen.getByText(/Found/)).toHaveTextContent('Found 3 Reaction events to delete');
    expect(screen.queryByText(/at least/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete 3 Reaction events' })).toBeEnabled();
    expect(api.getBulkKindCounts).toHaveBeenCalledWith(PUBKEY);
  });

  it('says the delete cannot be undone and that media files stay', () => {
    renderDialog();
    open();

    expect(screen.getByText(
      'Deletes every event of the chosen kind from this user on the relay. This cannot be undone. Media files are retained on the media server.',
    )).toBeInTheDocument();
  });

  it('shows counts from a cut-short listing as a lower bound, with a note', async () => {
    api.getBulkKindCounts.mockResolvedValue({ counts: { 1: 800, 7: 3 }, complete: false });
    renderDialog();
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Reaction \(3\+\)/ }));

    expect(screen.getByText(/Found/)).toHaveTextContent('Found at least 3 Reaction events to delete');
    expect(screen.getByText(/could not be listed in full/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete all Reaction events' })).toBeEnabled();
  });

  it('keeps Delete available for a kind the cut-short listing did not reach', async () => {
    api.getBulkKindCounts.mockResolvedValue({ counts: { 1: 800 }, complete: false });
    renderDialog();
    open();
    await screen.findByRole('button', { name: /Text Note \(800\+\)/ });

    // Default kind (34235) has no count, but the listing stopped short.
    expect(screen.getByText(
      'None found in the part of this account that could be listed. The delete searches this kind directly and may find more.',
    )).toBeInTheDocument();
    expect(screen.queryByText(/Found/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete all Video (Addressable) events' })).toBeEnabled();
  });

  it('disables Delete when a complete listing has no events of the kind', async () => {
    renderDialog();
    open();
    await screen.findByRole('button', { name: /Reaction \(3\)/ });

    expect(screen.getByRole('button', { name: 'Delete 0 Video (Addressable) events' })).toBeDisabled();
  });

  it('marks the selected kind chip as pressed', async () => {
    renderDialog();
    await openAndPickReactions();

    expect(screen.getByRole('button', { name: /Reaction \(3\)/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Text Note \(800\)/ })).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows the count error once, without repeating its lead-in', async () => {
    api.getBulkKindCounts.mockRejectedValue(new ApiError('Relay query failed', 502));
    renderDialog();
    open();

    expect(await screen.findByText(/Could not count this account's events/)).toHaveTextContent(
      "Could not count this account's events: Relay query failed. Delete is unavailable until the count loads.",
    );
    expect(screen.getByRole('button', { name: /^Delete/ })).toBeDisabled();
  });

  it('does not blame the relay when the count only took too long', async () => {
    api.getBulkKindCounts.mockRejectedValue(new ApiError(
      'Request to /api/bulk-moderate/kind-counts timed out after 30s. Could not reach the relay. Try again.',
      undefined, undefined, 'timeout',
    ));
    renderDialog();
    open();

    expect(await screen.findByText(/took too long/)).toHaveTextContent(
      "Counting this account's events took too long. Close and reopen this dialog to try again. Delete is unavailable until the count loads.",
    );
    expect(screen.queryByText(/Could not reach the relay/)).not.toBeInTheDocument();
  });

  it('does not retry a failed count', async () => {
    api.getBulkKindCounts.mockRejectedValue(new ApiError('Relay query failed', 502));
    // The app's default: retries on, here with no delay so a retry would be seen.
    renderDialog({}, new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } }));
    open();

    await screen.findByText(/Could not count this account's events/);
    expect(api.getBulkKindCounts).toHaveBeenCalledTimes(1);
  });

  // A recount (after a job finishes, or on a reopen) runs over the earlier
  // count. Until it answers, the dialog says it is counting, as on the first
  // load, and Delete stays off.
  it('shows counting and keeps Delete off while a recount runs over a cached count', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderDialog({}, qc);
    await openAndPickReactions();
    expect(screen.getByRole('button', { name: 'Delete 3 Reaction events' })).toBeEnabled();

    let resolveRecount: (value: unknown) => void = () => {};
    api.getBulkKindCounts.mockReturnValue(new Promise((resolve) => { resolveRecount = resolve; }));
    void qc.refetchQueries({ queryKey: ['bulk-kind-counts'] });

    expect(await screen.findByText('Counting events...')).toBeInTheDocument();
    expect(screen.queryByText(/Found/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete events' })).toBeDisabled();

    resolveRecount({ counts: { 1: 800, 7: 1 }, complete: true });

    expect(await screen.findByText(/Found/)).toHaveTextContent('Found 1 Reaction events to delete');
    expect(screen.getByRole('button', { name: 'Delete 1 Reaction events' })).toBeEnabled();
  });

  // A recount shows "Counting events..." and turns Delete off, so returning to
  // the tab must not start one. Opening the dialog and finishing a job do.
  it('does not recount when the moderator returns to the tab', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true }, mutations: { retry: false } } });
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      renderDialog({}, qc);
      await openAndPickReactions();
      expect(api.getBulkKindCounts).toHaveBeenCalledTimes(1);

      // Well past the counts' 30s stale time, then a refocus.
      nowSpy.mockReturnValue(realNow + 120_000);
      expect(qc.getQueryCache().find({ queryKey: ['bulk-kind-counts', PUBKEY] })?.isStaleByTime(30_000)).toBe(true);
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      expect(api.getBulkKindCounts).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Delete 3 Reaction events' })).toBeEnabled();
    } finally {
      nowSpy.mockRestore();
      focusManager.setFocused(undefined);
    }
  });

  // A failed refetch keeps the earlier counts in the cache. Delete must follow
  // the error it shows, not those counts.
  it('disables Delete when a later count refetch fails, even with earlier counts cached', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderDialog({}, qc);
    await openAndPickReactions();
    expect(screen.getByRole('button', { name: 'Delete 3 Reaction events' })).toBeEnabled();

    api.getBulkKindCounts.mockRejectedValue(new Error('relay unavailable'));
    await qc.refetchQueries({ queryKey: ['bulk-kind-counts'] });

    expect(await screen.findByText(/Could not count this account's events/)).toHaveTextContent(
      "Could not count this account's events: relay unavailable. Delete is unavailable until the count loads.",
    );
    expect(screen.getByRole('button', { name: /^Delete/ })).toBeDisabled();
  });

  it('shows no earlier count on the chips or Delete while a recount runs', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderDialog({}, qc);
    await openAndPickReactions();

    let resolveRecount: (value: unknown) => void = () => {};
    api.getBulkKindCounts.mockReturnValue(new Promise((resolve) => { resolveRecount = resolve; }));
    void qc.refetchQueries({ queryKey: ['bulk-kind-counts'] });

    expect(await screen.findByText('Counting events...')).toBeInTheDocument();
    expectNoStaleCounts();

    resolveRecount({ counts: { 1: 800, 7: 1 }, complete: true });

    expect(await screen.findByRole('button', { name: 'Reaction (1)' })).toBeInTheDocument();
  });

  it('shows no earlier count on the chips or Delete after a count refetch fails', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderDialog({}, qc);
    await openAndPickReactions();

    api.getBulkKindCounts.mockRejectedValue(new Error('relay unavailable'));
    await qc.refetchQueries({ queryKey: ['bulk-kind-counts'] });

    expect(await screen.findByText(/Could not count this account's events/)).toBeInTheDocument();
    expectNoStaleCounts();
  });
});

describe('BulkDeleteByKind account status', () => {
  // The relay hides every event of a banned or suspended account from REQ, so
  // its listing reads as empty. That must never look like "no events".
  it.each([
    ['banned', { isBanned: true, isSuspended: false }],
    ['suspended', { isBanned: false, isSuspended: true }],
  ])('for a %s account, says its content cannot be listed and disables Delete', async (_label, status) => {
    renderDialog(status);
    open();

    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Delete/ })).toBeDisabled();
    expect(screen.queryByText(/Found/)).not.toBeInTheDocument();
    expect(api.getBulkKindCounts).not.toHaveBeenCalled();
  });

  it('disables Delete when the account turns out to be banned after counts loaded', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const { rerender } = renderDialog({ isBanned: null }, qc);
    await openAndPickReactions();
    expect(screen.getByRole('button', { name: 'Delete 3 Reaction events' })).toBeEnabled();

    rerender(<QueryClientProvider client={qc}><BulkDeleteByKind pubkey={PUBKEY} getModeratorToken={() => MOD_TOKEN} isBanned={true} /></QueryClientProvider>);

    expect(screen.getByText(/can't be counted or deleted here/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Delete/ })).toBeDisabled();
  });

  // The usual path: counted from a report, closed, banned, reopened. The
  // cached counts must not read as what remains.
  it('shows no earlier count on the chips or Delete when reopened after a ban', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const { rerender } = renderDialog({ isBanned: null }, qc);
    await openAndPickReactions();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

    rerender(<QueryClientProvider client={qc}><BulkDeleteByKind pubkey={PUBKEY} getModeratorToken={() => MOD_TOKEN} isBanned={true} /></QueryClientProvider>);
    open();

    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
    expectNoStaleCounts();
  });

  it('does not present zero as a confirmed absence when the account status is unknown', async () => {
    renderDialog({ isBanned: null, isSuspended: null });
    open();
    await screen.findByRole('button', { name: /Reaction \(3\)/ });

    // Default kind (34235) has none in a complete listing.
    expect(screen.getByText(/No .* events found/)).toHaveTextContent(
      "No Video (Addressable) events found. If this account is banned or suspended, its content isn't listed.",
    );
    expect(screen.queryByText(/Found 0/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete 0 Video (Addressable) events' })).toBeDisabled();
  });

  it('treats a status it was not given as unknown', async () => {
    renderDialog();
    open();
    await screen.findByRole('button', { name: /Reaction \(3\)/ });

    expect(screen.getByText(/If this account is banned or suspended, its content isn't listed/)).toBeInTheDocument();
  });

  it('keeps the caveat when only one of the two statuses is known', async () => {
    renderDialog({ isBanned: false, isSuspended: null });
    open();
    await screen.findByRole('button', { name: /Reaction \(3\)/ });

    expect(screen.getByText(/If this account is banned or suspended, its content isn't listed/)).toBeInTheDocument();
  });

  it('reports zero plainly for an account known to be neither banned nor suspended', async () => {
    renderDialog({ isBanned: false, isSuspended: false });
    open();
    await screen.findByRole('button', { name: /Reaction \(3\)/ });

    expect(screen.getByText(/No .* events found/)).toHaveTextContent('No Video (Addressable) events found.');
    expect(screen.queryByText(/banned or suspended/)).not.toBeInTheDocument();
  });
});

describe('BulkDeleteByKind running a job', () => {
  it('starts a kind-scoped job carrying the report and reason, through asModerator(token)', async () => {
    api.getBulkJobStatus.mockResolvedValue(job({ status: 'running', eventsProcessed: 0 }));
    let token: string | undefined = MOD_TOKEN;
    renderDialog({ reportId: REPORT_ID, getModeratorToken: () => token });
    await openAndPickReactions();
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'spam' } });

    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));
    // An account switch after the click does not change who the job is for.
    token = 'other-account-token';

    await waitFor(() => expect(api.bulkModerate).toHaveBeenCalledWith(
      PUBKEY, 'delete-kind', 'spam', { kind: 7, reportId: REPORT_ID },
    ));
    expect(tokensFor(moderatorApi, 'bulkModerate')).toEqual([MOD_TOKEN]);
  });

  it('starts one job when Delete is clicked twice while the enqueue is pending', async () => {
    api.getBulkJobStatus.mockResolvedValue(job({ status: 'running', eventsProcessed: 0 }));
    let release: () => void = () => {};
    api.bulkModerate.mockReturnValue(new Promise((resolve) => { release = () => resolve({ success: true, jobId: 'job-1' }); }));
    renderDialog({ getModeratorToken: () => MOD_TOKEN });
    await openAndPickReactions();

    const deleteButton = screen.getByRole('button', { name: 'Delete 3 Reaction events' });
    fireEvent.click(deleteButton);
    fireEvent.click(deleteButton);
    await act(async () => { release(); });

    await screen.findByText(/closing this dialog does not stop it/i);
    expect(api.bulkModerate).toHaveBeenCalledTimes(1);
  });

  it('deletes from the confirmed account when the account changes while the enqueue is pending', async () => {
    const other = 'b'.repeat(64);
    api.getBulkJobStatus.mockResolvedValue(job({ status: 'running', eventsProcessed: 0 }));
    let release: () => void = () => {};
    api.bulkModerate.mockReturnValue(new Promise((resolve) => { release = () => resolve({ success: true, jobId: 'job-1' }); }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const view = (pubkey: string) => (
      <QueryClientProvider client={qc}>
        <BulkDeleteByKind pubkey={pubkey} getModeratorToken={() => MOD_TOKEN} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(PUBKEY));
    await openAndPickReactions();

    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    rerender(view(other));
    await act(async () => { release(); });

    await waitFor(() => expect(api.bulkModerate).toHaveBeenCalledTimes(1));
    expect(api.bulkModerate.mock.calls[0][0]).toBe(PUBKEY);
    // The job runs detached: the now-selected account is not shown as running it.
    expect(api.getBulkJobStatus).not.toHaveBeenCalled();
  });

  it('shows progress from the job status, announced to assistive tech, and says closing does not stop it', async () => {
    api.getBulkJobStatus.mockResolvedValue(job({ status: 'running', eventsProcessed: 2 }));
    renderDialog();
    await openAndPickReactions();

    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Deleted 2 of 3 events...');
    expect(screen.getByRole('progressbar', { name: 'Bulk delete progress' })).toBeInTheDocument();
    expect(screen.getByText(/closing this dialog does not stop it/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Deleting/ })).toBeDisabled();
    expect(toast).not.toHaveBeenCalled();
  });

  // The report view keeps this mounted when the moderator opens another report.
  it('routes a refused job to the age-review case of the account it was for, after the account changes', async () => {
    const other = 'b'.repeat(64);
    let refuse!: (error: Error) => void;
    api.bulkModerate.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const view = (pubkey: string) => (
      <QueryClientProvider client={qc}>
        <BulkDeleteByKind pubkey={pubkey} getModeratorToken={() => MOD_TOKEN} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(PUBKEY));
    await openAndPickReactions();

    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));
    await waitFor(() => expect(api.bulkModerate).toHaveBeenCalledTimes(1));
    rerender(view(other));
    await act(async () => { refuse(new ApiError('under age review', 409, 'Conflict', 'age_review_active')); });

    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(navigate).toHaveBeenCalledWith(`/age-review?pubkey=${PUBKEY}`);
  });

  it('routes to the age-review case when the worker refuses the job', async () => {
    api.bulkModerate.mockRejectedValue(new ApiError('under age review', 409, 'Conflict', 'age_review_active'));
    renderDialog();
    await openAndPickReactions();

    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(`/age-review?pubkey=${PUBKEY}`));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Bulk delete failed' }));
  });

  it('shows an error when the job cannot be started', async () => {
    api.bulkModerate.mockRejectedValue(new Error('queue down'));
    renderDialog();
    await openAndPickReactions();

    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Bulk delete failed', description: 'queue down', variant: 'destructive',
    })));
  });
});

describe('BulkDeleteByKind progress past the count', () => {
  it('drops "of Y" from the progress line once more than the count are deleted', async () => {
    api.getBulkJobStatus.mockResolvedValue(job({ status: 'running', eventsProcessed: 5 }));
    renderDialog();
    await openAndPickReactions();

    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Deleted 5 events...');
  });

  it('drops "of at least 0" from the progress line against an incomplete zero', async () => {
    api.getBulkKindCounts.mockResolvedValue({ counts: { 1: 800 }, complete: false });
    api.getBulkJobStatus.mockResolvedValue(job({ kind: 34235, status: 'running', eventsProcessed: 2 }));
    renderDialog();
    open();
    await screen.findByRole('button', { name: /Text Note \(800\+\)/ });

    fireEvent.click(screen.getByRole('button', { name: 'Delete all Video (Addressable) events' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Deleted 2 events...');
  });
});

describe('BulkDeleteByKind lost track of the job', () => {
  const LOST_BODY = 'It may still be running on the server. Wait a minute and reopen this dialog to check before running it again.';

  it('says it lost track, not that the job failed, and keeps Delete off', async () => {
    api.getBulkJobStatus
      .mockResolvedValueOnce(job({ status: 'running', eventsProcessed: 1 }))
      .mockRejectedValue(new ApiError('Service Unavailable', 503));
    renderDialog();
    await openAndPickReactions();

    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: 'Lost track of the bulk delete', description: LOST_BODY }), { timeout: 4000 });
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Bulk delete failed' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Lost track of the bulk delete')).toBeInTheDocument();
    expect(within(dialog).getByText(LOST_BODY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete 3 Reaction events' })).toBeDisabled();
  });

  it('"Check again" re-reads the job and reports its real outcome', async () => {
    api.getBulkJobStatus.mockRejectedValueOnce(new ApiError('Service Unavailable', 503));
    renderDialog();
    await openAndPickReactions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));
    const checkAgain = await screen.findByRole('button', { name: 'Check again' });

    fireEvent.click(checkAgain);

    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: 'Bulk delete complete', description: 'Deleted 3 Reaction events' }));
    expect(screen.queryByText('Lost track of the bulk delete')).not.toBeInTheDocument();
  });
});

describe('BulkDeleteByKind outcomes', () => {
  async function runWith(jobOver: Partial<Record<string, unknown>>, props: Partial<React.ComponentProps<typeof BulkDeleteByKind>> = {}) {
    api.getBulkJobStatus.mockResolvedValue(job(jobOver));
    const view = renderDialog(props);
    await openAndPickReactions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    return view;
  }

  it('reports a complete job as done and closes', async () => {
    const onComplete = vi.fn();
    await runWith({}, { onComplete });

    expect(lastToast()).toEqual({ title: 'Bulk delete complete', description: 'Deleted 3 Reaction events' });
    expect(onComplete).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('says what was no longer listed when a clean job deleted fewer than the exact count', async () => {
    await runWith({ eventsProcessed: 1 });

    expect(lastToast()).toEqual({
      title: 'Bulk delete complete',
      description: 'Deleted 1 of 3 Reaction events. 2 were no longer listed: already deleted, or hidden because the account is now banned or suspended.',
    });
  });

  it('reports a clean job on a regular kind that deleted more than the count plainly', async () => {
    await runWith({ eventsProcessed: 5 });

    // Kind 7 has no versions; the extra were posted after the count.
    expect(lastToast()).toEqual({ title: 'Bulk delete complete', description: 'Deleted 5 Reaction events' });
  });

  it('counts older versions in a clean job on a replaceable kind that deleted more than the count', async () => {
    api.getBulkKindCounts.mockResolvedValue({ counts: { 0: 1, 7: 3 }, complete: true });
    api.getBulkJobStatus.mockResolvedValue(job({ kind: 0, eventsProcessed: 4 }));
    renderDialog();
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Profile Metadata \(1\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 1 Profile Metadata events' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());

    expect(lastToast()).toEqual({
      title: 'Bulk delete complete',
      description: 'Deleted 4 Profile Metadata events, including older versions of edited events.',
    });
  });

  // "Deleted 20 of 1" reads as nonsense: past the count, or against an
  // incomplete zero, the total is left off.
  it('drops "of Y" from a partial outcome that deleted more than the count', async () => {
    await runWith({ status: 'failed', eventsProcessed: 5, failures: ['job:boom'] });

    expect(lastToast().description).toBe(`Deleted 5 Reaction events. ${RERUN} Reason: boom`);
  });

  it('drops "of at least 0" from a partial outcome against an incomplete zero', async () => {
    api.getBulkKindCounts.mockResolvedValue({ counts: { 1: 800 }, complete: false });
    api.getBulkJobStatus.mockResolvedValue(job({ kind: 34235, status: 'failed', eventsProcessed: 0, failures: ['job:boom'] }));
    renderDialog();
    open();
    await screen.findByRole('button', { name: /Text Note \(800\+\)/ });
    fireEvent.click(screen.getByRole('button', { name: 'Delete all Video (Addressable) events' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());

    expect(lastToast().description).toBe(`Deleted 0 Video (Addressable) events. ${RERUN} Reason: boom`);
  });

  it('shows the dialog\'s account-scoped enumeration failures without the prefix', async () => {
    await runWith({
      eventsProcessed: 3,
      failures: [`enumeration:${PUBKEY}:still finding events after 20 sweeps; older versions may remain`],
    });

    expect(lastToast().description).toBe(
      `Deleted 3 of 3 Reaction events. ${RERUN} 1 failed or could not be listed: still finding events after 20 sweeps; older versions may remain`,
    );
  });

  it('reports a job that finished with failures without saying it is done, and says a re-run is safe', async () => {
    await runWith({ eventsProcessed: 1, failures: [`event:${EVENT_ID}:banevent failed`, '+1 more'] });

    expect(lastToast()).toEqual({
      title: 'Bulk delete finished with issues',
      description: `Deleted 1 of 3 Reaction events. ${RERUN} 2 failed or could not be listed: event ${EVENT_ID} failed: banevent failed; 1 more problem was not stored`,
      variant: 'destructive',
      className: '[overflow-wrap:anywhere]',
    });
    // The dialog stays open with the outcome.
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Bulk delete finished with issues')).toBeInTheDocument();
  });

  // The outcome panel describes one job: its count can't come from a later
  // attempt that never became a job.
  it('keeps the first job\'s count in its outcome when a second start fails', async () => {
    await runWith({ eventsProcessed: 2, failures: [`event:${EVENT_ID}:banevent failed`] });
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(/^Deleted 2 of 3 Reaction events\./)).toBeInTheDocument();
    api.bulkModerate.mockRejectedValue(new Error('queue down'));

    fireEvent.click(screen.getByRole('button', { name: /Text Note \(800\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 800 Text Note events' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Bulk delete failed' })));

    expect(within(dialog).getByText(/^Deleted 2 of 3 Reaction events\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/of 800/)).not.toBeInTheDocument();
  });

  // While a second start is in flight, the first job's count belongs to no job
  // the status line describes.
  it('does not name the previous job\'s count while a second start is pending', async () => {
    await runWith({ eventsProcessed: 2, failures: [`event:${EVENT_ID}:banevent failed`] });
    let resolveStart: (value: unknown) => void = () => {};
    api.bulkModerate.mockReturnValue(new Promise((resolve) => { resolveStart = resolve; }));

    fireEvent.click(screen.getByRole('button', { name: /Text Note \(800\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 800 Text Note events' }));

    expect(await screen.findByRole('status')).toHaveTextContent(/^Deleted 0 events\.\.\.$/);
    api.getBulkJobStatus.mockResolvedValue(job({ status: 'running', eventsProcessed: 0 }));
    resolveStart({ success: true, jobId: 'job-2' });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Deleted 0 of 800 events\.\.\.$/));
  });

  // A full 64-hex id is one unbroken token. `break-word` does not lower an
  // element's min-content width and `anywhere` does, so only `anywhere` lets
  // the dialog's grid and the toast wrap the id at phone width instead of
  // pushing content off-screen. (jsdom has no layout; this pins the rule, and
  // the layout was checked in a browser at 390px.)
  it('lets a failure detail with a full event id wrap anywhere in the dialog and the toast, never truncated', async () => {
    await runWith({ eventsProcessed: 1, failures: [`event:${EVENT_ID}:banevent failed`] });

    const detail = within(screen.getByRole('alertdialog')).getByText(new RegExp(`event ${EVENT_ID} failed`));
    expect(detail.className).toContain('[overflow-wrap:anywhere]');
    expect(detail.textContent).toContain(EVENT_ID);
    expect(lastToast().className).toContain('[overflow-wrap:anywhere]');
    expect(lastToast().description).toContain(EVENT_ID);
  });

  it('counts the overflow marker when it reports how many failed', async () => {
    await runWith({ eventsProcessed: 0, failures: [`event:${EVENT_ID}:boom`, '+60 more'] });

    expect(lastToast().description).toMatch(/61 failed or could not be listed/);
  });

  it('reports a job that stopped early as stopped, with what it got through, in plain words', async () => {
    await runWith({ status: 'failed', eventsProcessed: 1, failures: ['job:abandoned (no terminal update; worker likely evicted mid-run)'] });

    expect(lastToast()).toEqual({
      title: 'Bulk delete stopped early',
      description: `Deleted 1 of 3 Reaction events. ${RERUN} Reason: the server stopped reporting progress`,
      variant: 'destructive',
      className: '[overflow-wrap:anywhere]',
    });
  });

  // The worker records why a job stopped as its `job:` entry, after any per-event
  // failures and in the last slot of a full list.
  it.each([
    ['after earlier failures', [`event:${EVENT_ID}:relay refused`, `event:${'2'.repeat(64)}:relay refused`, 'job:Relay query timed out before EOSE']],
    ['in a full list', [...Array.from({ length: 49 }, (_, i) => `event:${i}:relay refused`), 'job:Relay query timed out before EOSE', '+12 more']],
  ])('gives a stopped job\'s own stop reason as its Reason, %s', async (_label, failures) => {
    await runWith({ status: 'failed', eventsProcessed: 1, failures });

    expect(lastToast().description).toBe(`Deleted 1 of 3 Reaction events. ${RERUN} Reason: Relay query timed out before EOSE`);
  });

  it('falls back to its first failures for a stopped job with no stop reason recorded', async () => {
    await runWith({ status: 'failed', eventsProcessed: 1, failures: [`event:${EVENT_ID}:relay refused`] });

    expect(lastToast().description).toBe(`Deleted 1 of 3 Reaction events. ${RERUN} Reason: event ${EVENT_ID} failed: relay refused`);
  });

  it('uses "at least" for the total when the count was not exact', async () => {
    api.getBulkKindCounts.mockResolvedValue({ counts: { 7: 3 }, complete: false });
    api.getBulkJobStatus.mockResolvedValue(job({ status: 'failed', eventsProcessed: 1, failures: ['job:boom'] }));
    renderDialog();
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Reaction \(3\+\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete all Reaction events' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());

    expect(lastToast().description).toMatch(/^Deleted 1 of at least 3 Reaction events\./);
  });

  // A lower bound supports neither "no longer listed" nor "older versions".
  it.each([
    ['fewer', 1],
    ['more', 5],
  ])('reports a clean job against a non-exact count plainly (%s than counted)', async (_label, deleted) => {
    api.getBulkKindCounts.mockResolvedValue({ counts: { 7: 3 }, complete: false });
    api.getBulkJobStatus.mockResolvedValue(job({ eventsProcessed: deleted }));
    renderDialog();
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Reaction \(3\+\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete all Reaction events' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());

    expect(lastToast()).toEqual({ title: 'Bulk delete complete', description: `Deleted ${deleted} Reaction events` });
  });

  // A hidden account changes the wording of a real failure, never its weight:
  // only a clean job on a hidden account reads neutral.
  it.each([
    ['stopped early', { status: 'failed', failures: ['job:boom'] }, 'Bulk delete stopped early', `Deleted 1 of 3 Reaction events. ${HIDDEN} Reason: boom`],
    ['finished with issues', { status: 'done', failures: [`event:${EVENT_ID}:boom`] }, 'Bulk delete finished with issues', `Deleted 1 of 3 Reaction events. ${HIDDEN} 1 failed or could not be listed: event ${EVENT_ID} failed: boom`],
  ])('keeps a job that %s on a now-hidden account an error, with the banned/suspended message in place of "re-run"', async (_label, over, title, description) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    api.getBulkJobStatus.mockResolvedValue(job({ status: 'running', eventsProcessed: 1 }));
    const { rerender } = renderDialog({ isBanned: null }, qc);
    await openAndPickReactions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));
    await screen.findByRole('status');
    api.getBulkJobStatus.mockResolvedValue(job({ eventsProcessed: 1, ...over }));

    rerender(<QueryClientProvider client={qc}><BulkDeleteByKind pubkey={PUBKEY} getModeratorToken={() => MOD_TOKEN} isBanned={true} /></QueryClientProvider>);

    await waitFor(() => expect(toast).toHaveBeenCalled(), { timeout: 4000 });
    expect(lastToast()).toEqual({ title, description, variant: 'destructive', className: '[overflow-wrap:anywhere]' });
    const panelTitle = within(screen.getByRole('alertdialog')).getByText(title);
    expect(panelTitle).toHaveClass('text-destructive');
    expect(panelTitle.parentElement).toHaveClass('border-destructive/50');
  });

  // Once the account is hidden, the relay lists none of its events, so the
  // job's remaining reads come back empty and it can end clean with events
  // left. Those are hidden, not deleted, so it must not read as complete.
  async function finishCleanAfterBan(counts: { counts: Record<number, number>; complete: boolean }, deleteLabel: string, deleted: number) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    api.getBulkKindCounts.mockResolvedValue(counts);
    api.getBulkJobStatus.mockResolvedValue(job({ status: 'running', eventsProcessed: 1 }));
    const { rerender } = renderDialog({ isBanned: null }, qc);
    open();
    fireEvent.click(await screen.findByRole('button', { name: /^Reaction \(3\+?\)$/ }));
    fireEvent.click(screen.getByRole('button', { name: deleteLabel }));
    await screen.findByRole('status');
    api.getBulkJobStatus.mockResolvedValue(job({ eventsProcessed: deleted }));

    rerender(<QueryClientProvider client={qc}><BulkDeleteByKind pubkey={PUBKEY} getModeratorToken={() => MOD_TOKEN} isBanned={true} /></QueryClientProvider>);

    await waitFor(() => expect(toast).toHaveBeenCalled(), { timeout: 4000 });
  }

  // Neutral, like the clean shortfall: not a success, but nothing failed.
  function expectHiddenNotComplete(description: string) {
    expect(lastToast()).toEqual({ title: 'Bulk delete finished, but the account is now hidden', description });
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(description)).toBeInTheDocument();
    const panelTitle = within(dialog).getByText('Bulk delete finished, but the account is now hidden');
    expect(panelTitle).not.toHaveClass('text-destructive');
    expect(panelTitle.parentElement).not.toHaveClass('border-destructive/50');
    expect(dialog).not.toHaveTextContent(/complete/i);
  }

  it('does not call a clean job complete when the account was hidden during it (cut-short count)', async () => {
    await finishCleanAfterBan({ counts: { 7: 3 }, complete: false }, 'Delete all Reaction events', 2);

    expectHiddenNotComplete(`Deleted 2 of at least 3 Reaction events. ${HIDDEN}`);
  });

  it('does not call a clean job complete when the account was hidden during it (exact count)', async () => {
    await finishCleanAfterBan({ counts: { 1: 800, 7: 3 }, complete: true }, 'Delete 3 Reaction events', 3);

    expectHiddenNotComplete(`Deleted 3 of 3 Reaction events. ${HIDDEN}`);
  });

  it('names the started kind when the finished job does not report one (an older worker)', async () => {
    await runWith({ kind: undefined, status: 'failed', eventsProcessed: 0, failures: ['job:abandoned (no terminal update; worker likely evicted mid-run)'] });

    expect(lastToast().description).toMatch(/^Deleted 0 of 3 Reaction events\./);
    const panelTitle = within(screen.getByRole('alertdialog')).getByText('Bulk delete stopped early');
    expect(panelTitle).toHaveClass('text-destructive');
    expect(panelTitle.parentElement).toHaveClass('border-destructive/50');
  });
});

// The report pane withholds it while it hasn't confirmed this is the right
// account, and keeps it mounted so a job already running is still followed.
describe('BulkDeleteByKind withheld', () => {
  const qc = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  function renderSwitchable(client: QueryClient) {
    const view = (withheld: boolean) => (
      <QueryClientProvider client={client}>
        <BulkDeleteByKind pubkey={PUBKEY} getModeratorToken={() => MOD_TOKEN} withheld={withheld} />
      </QueryClientProvider>
    );
    const { rerender, container } = render(view(false));
    return { container, withhold: (withheld: boolean) => rerender(view(withheld)) };
  }

  it('renders nothing and reads no counts', () => {
    const { container } = renderDialog({ withheld: true });
    expect(container).toBeEmptyDOMElement();
    expect(api.getBulkKindCounts).not.toHaveBeenCalled();
  });

  it('closes an open dialog, and does not bring it back when it is offered again', async () => {
    const { withhold } = renderSwitchable(qc());
    await openAndPickReactions();
    withhold(true);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bulk Delete by Kind/i })).not.toBeInTheDocument();
    withhold(false);
    expect(screen.getByRole('button', { name: /Bulk Delete by Kind/i })).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('does not read the counts again while withheld', async () => {
    const client = qc();
    const { withhold } = renderSwitchable(client);
    await openAndPickReactions();
    expect(api.getBulkKindCounts).toHaveBeenCalledTimes(1);
    withhold(true);
    await act(async () => { await client.invalidateQueries(); });
    expect(api.getBulkKindCounts).toHaveBeenCalledTimes(1);
  });

  it('still follows a job it started, to its end', async () => {
    api.getBulkJobStatus.mockResolvedValueOnce(job({ status: 'running', eventsProcessed: 0 })).mockResolvedValue(job());
    const { withhold } = renderSwitchable(qc());
    await openAndPickReactions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));
    await waitFor(() => expect(api.bulkModerate).toHaveBeenCalledTimes(1));
    withhold(true);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Bulk delete complete' })), { timeout: 4000 });
  });
});

// Inside a list's report item, a delete that changed something is recorded on the
// list's address too, so the item leaves the queue.
describe('BulkDeleteByKind inside a list item', () => {
  const ADDR = '30005:' + 'a1'.repeat(32) + ':faves';
  const SERIES = "Action applied; the list's report item was not marked handled";
  const addressWrites = () => api.logDecision.mock.calls.map(([p]) => p);
  // A clean job closes the dialog after its outcome; wait for that, so the state
  // updates it causes land inside act().
  const closed = () => waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

  async function run(jobOver: Partial<Record<string, unknown>> = {}, props: Partial<React.ComponentProps<typeof BulkDeleteByKind>> = {}) {
    api.getBulkJobStatus.mockResolvedValue(job(jobOver));
    const view = renderDialog({ seriesAddress: ADDR, reportId: REPORT_ID, ...props });
    await openAndPickReactions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));
    // The enqueue's pending state reaches React a tick after the click; waiting
    // for the job to be polled keeps that update inside act().
    await waitFor(() => expect(api.getBulkJobStatus).toHaveBeenCalled());
    return view;
  }

  it('records bulk_delete_kind on the address once, with the login taken at the click', async () => {
    await run();

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    expect(addressWrites()[0]).toMatchObject({ targetType: 'address', targetId: ADDR, action: 'bulk_delete_kind', reportId: REPORT_ID });
    expect(tokensFor(moderatorApi, 'logDecision')).toEqual([MOD_TOKEN]);
    await closed();
  });

  it('records the report the delete was started from, even if the pane moves to another report', async () => {
    let finish!: () => void;
    api.getBulkJobStatus.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(job()); }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const view = (reportId: string) => (
      <QueryClientProvider client={qc}>
        <BulkDeleteByKind pubkey={PUBKEY} getModeratorToken={() => MOD_TOKEN} seriesAddress={ADDR} reportId={reportId} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(REPORT_ID));
    await openAndPickReactions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));
    await waitFor(() => expect(api.getBulkJobStatus).toHaveBeenCalled());

    // Another report by the same author is now on screen when the job finishes.
    rerender(view('e'.repeat(64)));
    await act(async () => { finish(); });

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    expect(addressWrites()[0]).toMatchObject({ reportId: REPORT_ID });
    await closed();
  });

  it('logs, rather than leaks, a failure while completing the job', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onComplete = vi.fn(() => { throw new Error('host refresh broke'); });
    await run({}, { onComplete });

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('completing the job failed'), expect.any(Error)));
    error.mockRestore();
    await closed();
  });

  it('shows the outcome and refreshes the host only after the address write has landed', async () => {
    let settle!: () => void;
    api.logDecision.mockImplementation(() => new Promise<void>((resolve) => { settle = resolve; }));
    const onComplete = vi.fn();
    await run({}, { onComplete });

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(onComplete).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();

    // While the list address write is pending, Delete stays disabled against
    // the stale pre-job count so a second job cannot be started.
    const deleteBtn = screen.getByRole('button', { name: /Deleting/i });
    expect(deleteBtn).toBeDisabled();
    expect(screen.getByRole('button', { name: /Reaction \(3\)/ })).toBeDisabled();
    expect(screen.getByLabelText('Reason')).toBeDisabled();
    fireEvent.click(deleteBtn);
    expect(api.bulkModerate).toHaveBeenCalledTimes(1);

    await act(async () => { settle(); });
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    await closed();
  });

  it('re-enables Delete on a partial failure only after the address write settles and recount finishes', async () => {
    let settleAddress!: () => void;
    api.logDecision.mockImplementation(() => new Promise<void>((resolve) => { settleAddress = resolve; }));
    let resolveRecount!: (v: { counts: Record<number, number>; complete: boolean }) => void;
    api.getBulkKindCounts
      .mockResolvedValueOnce({ counts: { 1: 800, 7: 3 }, complete: true })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRecount = resolve; }));

    await run({ status: 'done', eventsProcessed: 1, failures: ['event:' + EVENT_ID + ':boom'] });

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    // Still disabled while address write is pending.
    expect(screen.getByRole('button', { name: /Deleting/i })).toBeDisabled();
    expect(api.getBulkKindCounts).toHaveBeenCalledTimes(1);

    // Address write settles -> recount starts, keeping Delete disabled until fresh count arrives.
    await act(async () => { settleAddress(); });
    await waitFor(() => expect(api.getBulkKindCounts).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Delete events' })).toBeDisabled();

    // Fresh count arrives -> Delete re-enables with the updated count.
    await act(async () => { resolveRecount({ counts: { 1: 800, 7: 2 }, complete: true }); });
    const reenabled = await screen.findByRole('button', { name: 'Delete 2 Reaction events' });
    expect(reenabled).toBeEnabled();
  });

  it('keeps the outcome, and its severity, when the address write fails', async () => {
    api.logDecision.mockRejectedValue(new Error('down'));
    await run({ failures: ['event:' + EVENT_ID + ':boom'] });

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toMatchObject({ title: SERIES, variant: 'destructive' });
    expect(lastToast().description).toContain('Bulk delete finished with issues');
    await waitFor(() => expect(api.getBulkKindCounts).toHaveBeenCalledTimes(2));
  });

  it('records a job that failed after it deleted something', async () => {
    await run({ status: 'failed', eventsProcessed: 2, failures: ['job:boom'] });

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.getBulkKindCounts).toHaveBeenCalledTimes(2));
  });

  it('records nothing for a finished job whose every ban failed', async () => {
    // Fails if the gate reads the job's status rather than its successful bans.
    await run({ status: 'done', eventsProcessed: 0, failures: ['event:' + EVENT_ID + ':boom'] });

    await waitFor(() => expect(toast).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(api.logDecision).not.toHaveBeenCalled();
    await waitFor(() => expect(api.getBulkKindCounts).toHaveBeenCalledTimes(2));
  });

  it('records a finished job that deleted some of its events', async () => {
    await run({ status: 'done', eventsProcessed: 1, failures: ['event:' + EVENT_ID + ':boom'] });

    await waitFor(() => expect(api.logDecision).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.getBulkKindCounts).toHaveBeenCalledTimes(2));
  });

  it('records nothing for a job that failed before it deleted anything', async () => {
    await run({ status: 'failed', eventsProcessed: 0, mediaProcessed: 0, failures: ['job:boom'] });

    await waitFor(() => expect(toast).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(api.logDecision).not.toHaveBeenCalled();
    await waitFor(() => expect(api.getBulkKindCounts).toHaveBeenCalledTimes(2));
  });

  it('without a seriesAddress, records nothing on an address', async () => {
    api.getBulkJobStatus.mockResolvedValue(job());
    renderDialog();
    await openAndPickReactions();
    fireEvent.click(screen.getByRole('button', { name: 'Delete 3 Reaction events' }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Bulk delete complete' })));
    expect(api.logDecision).not.toHaveBeenCalled();
  });
});

