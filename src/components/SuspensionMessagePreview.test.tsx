// ABOUTME: Pins what the suspend dialog's "Message they'll get" box shows in each state, and that
// ABOUTME: the message is a readable region that is not announced on every change.
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type HookResult = { data?: unknown; isFetching: boolean; isPending: boolean; isError: boolean };
const hook = vi.hoisted(() => vi.fn<(pubkey: string, ready: unknown) => HookResult>());
vi.mock('@/hooks/useSuspensionMessagePreview', () => ({ useSuspensionMessagePreview: hook }));

import { SuspensionMessagePreview } from './SuspensionMessagePreview';

const PK = 'ab'.repeat(32);
const READY = { kind: 'ready' as const, duration: { value: 3, unit: 'days' as const }, message: { reason: 'other' as const, note: 'Invented.' } };
const TEXT = 'Hi,\n\nYour Divine account has been suspended.\nA note from our moderation team:\nInvented.';

const NOT_SUPPORTED = "The message preview isn't available yet. They'll still get the message.";
const ERROR = "Can't show the message right now. You can still suspend; they'll get the message built from your choices.";

function state(over: Partial<HookResult>): HookResult {
  return { data: undefined, isFetching: false, isPending: false, isError: false, ...over };
}

const region = () => screen.queryByRole('region', { name: "Message they'll get" });

describe('SuspensionMessagePreview', () => {
  beforeEach(() => { hook.mockReset(); hook.mockReturnValue(state({ isPending: true })); });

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

  it('shows the text in a labelled, focusable region that keeps line breaks and is not live', () => {
    hook.mockReturnValue(state({ data: { text: TEXT } }));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    const r = region()!;
    expect(r).toBeInTheDocument();
    expect(r.textContent).toBe(TEXT);
    expect(r).toHaveAttribute('tabindex', '0');
    expect(r).not.toHaveAttribute('aria-live');
    expect(r.className).toContain('whitespace-pre-wrap');
    expect(r.className).toMatch(/max-h-/);
    expect(r.className).toContain('overflow-y-auto');
    expect(r.closest('[aria-live]')).toBeNull();
    expect(screen.queryByText('updating...')).not.toBeInTheDocument();
  });

  it('keeps the last text, dimmed, with "updating..." beside the heading while the next loads', () => {
    hook.mockReturnValue(state({ data: { text: TEXT }, isFetching: true }));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    expect(region()!.textContent).toBe(TEXT);
    expect(region()!.className).toContain('opacity-60');
    expect(screen.getByText('updating...')).toBeInTheDocument();
  });

  it.each([
    ['not_supported', { data: { unavailable: 'not_supported' } }, NOT_SUPPORTED],
    ['error', { data: { unavailable: 'error' } }, ERROR],
    ['a rejected request', { isError: true }, ERROR],
  ] as const)('says why for %s, in the polite status line', (_name, over, copy) => {
    hook.mockReturnValue(state(over));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    const line = screen.getByText(copy);
    expect(line).toHaveAttribute('aria-live', 'polite');
    expect(region()).not.toBeInTheDocument();
    expect(screen.queryByText('Loading the message...')).not.toBeInTheDocument();
  });

  it('says why, and hides any earlier text, once a request has failed', () => {
    hook.mockReturnValue(state({ data: { text: TEXT }, isError: true }));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} />);
    expect(screen.getByText(ERROR)).toBeInTheDocument();
    expect(region()).not.toBeInTheDocument();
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
