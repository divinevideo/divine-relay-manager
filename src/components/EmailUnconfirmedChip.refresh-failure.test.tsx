// ABOUTME: A successful account lookup followed by a failed refresh must not leave the
// ABOUTME: "Email not confirmed" chip up: TanStack keeps the old data, so the error flag decides.

import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountTypeLabel } from './AccountTypeBadge';
import { EmailUnconfirmedChipFor } from './EmailUnconfirmedChip';

const getAccountStatus = vi.fn();
vi.mock('@/hooks/useAdminApi', () => ({
  useAdminApi: () => ({ getAccountStatus }),
  useApiUrl: () => 'https://api.test',
}));

const PUBKEY = 'ab'.repeat(32);
const UNCONFIRMED = { success: true, status: 'active', email_unconfirmed: true };

let client: QueryClient | undefined;

function setup(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client = qc;
  render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
  return qc;
}

beforeEach(() => {
  getAccountStatus.mockReset();
});

// Clear so no gc timers stay pending after the test.
afterEach(() => {
  client?.clear();
  client = undefined;
});

describe('a failed refresh after a successful lookup', () => {
  it('AccountTypeLabel drops the chip but keeps the badge and Keycast line', async () => {
    getAccountStatus.mockResolvedValueOnce(UNCONFIRMED);
    const qc = setup(<AccountTypeLabel pubkey={PUBKEY} />);
    expect(await screen.findByText('Email not confirmed')).toBeInTheDocument();

    getAccountStatus.mockRejectedValueOnce(new Error('keycast down'));
    await qc.refetchQueries();

    await waitFor(() => expect(screen.queryByText('Email not confirmed')).not.toBeInTheDocument());
    expect(getAccountStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Divine login account')).toBeInTheDocument();
    expect(screen.getByText('Keycast active')).toBeInTheDocument();
  });

  it('EmailUnconfirmedChipFor drops the chip', async () => {
    getAccountStatus.mockResolvedValueOnce(UNCONFIRMED);
    const qc = setup(<EmailUnconfirmedChipFor pubkey={PUBKEY} />);
    expect(await screen.findByText('Email not confirmed')).toBeInTheDocument();

    getAccountStatus.mockRejectedValueOnce(new Error('keycast down'));
    await qc.refetchQueries();

    await waitFor(() => expect(screen.queryByText('Email not confirmed')).not.toBeInTheDocument());
    expect(getAccountStatus).toHaveBeenCalledTimes(2);
  });
});
