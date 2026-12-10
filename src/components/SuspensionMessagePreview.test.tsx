// ABOUTME: Pins what the suspend dialog's "Message they'll get" box shows in each state, and that
// ABOUTME: the message is a readable region that is not announced on every change.
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type HookResult = { data?: unknown; outOfDate: boolean };
const hook = vi.hoisted(() => vi.fn<(pubkey: string, ready: unknown) => HookResult>());
vi.mock('@/hooks/useSuspensionMessagePreview', () => ({ useSuspensionMessagePreview: hook }));

import { SuspensionMessagePreview } from './SuspensionMessagePreview';

const PK = 'ab'.repeat(32);
const READY = { kind: 'ready' as const, duration: { value: 3, unit: 'days' as const }, message: { reason: 'other' as const, note: 'Invented.' } };
const TEXT = 'Hi,\n\nYour Divine account has been suspended.\nA note from our moderation team:\nInvented.';

const NOT_SUPPORTED = "The message preview isn't available yet. They'll still get the message.";
const ERROR = "Can't show the message right now. You can still suspend; they'll get the message built from your choices.";

function state(over: Partial<HookResult>): HookResult {
  return { data: undefined, outOfDate: false, ...over };
}

const region = () => screen.queryByRole('region', { name: "Message they'll get" });

describe('SuspensionMessagePreview', () => {
  beforeEach(() => { hook.mockReset(); hook.mockReturnValue(state({ outOfDate: true })); });

  it('heads the box "Message they\'ll get"', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={{ kind: 'no_reason' }} />);
    expect(screen.getByRole('heading', { name: "Message they'll get" })).toBeInTheDocument();
  });

  it('asks for a reason first, and asks nothing', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={{ kind: 'no_reason' }} />);
    expect(screen.getByText('Choose a reason to see the message.')).toBeInTheDocument();
    expect(hook).toHaveBeenLastCalledWith(PK, null);
  });

  it('asks for the fields to be fixed, and asks nothing', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={{ kind: 'invalid' }} />);
    expect(screen.getByText('Fix the fields above to see the message.')).toBeInTheDocument();
    expect(hook).toHaveBeenLastCalledWith(PK, null);
  });

  it('passes the checked input to the hook', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    expect(hook).toHaveBeenLastCalledWith(PK, { duration: READY.duration, message: READY.message });
  });

  it('says it is loading before the first text', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    expect(screen.getByText('Loading the message...')).toBeInTheDocument();
    expect(region()).not.toBeInTheDocument();
  });

  it('shows the text in a labelled region that keeps line breaks and is not live', () => {
    hook.mockReturnValue(state({ data: { text: TEXT } }));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    const r = region()!;
    expect(r).toBeInTheDocument();
    expect(r.textContent).toBe(TEXT);
    expect(r).not.toHaveAttribute('aria-live');
    expect(r.className).toContain('whitespace-pre-wrap');
    expect(r.closest('[aria-live]')).toBeNull();
    expect(screen.queryByText('updating...')).not.toBeInTheDocument();
  });

  it('shows the whole message, leaving the scrolling to the dialog', () => {
    hook.mockReturnValue(state({ data: { text: TEXT } }));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    expect(region()!.className).not.toMatch(/(^|\s)(max-h-|h-|overflow-|line-clamp-)/);
    // Nothing to scroll or press, so no stop for the Tab key between the note and the buttons.
    expect(region()!).not.toHaveAttribute('tabindex');
  });

  it('can shrink to the dialog, so a long unbroken note wraps instead of widening it', () => {
    hook.mockReturnValue(state({ data: { text: 'x'.repeat(500) } }));
    const { container } = render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    // jsdom has no layout: the box is a grid item of the dialog, which needs min-w-0 to go below its longest word.
    expect(container.firstElementChild).toHaveClass('min-w-0');
    expect(region()!).toHaveClass('break-words');
  });

  it('keeps the last text, dimmed, with "updating..." beside the heading while the next loads', () => {
    hook.mockReturnValue(state({ data: { text: TEXT }, outOfDate: true }));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    expect(region()!.textContent).toBe(TEXT);
    expect(region()!.className).toContain('opacity-60');
    expect(screen.getByText('updating...')).toBeInTheDocument();
  });

  it.each([
    ['not_supported', { data: { unavailable: 'not_supported' } }, NOT_SUPPORTED],
    ['error', { data: { unavailable: 'error' } }, ERROR],
  ] as const)('says why for %s, in the polite status line', (_name, over, copy) => {
    hook.mockReturnValue(state(over));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    const line = screen.getByText(copy);
    expect(line).toHaveAttribute('aria-live', 'polite');
    expect(region()).not.toBeInTheDocument();
    expect(screen.queryByText('Loading the message...')).not.toBeInTheDocument();
  });

  it('has exactly one live region: the status line', () => {
    hook.mockReturnValue(state({ data: { text: TEXT } }));
    const { container } = render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    const live = container.querySelectorAll('[aria-live]');
    expect(live).toHaveLength(1);
    expect(live[0]).toHaveAttribute('aria-live', 'polite');
    expect(live[0].textContent).toBe('');
  });
});
