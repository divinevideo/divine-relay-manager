// ABOUTME: Which account the report pane acts on. The p tag is the reporter's claim and
// ABOUTME: isn't verified, so the post's author is read from the post itself.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { TooltipProvider } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import type { ModerationStatus } from '@/hooks/useModerationStatus';
import { nip19 } from 'nostr-tools';
import { withAsModerator } from '@/test/adminApiMock';
import { moderationStatusMock } from '@/test/moderationStatusMock';
import { ReportDetail } from './ReportDetail';

const AUTHOR = 'd'.repeat(64);
const NAMED = '7'.repeat(64);
const POST_ID = 'c'.repeat(64);

const api = vi.hoisted(() => ({
  banPubkey: vi.fn(),
  suspendPubkey: vi.fn(),
  deleteEvent: vi.fn(),
  getActiveAgeReviewCase: vi.fn(),
  listTimedSuspensions: vi.fn(),
  logDecision: vi.fn(),
  callRelayRpc: vi.fn(),
  listBannedPubkeys: vi.fn(),
  listBannedEvents: vi.fn(),
  listSuspendedPubkeys: vi.fn(),
  verifyPubkeyBanned: vi.fn(),
  verifyEventDeleted: vi.fn(),
  viewSuspendedPost: vi.fn(),
}));
const query = vi.hoisted(() => vi.fn());
// Accounts with one past action each.
const history = vi.hoisted(() => ({ accounts: [] as string[] }));
const status = vi.hoisted(() => ({ value: {} as Partial<ModerationStatus>, real: false }));
const profile = vi.hoisted(() => ({ name: undefined as string | undefined }));

vi.mock('@nostrify/react', async (orig) => ({ ...(await orig<typeof import('@nostrify/react')>()), useNostr: () => ({ nostr: { query } }) }));
vi.mock('@/lib/funnelcakeApi', () => ({ fetchFunnelcakeEvent: async () => null }));
vi.mock('@/hooks/useAdminApi', () => {
  const moderatorApi = withAsModerator(api);
  return { useAdminApi: () => moderatorApi, useApiUrl: () => 'https://api.example' };
});
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { pubkey: 'e'.repeat(64) }, getModeratorToken: () => 'moderator-login-token' }),
}));
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ config: { relayUrl: 'wss://relay.example', apiUrl: 'https://api.example' } }),
}));
vi.mock('@/hooks/useDecisionLog', () => ({
  useDecisionLog: (target?: string | null) => {
    const decisions = target && history.accounts.includes(target)
      ? [{ id: 1, target_type: 'pubkey', target_id: target, action: 'suspend_user', reason: `History of ${target}`, created_at: '2026-01-01 00:00:00' }] : [];
    return { hasDecisions: decisions.length > 0, decisions, isPending: false, error: null, refetch: vi.fn() };
  },
}));
vi.mock('@/hooks/useModerationStatus', async (orig) => {
  const { useModerationStatus: liveStatus } = await orig<typeof import('@/hooks/useModerationStatus')>();
  return {
    useModerationStatus: (...args: Parameters<typeof liveStatus>) =>
      status.real ? liveStatus(...args) : moderationStatusMock(status.value),
  };
});
vi.mock('@/hooks/useDivineSession', () => ({
  useDivineSession: () => ({
    isSignedIn: true, isResolving: false, pubkey: 'e'.repeat(64),
    getModeratorToken: () => 'moderator-login-token', startLogin: vi.fn(),
  }),
}));
vi.mock('@/hooks/useUserSummary', () => ({ useUserSummary: () => ({ data: null, isLoading: false }) }));
vi.mock('@/hooks/useMediaStatus', () => ({ useMediaStatus: () => ({ results: [] }) }));
vi.mock('@/hooks/useAuthor', () => ({ useAuthor: () => ({ data: profile.name ? { metadata: { name: profile.name } } : undefined, isLoading: false, error: null }) }));
vi.mock('@/hooks/useUserStats', () => ({ useUserStats: () => ({ data: undefined, isLoading: false, error: null }) }));
vi.mock('@/components/AccountTypeBadge', () => ({ AccountTypeLabel: () => null }));
vi.mock('@/components/UserProfileCard', () => ({
  UserProfileCard: ({ pubkey, onDeleteEvent }: { pubkey?: string | null; onDeleteEvent?: (id: string) => void }) => (
    <>
      <div data-testid="reported-user">{pubkey}</div>
      {onDeleteEvent && <button onClick={() => onDeleteEvent('9'.repeat(64))}>Delete recent post</button>}
    </>
  ),
}));
vi.mock('@/components/RelatedReportsCard', () => ({ RelatedReportsCard: () => null }));
vi.mock('@/components/LinkedTicketPanel', () => ({ LinkedTicketPanel: () => null }));
vi.mock('@/components/AISummary', () => ({ AISummary: () => null }));
vi.mock('@/components/HiveAIReport', () => ({ HiveAIReport: () => null }));
vi.mock('@/components/AIDetectionReport', () => ({ AIDetectionReport: () => null }));
vi.mock('@/components/MediaPreview', () => ({ MediaPreview: () => null }));
vi.mock('@/components/ThreadModal', () => ({ ThreadModal: () => null }));
// Holds an open state of its own, as the real one's dialog does, and a job it
// follows. Withheld, it closes the dialog and shows nothing, as the real one.
vi.mock('@/components/BulkDeleteByKind', async () => {
  const { useState } = await import('react');
  return {
    BulkDeleteByKind: ({ pubkey, withheld }: { pubkey: string; withheld?: boolean }) => {
      const [open, setOpen] = useState(false);
      const [job, setJob] = useState(false);
      if (withheld && open) setOpen(false);
      if (withheld) return null;
      return (
        <>
          <button onClick={() => setOpen(true)}>Bulk Delete by Kind</button>
          {open && <div>bulk dialog for {pubkey}<button onClick={() => setJob(true)}>Start bulk job</button></div>}
          {job && <div>bulk job for {pubkey}</div>}
        </>
      );
    },
  };
});
vi.mock('@/components/ReporterCard', () => ({ ReporterInline: () => null }));
vi.mock('@/components/UserIdentifier', () => ({ UserIdentifier: () => null }));

const REPORT: NostrEvent = {
  id: 'f'.repeat(64),
  pubkey: 'a'.repeat(64),
  created_at: 1751000000,
  kind: 1984,
  tags: [['e', POST_ID, 'spam'], ['p', NAMED, 'spam']],
  content: 'spam',
  sig: 'b'.repeat(128),
};
const POST: NostrEvent = { ...REPORT, id: POST_ID, pubkey: AUTHOR, kind: 1, tags: [], content: 'the reported post' };

beforeEach(() => {
  vi.clearAllMocks();
  status.value = {};
  profile.name = undefined;
  status.real = false;
  history.accounts = [];
  query.mockResolvedValue([]);
  api.callRelayRpc.mockRejectedValue(new Error('not banned'));
  api.banPubkey.mockResolvedValue({ unconfirmed: null });
  api.deleteEvent.mockResolvedValue({ success: true });
  api.getActiveAgeReviewCase.mockResolvedValue({ success: true, case: null });
  api.listTimedSuspensions.mockResolvedValue({ suspensions: [], autoLift: true });
});
afterEach(cleanup);

let client: QueryClient;
const pane = (report: NostrEvent) => (
  <QueryClientProvider client={client}>
    <MemoryRouter><TooltipProvider><ReportDetail report={report} /></TooltipProvider></MemoryRouter>
  </QueryClientProvider>
);
function open(report: NostrEvent = REPORT) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(pane(report));
  return { ...view, show: (next: NostrEvent) => view.rerender(pane(next)) };
}

async function confirm(button: RegExp | string) {
  fireEvent.click(screen.getByRole('button', { name: button }));
  const dialog = await screen.findByRole('alertdialog');
  const buttons = within(dialog).getAllByRole('button');
  fireEvent.click(buttons[buttons.length - 1]);
}

it("acts on a banned post's author, not the account the report names", async () => {
  api.callRelayRpc.mockResolvedValue(POST);
  open();
  expect(await screen.findByText('Event is banned on relay')).toBeInTheDocument();
  expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR);

  await confirm('Ban User');
  await waitFor(() => expect(api.banPubkey).toHaveBeenCalled());
  expect(api.banPubkey.mock.calls[0][0]).toBe(AUTHOR);
});

describe("the account's past actions", () => {
  const NAMED_TITLE = 'Actions on the account named by the reporter (1)';
  beforeEach(() => { history.accounts = [AUTHOR, NAMED]; });

  it("are a banned post's author's, not those of the account the report names", async () => {
    api.callRelayRpc.mockResolvedValue(POST);
    open();
    expect(await screen.findByText('Actions on this account (1)')).toBeInTheDocument();
    expect(screen.getByText(`History of ${AUTHOR}`)).toBeInTheDocument();
    expect(screen.queryByText(`History of ${NAMED}`)).not.toBeInTheDocument();
  });

  it('are labeled as the named account\'s when the author could not be read', async () => {
    open();
    await screen.findByText(BANNER);
    expect(screen.getByText(NAMED_TITLE)).toBeInTheDocument();
    expect(screen.getByText(`History of ${NAMED}`)).toBeInTheDocument();
  });

  it.each([
    ['post', () => query.mockReturnValue(new Promise(() => {})), query],
    ['admin', () => api.callRelayRpc.mockReturnValue(new Promise(() => {})), api.callRelayRpc],
  ])('show while the %s read never answers', async (_, arrange, read) => {
    arrange();
    open();
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.getByText(NAMED_TITLE)).toBeInTheDocument();
    expect(screen.getByText(`History of ${NAMED}`)).toBeInTheDocument();
  });

  it("are shown once, in the target's own history, on a report about an account", async () => {
    open({ ...REPORT, tags: [['p', NAMED, 'spam']] });
    expect(await screen.findByText(`History of ${NAMED}`)).toBeInTheDocument();
    expect(screen.queryByText(/^Actions on/)).not.toBeInTheDocument();
  });
});

// Delete Event tells the post's author their post was removed. A message can't
// be taken back, so it goes only to an author read from the post itself.
it('names no one to message when the deleted post could not be read', async () => {
  open();
  expect(await screen.findByText('Content not found.')).toBeInTheDocument();
  await confirm('Delete Event');
  await waitFor(() => expect(api.deleteEvent).toHaveBeenCalledWith(POST_ID, expect.any(String), ''));
});

it("names the post's author to message when the deleted post was read", async () => {
  query.mockImplementation(async (filters: Array<{ ids?: string[] }>) => filters[0].ids?.includes(POST_ID) ? [POST] : []);
  open();
  expect(await screen.findByText('the reported post')).toBeInTheDocument();
  await confirm('Delete Event');
  await waitFor(() => expect(api.deleteEvent).toHaveBeenCalledWith(POST_ID, expect.any(String), AUTHOR));
});

const BANNER = "We couldn't confirm who wrote this post. The account shown is the one the reporter named. Check it before taking action.";
const CHECKING = 'Checking who wrote this post...';
const ACT = 'Act on the account they named';
// Everything in the pane that restricts the account or deletes its content.
const RESTRICTING = ['Suspend User', 'Ban User', 'Age Restrict All', 'Delete All Content', 'Bulk Delete by Kind', 'Delete recent post'];

const shown = () => RESTRICTING.filter(name => screen.queryByRole('button', { name }));
async function confirmNamedAccount() {
  fireEvent.click(await screen.findByRole('button', { name: ACT }));
  fireEvent.click(await screen.findByRole('button', { name: 'Yes, show account actions' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
}
// What the relay answers for the post from here on, and a fresh read of it.
async function postBecomesReadable() {
  query.mockImplementation(async (filters: Array<{ ids?: string[] }>) => filters[0].ids?.includes(POST_ID) ? [POST] : []);
  await act(async () => { await client.invalidateQueries({ queryKey: ['thread'] }); });
}

describe('a post whose author could not be read', () => {
  it('warns and withholds every restricting action until the moderator confirms the account', async () => {
    open();
    expect(await screen.findByText(BANNER)).toBeInTheDocument();
    expect(shown()).toEqual([]);

    await confirmNamedAccount();
    expect(shown()).toEqual(RESTRICTING);
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ACT })).not.toBeInTheDocument();

    await confirm('Ban User');
    await waitFor(() => expect(api.banPubkey).toHaveBeenCalled());
    expect(api.banPubkey.mock.calls[0][0]).toBe(NAMED);
  });

  it('names the account in the question, with its full npub', async () => {
    profile.name = 'Sam Sample';
    open();
    fireEvent.click(await screen.findByRole('button', { name: ACT }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Is this the right account?' });
    expect(dialog).toHaveTextContent(
      `The reporter named Sam Sample, ${nip19.npubEncode(NAMED)}. We couldn't confirm they wrote the reported post. Look at their profile and other posts first.`,
    );
  });

  it('names the account by its npub alone when it has no name', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: ACT }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(`The reporter named ${nip19.npubEncode(NAMED)}. We`);
  });

  it('withholds them still after Cancel', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: ACT }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: ACT })).toBeInTheDocument();
    expect(shown()).toEqual([]);
  });

  it('labels the account as the one the report names', async () => {
    open();
    await screen.findByText(BANNER);
    expect(screen.getByText('Account named by the reporter')).toBeInTheDocument();
    expect(screen.queryByText('Reported User')).not.toBeInTheDocument();
    // Beside the missing post, and in Technical Details.
    expect(screen.getAllByText('Account named in report:')).toHaveLength(2);
    expect(screen.queryByText('Author:')).not.toBeInTheDocument();
  });

  // A job started from a report where the moderator confirmed the account is
  // still followed on another report about it that hasn't been confirmed.
  it('keeps following a delete-by-kind job on another report about the same account', async () => {
    const { show } = open();
    await confirmNamedAccount();
    fireEvent.click(screen.getByRole('button', { name: 'Bulk Delete by Kind' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start bulk job' }));
    show({ ...REPORT, id: '1'.repeat(64), tags: [['e', '2'.repeat(64)], ['p', NAMED]] });
    await screen.findByRole('button', { name: ACT });
    expect(shown()).toEqual([]);
    expect(screen.queryByText(/bulk dialog for/)).not.toBeInTheDocument();
    await confirmNamedAccount();
    expect(screen.getByText(`bulk job for ${NAMED}`)).toBeInTheDocument();
  });

  it('keeps Unban available', async () => {
    status.value = { isUserBanned: true };
    open();
    await screen.findByText(BANNER);
    expect(screen.getByRole('button', { name: /Unban/ })).toBeInTheDocument();
    expect(shown()).toEqual([]);
  });

  it('keeps Unsuspend available, but not a change to the end date', async () => {
    status.value = { isUserSuspended: true };
    open();
    await screen.findByText(BANNER);
    expect(screen.getByRole('button', { name: 'Unsuspend User' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change end date' })).not.toBeInTheDocument();
    expect(shown()).toEqual([]);
  });

  it('withholds the under-16 Restrict', async () => {
    api.getActiveAgeReviewCase.mockResolvedValue({
      success: true,
      case: { id: 'case-1', pubkey: NAMED, state: 'open_reported', suspected_age_band: 'age_13_15', version: 1 },
    });
    const underage = { ...REPORT, tags: [['e', POST_ID], ['p', NAMED], ['l', 'NS-underageUser', 'social.nos.ontology']] };
    open(underage);
    await screen.findByText(BANNER);
    expect(screen.queryByRole('button', { name: 'Restrict: under 16' })).not.toBeInTheDocument();
    await confirmNamedAccount();
    expect(await screen.findByRole('button', { name: 'Restrict: under 16' })).toBeInTheDocument();
  });

  it.each([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })],
  ])('puts focus back on the button after %s', async (_, close) => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: ACT }));
    await screen.findByRole('alertdialog');
    close();
    await waitFor(() => expect(screen.getByRole('button', { name: ACT })).toHaveFocus());
  });

  it('moves focus to the account actions once they are shown', async () => {
    open();
    await confirmNamedAccount();
    await waitFor(() => expect(screen.getByRole('group', { name: 'Account actions' })).toHaveFocus());
  });

  it('shows no account actions group with nothing in it', async () => {
    open();
    await screen.findByText(BANNER);
    expect(screen.queryByRole('group', { name: 'Account actions' })).not.toBeInTheDocument();
  });

  it.each([
    ['cannot be checked', { isUserBanned: null }, 'Account status could not be confirmed'],
    ['is out of date', { isUserBannedStale: true }, 'Account status may be out of date'],
  ])('still says when the account status %s', async (_, value, note) => {
    status.value = value;
    open();
    await screen.findByText(BANNER);
    expect(within(screen.getByRole('group', { name: 'Account actions' })).getByText(note)).toBeInTheDocument();
  });

  it.each([
    ['another report', { ...REPORT, id: '1'.repeat(64) }],
    ['another account', { ...REPORT, tags: [['e', POST_ID], ['p', '6'.repeat(64)]] }],
  ])('closes the open question on moving to %s', async (_, other) => {
    const { show } = open();
    fireEvent.click(await screen.findByRole('button', { name: ACT }));
    await screen.findByRole('alertdialog');
    show(other);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: ACT })).toBeInTheDocument();
  });

  it('leaves the post actions alone', async () => {
    open();
    await screen.findByText(BANNER);
    expect(screen.getByRole('button', { name: 'Ban Event' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Delete Event' })).toBeEnabled();
  });

  it.each([
    ['another report naming the same account', { ...REPORT, id: '1'.repeat(64) }],
    ['a report on the same post naming another account', { ...REPORT, tags: [['e', POST_ID], ['p', '6'.repeat(64)]] }],
  ])('asks again for %s, and again on coming back', async (_, other) => {
    const { show } = open();
    await confirmNamedAccount();

    show(other);
    expect(await screen.findByRole('button', { name: ACT })).toBeInTheDocument();
    expect(shown()).toEqual([]);

    show(REPORT);
    expect(await screen.findByRole('button', { name: ACT })).toBeInTheDocument();
    expect(shown()).toEqual([]);
  });

  it('does not bring back a Suspend dialog left open on an earlier report', async () => {
    const { show } = open();
    await confirmNamedAccount();
    fireEvent.click(screen.getByRole('button', { name: 'Suspend User' }));
    await screen.findByRole('dialog');

    show({ ...REPORT, id: '1'.repeat(64) });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await confirmNamedAccount();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

// Each opening of the hidden post is recorded, so the pane must not take the post
// away again while it stays on the same account. Real viewer and real account
// status: the status starts over, and the viewer goes with it, if the pane changes account.
it('keeps a hidden post a moderator opened on screen when the named account wrote it', async () => {
  status.real = true;
  api.listBannedPubkeys.mockResolvedValue([]);
  api.listBannedEvents.mockResolvedValue([]);
  api.listSuspendedPubkeys.mockResolvedValue([{ pubkey: NAMED }]);
  api.verifyPubkeyBanned.mockResolvedValue(false);
  api.verifyEventDeleted.mockResolvedValue(true);
  api.viewSuspendedPost.mockResolvedValue({ success: true, event: { ...POST, pubkey: NAMED } });
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'View hidden post' }));
  expect(await screen.findByText('the reported post')).toBeInTheDocument();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  expect(screen.getByText('the reported post')).toBeInTheDocument();
  expect(screen.getByTestId('reported-user')).toHaveTextContent(NAMED);
  expect(api.viewSuspendedPost).toHaveBeenCalledTimes(1);
});

// The audited viewer reads the post itself, so it can name the author too.
it('moves to the author of a hidden post the moderator opened, closing a dialog left open', async () => {
  status.real = true;
  api.listBannedPubkeys.mockResolvedValue([]);
  api.listBannedEvents.mockResolvedValue([]);
  api.listSuspendedPubkeys.mockResolvedValue([{ pubkey: NAMED }, { pubkey: AUTHOR }]);
  api.verifyPubkeyBanned.mockResolvedValue(false);
  api.verifyEventDeleted.mockResolvedValue(true);
  let answer!: (value: unknown) => void;
  api.viewSuspendedPost.mockReturnValue(new Promise(resolve => { answer = resolve; }));
  open();
  await confirmNamedAccount();
  fireEvent.click(await screen.findByRole('button', { name: 'View hidden post' }));
  fireEvent.click(screen.getByRole('button', { name: 'Ban User' }));
  expect(await screen.findByRole('alertdialog')).toBeInTheDocument();

  await act(async () => { answer({ success: true, event: POST }); });
  await waitFor(() => expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR));
  expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  expect(api.banPubkey).not.toHaveBeenCalled();
});

describe("when the post's author is read after all", () => {
  it('switches to them, with no warning', async () => {
    open();
    await screen.findByText(BANNER);
    await postBecomesReadable();
    expect(await screen.findByText('the reported post')).toBeInTheDocument();
    expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR);
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    expect(screen.getByText('Reported User')).toBeInTheDocument();
    expect(screen.getByText('Author:')).toBeInTheDocument();
    expect(shown()).toEqual(RESTRICTING);
  });

  it.each([
    ['Ban User', 'alertdialog'],
    ['Delete All Content', 'alertdialog'],
    ['Suspend User', 'dialog'],
  ])('closes an open %s dialog, which was about the other account', async (button, role) => {
    open();
    await confirmNamedAccount();
    fireEvent.click(screen.getByRole('button', { name: button }));
    await screen.findByRole(role);

    await postBecomesReadable();
    await waitFor(() => expect(screen.queryByRole(role)).not.toBeInTheDocument());
    expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR);
  });

  it('closes an open delete-by-kind dialog', async () => {
    open();
    await confirmNamedAccount();
    fireEvent.click(screen.getByRole('button', { name: 'Bulk Delete by Kind' }));
    expect(screen.getByText(`bulk dialog for ${NAMED}`)).toBeInTheDocument();
    await postBecomesReadable();
    await waitFor(() => expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR));
    expect(screen.queryByText(/bulk dialog for/)).not.toBeInTheDocument();
  });

  it('closes the open question', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: ACT }));
    await screen.findByRole('alertdialog');
    await postBecomesReadable();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('stays with them when the post later cannot be read, and the report is reopened', async () => {
    query.mockImplementation(async (filters: Array<{ ids?: string[] }>) => filters[0].ids?.includes(POST_ID) ? [POST] : []);
    const { unmount } = open();
    await screen.findByText('the reported post');
    // Suspended since: the relay withholds the post.
    query.mockResolvedValue([]);
    unmount();
    client.removeQueries();
    render(pane(REPORT));
    await screen.findByText('Content not found.');
    expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR);
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    expect(shown()).toEqual(RESTRICTING);
  });
});

describe("while the post's author is being read", () => {
  afterEach(() => { vi.useRealTimers(); });

  it('says so in place of the actions, and gives way to the warning if the read never answers', async () => {
    vi.useFakeTimers();
    query.mockReturnValue(new Promise(() => {}));
    open();
    expect(screen.getByText(CHECKING)).toBeInTheDocument();
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ACT })).not.toBeInTheDocument();
    expect(screen.getByText('Account named by the reporter')).toBeInTheDocument();
    expect(shown()).toEqual([]);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.queryByText(CHECKING)).not.toBeInTheDocument();
    expect(screen.getByText(BANNER)).toBeInTheDocument();
  });

  it('tells a screen reader when checking gives way to the warning', async () => {
    vi.useFakeTimers();
    query.mockReturnValue(new Promise(() => {}));
    open();
    const region = screen.getByText(CHECKING).closest('[role="status"]');
    expect(region).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    // The same element: a region that arrives with its text is not announced.
    expect(region).toBeInTheDocument();
    expect(region).toContainElement(screen.getByText(BANNER));
    // It announces the words, not the button.
    expect(region).not.toContainElement(screen.getByRole('button', { name: ACT }));
  });

  it('counts the read of a banned post too, and a stuck one gives way', async () => {
    vi.useFakeTimers();
    api.callRelayRpc.mockReturnValue(new Promise(() => {}));
    open();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(api.callRelayRpc).toHaveBeenCalled();
    expect(screen.getByText(CHECKING)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByText(BANNER)).toBeInTheDocument();
  });

  it('gives the next report its own wait', async () => {
    vi.useFakeTimers();
    query.mockReturnValue(new Promise(() => {}));
    const { show } = open();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    show({ ...REPORT, id: '1'.repeat(64), tags: [['e', '2'.repeat(64)], ['p', NAMED]] });
    expect(screen.getByText(CHECKING)).toBeInTheDocument();
  });

  // As when the window regains focus after a failed read.
  async function readAgain() {
    query.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      void client.refetchQueries({ queryKey: ['thread'] });
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(client.getQueriesData({ queryKey: ['thread'] })[0][1]).toBeUndefined();
    expect(client.isFetching({ queryKey: ['thread'] })).toBe(1);
  }

  it('keeps the warning and an open question when a failed read is tried again', async () => {
    query.mockRejectedValue(new Error('relay down'));
    open();
    fireEvent.click(await screen.findByRole('button', { name: ACT }));
    const question = await screen.findByRole('alertdialog');
    await readAgain();
    expect(screen.queryByText(CHECKING)).not.toBeInTheDocument();
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(question).toBeInTheDocument();
  });

  it('keeps the warning over confirmed actions when a failed read is tried again', async () => {
    query.mockRejectedValue(new Error('relay down'));
    open();
    await confirmNamedAccount();
    await readAgain();
    expect(screen.queryByText(CHECKING)).not.toBeInTheDocument();
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(shown()).toEqual(RESTRICTING);
  });

  it('keeps the warning on coming back to the report while the read is out', async () => {
    query.mockRejectedValue(new Error('relay down'));
    const { show } = open();
    await screen.findByText(BANNER);
    show({ ...REPORT, id: '1'.repeat(64), tags: [['e', '2'.repeat(64)], ['p', NAMED]] });
    await screen.findByText(BANNER);
    query.mockReturnValue(new Promise(() => {}));
    show(REPORT);
    expect(screen.queryByText(CHECKING)).not.toBeInTheDocument();
    expect(screen.getByText(BANNER)).toBeInTheDocument();
  });

  it('takes the author from a late answer', async () => {
    vi.useFakeTimers();
    let answer!: (events: NostrEvent[]) => void;
    query.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    open();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    await act(async () => { answer([POST]); await vi.advanceTimersByTimeAsync(10); });
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR);
  });

  // The post is found, but the thread's reads after it (ancestors, replies)
  // have no time limit. The author found first still counts.
  it('takes the author found before the rest of the thread answers', async () => {
    vi.useFakeTimers();
    query.mockResolvedValueOnce([POST]).mockReturnValue(new Promise(() => {}));
    open();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ACT })).not.toBeInTheDocument();
    expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR);
  });

  // The post answers only after the limit, once the moderator has confirmed
  // the named account and opened Ban User, and the thread's reads after it are
  // still out. The pane moves to the author at once and closes the dialog.
  it('moves to an author found after the limit while the rest of the thread is out', async () => {
    vi.useFakeTimers();
    let answer!: (events: NostrEvent[]) => void;
    query.mockReturnValueOnce(new Promise(resolve => { answer = resolve; })).mockReturnValue(new Promise(() => {}));
    open();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    fireEvent.click(screen.getByRole('button', { name: ACT }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, show account actions' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    fireEvent.click(screen.getByRole('button', { name: 'Ban User' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();

    await act(async () => { answer([POST]); await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR);
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  // Both accounts are banned, and the named one's Unban prompt is open. The
  // author is found: the prompt closes. (jsdom runs no closing animation, so the
  // key that unmounts the old prompt during one is not what this pins.)
  it('drops an open Unban prompt for the named account when the author is found', async () => {
    vi.useFakeTimers();
    status.value = { isUserBanned: true, isUserSuspended: null };
    let answer!: (events: NostrEvent[]) => void;
    query.mockReturnValueOnce(new Promise(resolve => { answer = resolve; })).mockReturnValue(new Promise(() => {}));
    open();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    fireEvent.click(screen.getByRole('button', { name: /Unban/ }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByRole('dialog', { name: 'Unban account' })).toBeInTheDocument();

    await act(async () => { answer([POST]); await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByTestId('reported-user')).toHaveTextContent(AUTHOR);
    expect(screen.queryByRole('dialog', { name: 'Unban account', hidden: true })).not.toBeInTheDocument();
  });

  it('gives way to the warning when the read fails', async () => {
    query.mockRejectedValue(new Error('relay down'));
    open();
    expect(await screen.findByText(BANNER)).toBeInTheDocument();
  });
});

it('asks nothing on a report about an account', async () => {
  open({ ...REPORT, tags: [['p', NAMED, 'spam']] });
  expect(await screen.findByRole('button', { name: 'Ban User' })).toBeInTheDocument();
  expect(shown()).toEqual(RESTRICTING);
  expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  expect(screen.queryByText(CHECKING)).not.toBeInTheDocument();
  expect(screen.queryByText('Account named by the reporter')).not.toBeInTheDocument();
});
