import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountHistory, AccountHistoryCard } from './AccountHistory';

const getDecisions = vi.hoisted(() => vi.fn());
const getAccountNotices = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => ({ getDecisions, getAccountNotices }) }));

const PUBKEY = 'a'.repeat(64);
const show = (pubkey: string) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AccountHistory pubkey={pubkey} />
  </QueryClientProvider>,
);

describe('AccountHistory', () => {
  beforeEach(() => { getDecisions.mockReset(); getAccountNotices.mockReset(); getAccountNotices.mockResolvedValue([]); });

  it('reads the account by its lowercase id', async () => {
    getDecisions.mockResolvedValue([{ id: 1, target_type: 'pubkey', target_id: PUBKEY, action: 'ban_user', created_at: '2026-10-22 12:00:00' }]);
    show(PUBKEY.toUpperCase());
    expect(await screen.findByText('Actions on this account (1)')).toBeInTheDocument();
    expect(getDecisions).toHaveBeenCalledWith(PUBKEY);
  });

  // The Users page takes it from the address bar.
  it('asks for nothing when it is not an account id', () => {
    const { container } = show('../settings');
    expect(getDecisions).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('says so when the history could not be read', async () => {
    getDecisions.mockRejectedValue(new Error('down'));
    show(PUBKEY);
    expect(await screen.findByText('Actions on this account could not be loaded.')).toBeInTheDocument();
  });

  // Until then, nothing on screen would read as nothing done.
  it('says it is loading until the answer comes', () => {
    getDecisions.mockReturnValue(new Promise(() => {}));
    show(PUBKEY);
    expect(screen.getByText('Loading actions on this account...')).toBeInTheDocument();
  });

  // A report pane's title says when the account is only the one the reporter named.
  it.each([
    ['while loading', { isPending: true, error: null }, 'Loading actions on the account named by the reporter...'],
    ['on failure', { isPending: false, error: new Error('down') }, 'Actions on the account named by the reporter could not be loaded.'],
  ])('names the account the way its title does %s', (_, history, text) => {
    render(
      <AccountHistoryCard
        account={PUBKEY}
        history={{ ...history, decisions: [], hasDecisions: false }}
        title="Actions on the account named by the reporter"
      />,
    );
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('shows nothing for an account with none', async () => {
    getDecisions.mockResolvedValue([]);
    const { container } = show(PUBKEY);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('shows the messages sent to the account, even with no decisions', async () => {
    getDecisions.mockResolvedValue([]);
    getAccountNotices.mockResolvedValue([
      { id: 1, kind: 'ACCOUNT_SUSPENDED', source: 'moderator', state: 'sent', createdAt: '2026-12-18 10:00:00', stateAt: '2026-12-18 10:00:00' },
    ]);
    show(PUBKEY);
    expect(await screen.findByText('Messages to this account')).toBeInTheDocument();
    expect(screen.getByText(/Suspension message: Sent to the person's relays/)).toBeInTheDocument();
    expect(getAccountNotices).toHaveBeenCalledWith(PUBKEY);
  });

  it('shows no messages heading when there are none', async () => {
    getDecisions.mockResolvedValue([{ id: 1, target_type: 'pubkey', target_id: PUBKEY, action: 'ban_user', created_at: '2026-10-22 12:00:00' }]);
    show(PUBKEY);
    await screen.findByText('Actions on this account (1)');
    expect(screen.queryByText('Messages to this account')).toBeNull();
  });

  const NOTICE = { id: 1, kind: 'ACCOUNT_SUSPENDED', source: 'moderator', state: 'sent', createdAt: '2026-12-18 10:00:00', stateAt: '2026-12-18 10:00:00' } as const;

  it('still says the decisions could not be loaded when messages exist', async () => {
    getDecisions.mockRejectedValue(new Error('down'));
    getAccountNotices.mockResolvedValue([NOTICE]);
    show(PUBKEY);
    expect(await screen.findByText('Actions on this account could not be loaded.')).toBeInTheDocument();
    expect(screen.getByText(/Suspension message: Sent/)).toBeInTheDocument();
  });

  it('still says the decisions are loading when messages exist', async () => {
    getDecisions.mockReturnValue(new Promise(() => {}));
    getAccountNotices.mockResolvedValue([NOTICE]);
    show(PUBKEY);
    expect(await screen.findByText(/Suspension message: Sent/)).toBeInTheDocument();
    expect(screen.getByText('Loading actions on this account...')).toBeInTheDocument();
  });

  it('says the messages could not be loaded, under the decisions', async () => {
    getDecisions.mockResolvedValue([{ id: 1, target_type: 'pubkey', target_id: PUBKEY, action: 'ban_user', created_at: '2026-10-22 12:00:00' }]);
    getAccountNotices.mockRejectedValue(new Error('down'));
    show(PUBKEY);
    expect(await screen.findByText('Actions on this account (1)')).toBeInTheDocument();
    expect(await screen.findByText('Messages to this account could not be loaded.')).toBeInTheDocument();
  });

  it('tells the moderator the messages failed even when the decisions loaded empty', async () => {
    getDecisions.mockResolvedValue([]);
    getAccountNotices.mockRejectedValue(new Error('down'));
    show(PUBKEY);
    expect(await screen.findByText('Messages to this account could not be loaded.')).toBeInTheDocument();
  });

  it('says both reads failed when the decisions and the messages both could not be loaded', async () => {
    getDecisions.mockRejectedValue(new Error('down'));
    getAccountNotices.mockRejectedValue(new Error('down'));
    show(PUBKEY);
    expect(await screen.findByText('Messages to this account could not be loaded.')).toBeInTheDocument();
    expect(screen.getByText('Actions on this account could not be loaded.')).toBeInTheDocument();
  });

  it('does not claim a messages failure while the decisions are still loading', async () => {
    getDecisions.mockReturnValue(new Promise(() => {}));
    getAccountNotices.mockRejectedValue(new Error('down'));
    show(PUBKEY);
    // Let the failed read land before asserting an absence.
    await waitFor(() => expect(getAccountNotices).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.queryByText('Messages to this account could not be loaded.')).toBeNull();
  });

  it.each([
    [undefined, 'Messages to this account'],
    ['Actions on the account named by the reporter', 'Messages to the account named by the reporter'],
  ])('titles a messages-only card for title %s as %s', (title, expected) => {
    render(
      <AccountHistoryCard
        account={PUBKEY}
        history={{ decisions: [], hasDecisions: false, isPending: false, error: null }}
        notices={[NOTICE]}
        title={title}
      />,
    );
    expect(screen.getByText(expected)).toBeInTheDocument();
  });
});
