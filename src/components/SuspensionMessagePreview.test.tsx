// ABOUTME: Pins what the suspend dialog's "Message they'll get" box shows in each state, and that
// ABOUTME: the message is a readable region that is not announced on every change.
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type HookResult = { data?: unknown; outOfDate: boolean };
const hook = vi.hoisted(() => vi.fn<(pubkey: string, ready: unknown, open: boolean) => HookResult>());
vi.mock('@/hooks/useSuspensionMessagePreview', () => ({ useSuspensionMessagePreview: hook }));

import { SuspensionMessagePreview } from './SuspensionMessagePreview';

const PK = 'ab'.repeat(32);
const READY = { kind: 'ready' as const, duration: { value: 3, unit: 'days' as const }, message: { reason: 'other' as const, note: 'Invented.' } };
const TEXT = 'Hi,\n\nYour Divine account has been suspended.\nA note from our moderation team:\nInvented.';

const LINE = 'suspend-preview: moderation-service answered 503, 2026-12-10 20:34 UTC';
const SENTENCES = 'Something went wrong loading this message.'
  + "You can still suspend, and we'll still try to send it, but we can't confirm it will arrive."
  + "If this keeps happening, send the Relay Manager team this line:";

function state(over: Partial<HookResult>): HookResult {
  return { data: undefined, outOfDate: false, ...over };
}

const region = () => screen.queryByRole('region', { name: "Message they'll get" });

describe('SuspensionMessagePreview', () => {
  beforeEach(() => { hook.mockReset(); hook.mockReturnValue(state({ outOfDate: true })); });

  it('heads the box "Message they\'ll get"', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={{ kind: 'no_reason' }} open />);
    expect(screen.getByRole('heading', { name: "Message they'll get" })).toBeInTheDocument();
  });

  it('asks for a reason first, and asks nothing', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={{ kind: 'no_reason' }} open />);
    expect(screen.getByText('Choose a reason to see the message.')).toBeInTheDocument();
    expect(hook).toHaveBeenLastCalledWith(PK, null, true);
  });

  it('asks for the fields to be fixed, and asks nothing', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={{ kind: 'invalid' }} open />);
    expect(screen.getByText('Fix the fields above to see the message.')).toBeInTheDocument();
    expect(hook).toHaveBeenLastCalledWith(PK, null, true);
  });

  it('passes the checked input to the hook', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
    expect(hook).toHaveBeenLastCalledWith(PK, { duration: READY.duration, message: READY.message }, true);
  });

  it('says it is loading before the first text', () => {
    render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
    expect(screen.getByText('Loading the message...')).toBeInTheDocument();
    expect(region()).not.toBeInTheDocument();
  });

  it('shows the text in a labelled region that keeps line breaks and is not live', () => {
    hook.mockReturnValue(state({ data: { text: TEXT } }));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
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
    render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
    expect(region()!.className).not.toMatch(/(^|\s)(max-h-|h-|overflow-|line-clamp-)/);
    // Nothing to scroll or press, so no stop for the Tab key between the note and the buttons.
    expect(region()!).not.toHaveAttribute('tabindex');
  });

  it('can shrink to the dialog, so a long unbroken note wraps instead of widening it', () => {
    hook.mockReturnValue(state({ data: { text: 'x'.repeat(500) } }));
    const { container } = render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
    // jsdom has no layout: the box is a grid item of the dialog, which needs min-w-0 to go below its longest word.
    expect(container.firstElementChild).toHaveClass('min-w-0');
    expect(region()!).toHaveClass('break-words');
  });

  it('keeps the last text, dimmed, with "updating..." beside the heading while the next loads', () => {
    hook.mockReturnValue(state({ data: { text: TEXT }, outOfDate: true }));
    render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
    expect(region()!.textContent).toBe(TEXT);
    expect(region()!.className).toContain('opacity-60');
    expect(screen.getByText('updating...')).toBeInTheDocument();
  });

  it('says what went wrong in the polite status area, and only the sentences are in it', () => {
    hook.mockReturnValue(state({ data: { receipt: LINE } }));
    const { container } = render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
    const live = container.querySelector('[aria-live]')!;
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live.textContent).toBe(SENTENCES);
    expect(region()).not.toBeInTheDocument();
    expect(screen.queryByText('Loading the message...')).not.toBeInTheDocument();
    expect(screen.getByText(LINE).closest('[aria-live]')).toBeNull();
  });

  it('leaves the status area untouched when another failure brings a new line', () => {
    hook.mockReturnValue(state({ data: { receipt: LINE } }));
    const { container, rerender } = render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
    const live = container.querySelector('[aria-live]')!;
    const observer = new MutationObserver(() => {});
    observer.observe(live, { childList: true, characterData: true, subtree: true, attributes: true });
    const later = 'suspend-preview: no answer from relay-manager, 2026-12-10 20:41 UTC';
    hook.mockReturnValue(state({ data: { receipt: later } }));
    rerender(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
    expect(screen.getByText(later)).toBeInTheDocument();
    expect(observer.takeRecords()).toEqual([]);
    // Still that same element: a replaced one would be announced, and leave nothing to observe.
    expect(container.querySelector('[aria-live]')).toBe(live);
    observer.disconnect();
  });

  describe('Copy', () => {
    const writeText = vi.fn();
    beforeEach(() => {
      writeText.mockReset();
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      hook.mockReturnValue(state({ data: { receipt: LINE } }));
    });
    const copyButton = () => screen.getByRole('button', { name: /^Cop/ });

    it('copies the line, from the keyboard too, and says so', async () => {
      writeText.mockResolvedValue(undefined);
      const user = userEvent.setup({ writeToClipboard: false });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
      expect(copyButton()).toHaveAccessibleName('Copy the line for the Relay Manager team');
      await user.tab();
      expect(copyButton()).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(writeText).toHaveBeenCalledExactlyOnceWith(LINE);
      expect(copyButton()).toHaveTextContent('Copied');
    });

    it('drops the hint once the line does copy', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      writeText.mockRejectedValueOnce(new Error('denied'));
      writeText.mockResolvedValue(undefined);
      render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
      await act(async () => { fireEvent.click(copyButton()); });
      expect(screen.getByText('Select the line to copy it')).toBeInTheDocument();
      await act(async () => { fireEvent.click(copyButton()); });
      expect(screen.queryByText('Select the line to copy it')).not.toBeInTheDocument();
      expect(copyButton()).toHaveTextContent('Copied');
      error.mockRestore();
    });

    it('does not call a new line copied', async () => {
      writeText.mockResolvedValue(undefined);
      const { rerender } = render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
      await act(async () => { fireEvent.click(copyButton()); });
      expect(copyButton()).toHaveTextContent('Copied');
      hook.mockReturnValue(state({ data: { receipt: `${LINE} later` } }));
      rerender(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
      expect(copyButton()).toHaveTextContent(/^Copy$/);
    });

    it.each([
      ['refuses', () => { writeText.mockRejectedValue(new Error('denied')); }],
      ['is missing', () => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }); }],
    ])('says to select the line by hand when the clipboard %s, and is heard saying it', async (_name, arrange) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      arrange();
      const { container, rerender } = render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
      // Its live area is there, empty, before the hint: one that arrives with its text may go unread.
      const hintArea = container.querySelectorAll('[aria-live="polite"]')[1];
      expect(hintArea.textContent).toBe('');
      await act(async () => { fireEvent.click(copyButton()); });
      expect(hintArea.textContent).toBe('Select the line to copy it');
      expect(hintArea).not.toHaveClass('sr-only');
      expect(error).toHaveBeenCalledTimes(1);
      expect(copyButton()).toHaveTextContent(/^Copy$/);
      expect(screen.getByText(LINE)).toBeInTheDocument();
      // The hint was about that line.
      hook.mockReturnValue(state({ data: { receipt: `${LINE} later` } }));
      rerender(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
      expect(hintArea.textContent).toBe('');
      error.mockRestore();
    });
  });

  it('has exactly one live region: the status line', () => {
    hook.mockReturnValue(state({ data: { text: TEXT } }));
    const { container } = render(<SuspensionMessagePreview pubkey={PK} input={READY} open />);
    const live = container.querySelectorAll('[aria-live]');
    expect(live).toHaveLength(1);
    expect(live[0]).toHaveAttribute('aria-live', 'polite');
    expect(live[0].textContent).toBe('');
  });
});
