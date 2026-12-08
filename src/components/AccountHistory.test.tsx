import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountHistory } from './AccountHistory';

const getDecisions = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => ({ getDecisions }) }));

const PUBKEY = 'a'.repeat(64);
const show = (pubkey: string, title?: string) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AccountHistory pubkey={pubkey} title={title} />
  </QueryClientProvider>,
);

describe('AccountHistory', () => {
  beforeEach(() => { getDecisions.mockReset(); });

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

  // A report pane can show two of these, for the reported account and the post's author, so each says whose.
  it('names the account the way its title does while loading and on failure', async () => {
    getDecisions.mockReturnValue(new Promise(() => {}));
    const { unmount } = show(PUBKEY, "Actions on the post's author");
    expect(screen.getByText("Loading actions on the post's author...")).toBeInTheDocument();
    unmount();
    getDecisions.mockRejectedValue(new Error('down'));
    show(PUBKEY, "Actions on the post's author");
    expect(await screen.findByText("Actions on the post's author could not be loaded.")).toBeInTheDocument();
  });

  it('shows nothing for an account with none', async () => {
    getDecisions.mockResolvedValue([]);
    const { container } = show(PUBKEY);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
