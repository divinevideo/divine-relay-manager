import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ModerationDecision } from '@/lib/adminApi';
import { DecisionList } from './DecisionList';

const row = (id: number, over: Partial<ModerationDecision> = {}): ModerationDecision => ({
  id, target_type: 'pubkey', target_id: 'a'.repeat(64), action: 'suspend_user', reason: `Reason ${id}`,
  created_at: '2026-10-22 12:00:00', ...over,
});

describe('DecisionList', () => {
  it('shows a note as plain text with its line breaks, without saying it was sent', () => {
    const note = '<b>One</b> **two**\n\nThree https://example.com';
    const { container } = render(<DecisionList decisions={[
      row(1, { created_at: new Date().toISOString(), suspension_message: { reason: 'other', note } }),
    ]} />);
    const shown = screen.getByText((_t, el) => el?.tagName === 'P' && el.textContent === note);
    expect(shown).toHaveClass('whitespace-pre-wrap');
    expect(container.querySelector('b, a')).toBeNull();
    expect(screen.getByText('Note written for the person')).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/sent|delivered|received|told/i);
  });

  it('shows no note label on a decision without one', () => {
    render(<DecisionList decisions={[row(1, { suspension_message: { reason: 'harassment_dms' } }), row(2)]} />);
    expect(screen.queryByText('Note written for the person')).not.toBeInTheDocument();
  });

  it('hides a cached note at its UTC expiration while leaving the decision visible', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2027-10-22T11:59:59Z'));
      render(<DecisionList decisions={[row(1, { suspension_message: { reason: 'other', note: 'About to expire' } })]} />);
      expect(screen.getByText('About to expire')).toBeInTheDocument();

      act(() => { vi.advanceTimersByTime(1_000); });

      expect(screen.queryByText('About to expire')).not.toBeInTheDocument();
      expect(screen.getByText('Reason 1')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  // Notes are deleted after a year. The row keeps its words, whatever is left of the message.
  it.each([
    ['the message without its note', { suspension_message: { reason: 'other' } }],
    ['an emptied note', { suspension_message: { reason: 'other', note: null } }],
    ['no message', {}],
  ])('reads normally once the note is gone, left with %s', (_name, over) => {
    const reason = 'Suspended by moderator, no end date; reason: other';
    const { container } = render(<DecisionList decisions={[row(1, { reason, ...over as Partial<ModerationDecision> })]} />);
    expect(container).toHaveTextContent(
      `suspend user${reason}${new Date(Date.UTC(2026, 9, 22, 12)).toLocaleDateString()}`, { normalizeWhitespace: true });
    expect(container).not.toHaveTextContent(/note|null|undefined/i);
  });

  // created_at is SQLite's CURRENT_TIMESTAMP, UTC with no zone. Root vitest pins America/Los_Angeles,
  // where 02:00 UTC on 22 October is still the 21st.
  it('dates a decision by the UTC time it was stored at', () => {
    const utcDay = new Date(Date.UTC(2026, 9, 22, 2)).toLocaleDateString();
    expect(utcDay).not.toBe(new Date('2026-10-22 02:00:00').toLocaleDateString());
    render(<DecisionList decisions={[row(1, { created_at: '2026-10-22 02:00:00' })]} />);
    expect(screen.getByText(utcDay)).toBeInTheDocument();
  });

  // An older suspension's note has nowhere else to be read.
  it('shows five, then all of them on request, keeping keyboard focus on the button', () => {
    render(<DecisionList decisions={[1, 2, 3, 4, 5, 6].map((id) => row(id))} />);
    expect(screen.queryByText('Reason 6')).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Show all 6' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    toggle.focus();
    fireEvent.click(toggle);
    expect(screen.getByText('Reason 6')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show fewer' })).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(screen.queryByText('Reason 6')).not.toBeInTheDocument();
  });

  it('offers no more when there are five', () => {
    render(<DecisionList decisions={[1, 2, 3, 4, 5].map((id) => row(id))} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
