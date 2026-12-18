import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { AccountNotice } from '@/lib/adminApi';
import { AccountNoticeList } from './AccountNoticeList';

const notice = (over: Partial<AccountNotice>): AccountNotice => ({
  id: 1,
  kind: 'ACCOUNT_SUSPENDED',
  source: 'moderator',
  state: 'sent',
  createdAt: '2026-12-18 10:00:00',
  stateAt: '2026-12-18 10:00:00',
  ...over,
});

describe('AccountNoticeList', () => {
  it.each([
    ['ACCOUNT_SUSPENDED', 'Suspension message'],
    ['ACCOUNT_SUSPENSION_CHANGED', 'Suspension update message'],
    ['ACCOUNT_RESTORED', 'Restored message'],
    ['ACCOUNT_BANNED', 'Ban message'],
  ] as const)('labels %s as %s', (kind, label) => {
    render(<AccountNoticeList notices={[notice({ kind })]} />);
    expect(screen.getByText(new RegExp(`^${label}: `))).toBeInTheDocument();
  });

  it.each([
    ['sent', "Sent to the person's relays"],
    ['failed', 'Not sent: failed'],
    ['unconfirmed', 'Unconfirmed: may have been sent'],
  ] as const)('words %s as %s', (state, text) => {
    render(<AccountNoticeList notices={[notice({ state })]} />);
    expect(screen.getByText(new RegExp(`Suspension message: ${text}`))).toBeInTheDocument();
  });

  it('marks a timer row as automatic and a moderator row not', () => {
    render(<AccountNoticeList notices={[
      notice({ id: 1, source: 'timer', kind: 'ACCOUNT_RESTORED' }),
      notice({ id: 2, source: 'moderator', kind: 'ACCOUNT_BANNED' }),
    ]} />);
    expect(screen.getByText(/Restored message:.*\(automatic\)/)).toBeInTheDocument();
    expect(screen.getByText(/Ban message:/).textContent).not.toMatch(/automatic/);
  });

  it('never claims delivery or reading', () => {
    const { container } = render(<AccountNoticeList notices={[
      notice({ state: 'sent' }), notice({ id: 2, state: 'failed' }), notice({ id: 3, state: 'unconfirmed' }),
    ]} />);
    expect(container.textContent).not.toMatch(/delivered|read by/i);
  });

  it('renders an unknown state raw instead of throwing', () => {
    render(<AccountNoticeList notices={[notice({ state: 'held' as AccountNotice['state'] })]} />);
    expect(screen.getByText(/Suspension message: held/)).toBeInTheDocument();
  });
});
