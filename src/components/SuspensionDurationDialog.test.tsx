import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Only the preview box (rendered when the dialog is given a pubkey) reads this.
const previewSuspensionMessage = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useAdminApi', () => ({ useAdminApi: () => ({ previewSuspensionMessage }) }));

import { ApiError } from '@/lib/adminApi';
import { SuspensionDurationDialog } from './SuspensionDurationDialog';
import { SUSPENSION_NOTE_MAX } from '../../shared/suspension-message';
import { DURATION_ERROR, formatSuspensionEnd, suspensionEndsAt } from '../../shared/suspension';

type Props = Parameters<typeof SuspensionDurationDialog>[0];

function renderDialog(over: Partial<Props> = {}) {
  const props: Props = {
    open: true,
    onOpenChange: vi.fn(),
    mode: 'suspend',
    isPending: false,
    onConfirm: vi.fn(),
    ...over,
  };
  render(<SuspensionDurationDialog {...props} />);
  return props;
}

const length = () => screen.getByLabelText('Length');
const unit = () => screen.getByRole('combobox', { name: 'Unit' });
const setLength = (v: string) => fireEvent.change(length(), { target: { value: v } });

const reason = () => screen.getByRole('combobox', { name: 'Reason' });
const note = () => screen.getByRole('textbox', { name: /^Note to the person/ });
const setReason = (v: string) => fireEvent.change(reason(), { target: { value: v } });
const setNote = (v: string) => fireEvent.change(note(), { target: { value: v } });
const suspend = () => screen.getByRole('button', { name: 'Suspend' });

// Radix starts listening for outside clicks a tick after the dialog opens.
const clickOutside = async () => {
  await act(async () => { await new Promise((r) => setTimeout(r)); });
  fireEvent.pointerDown(document.body);
  fireEvent.click(document.body);
};

describe('SuspensionDurationDialog', () => {
  it('titles the suspend dialog and confirms a 3 day suspension', async () => {
    const props = renderDialog();
    expect(screen.getByRole('heading', { name: 'Suspend account' })).toBeInTheDocument();
    expect(unit()).toHaveValue('days');
    setLength('3');
    setReason('harassment_dms');
    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
    await waitFor(() => expect(props.onConfirm).toHaveBeenCalledWith({ value: 3, unit: 'days' }, { reason: 'harassment_dms' }));
  });

  it.each(['0', '1.5', '-2', '366', ''])('disables confirm and shows the duration rule for %j days', (value) => {
    renderDialog();
    setReason('harassment_dms');
    setLength(value);
    expect(screen.getByRole('button', { name: 'Suspend' })).toBeDisabled();
    expect(screen.getByText(DURATION_ERROR)).toBeInTheDocument();
    expect(screen.queryByText(/^Ends /)).not.toBeInTheDocument();
  });

  it('enables confirm for 3 days and previews the end', () => {
    // The preview reads the clock at render, so it is one of the two values
    // computed either side of it (they differ only if a minute turns over).
    const ends = () => `Ends ${formatSuspensionEnd(suspensionEndsAt({ value: 3, unit: 'days' }, new Date()))}`;
    const before = ends();
    renderDialog();
    setLength('3');
    setReason('harassment_dms');
    const after = ends();
    expect(screen.getByRole('button', { name: 'Suspend' })).toBeEnabled();
    expect(screen.queryByText(DURATION_ERROR)).not.toBeInTheDocument();
    expect([before, after]).toContain(screen.getByText(/^Ends /).textContent);
  });

  it('checks the range in the unit chosen: 366 hours is allowed, 366 days is not', () => {
    renderDialog();
    setReason('harassment_dms');
    setLength('366');
    expect(screen.getByRole('button', { name: 'Suspend' })).toBeDisabled();
    fireEvent.change(unit(), { target: { value: 'hours' } });
    expect(screen.getByRole('button', { name: 'Suspend' })).toBeEnabled();
  });

  it('confirms in hours when Hours is chosen', async () => {
    const props = renderDialog();
    fireEvent.change(unit(), { target: { value: 'hours' } });
    setLength('12');
    setReason('harassment_dms');
    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
    await waitFor(() => expect(props.onConfirm).toHaveBeenCalledWith({ value: 12, unit: 'hours' }, { reason: 'harassment_dms' }));
  });

  it('No end date disables the length fields and confirms with null', async () => {
    const props = renderDialog();
    setLength('0');
    setReason('harassment_dms');
    fireEvent.click(screen.getByRole('checkbox', { name: 'No end date' }));
    expect(length()).toBeDisabled();
    expect(unit()).toBeDisabled();
    // The invalid length no longer matters.
    expect(screen.queryByText(DURATION_ERROR)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
    await waitFor(() => expect(props.onConfirm).toHaveBeenCalledWith(null, { reason: 'harassment_dms' }));
  });

  it('shows the pending label and disables confirm while pending', () => {
    renderDialog({ isPending: true });
    setLength('3');
    expect(screen.getByRole('button', { name: 'Suspending...' })).toBeDisabled();
  });

  it('closes after a confirm that succeeds', async () => {
    const props = renderDialog({ onConfirm: vi.fn().mockResolvedValue(undefined) });
    setLength('3');
    setReason('harassment_dms');
    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
    await waitFor(() => expect(props.onOpenChange).toHaveBeenCalledWith(false));
  });

  it('stays open after a confirm that fails, so the moderator can retry', async () => {
    const props = renderDialog({ onConfirm: vi.fn().mockRejectedValue(new Error('refused')) });
    setLength('3');
    setReason('harassment_dms');
    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
    await waitFor(() => expect(props.onConfirm).toHaveBeenCalled());
    expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
  });

  describe('message to the person', () => {
    // Everything but the part under test is filled in, so a disabled Suspend is that part's doing.
    const open = (over: Partial<Props> = {}) => { const p = renderDialog(over); setLength('3'); return p; };

    it('explains how the reason and details will be used', () => {
      open();
      const line = screen.getByText("We'll try to send them a message with this reason and any details you add.");
      expect(line.compareDocumentPosition(reason()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('needs a reason', () => {
      open();
      expect(suspend()).toBeDisabled();
      setReason('content_guidelines');
      expect(suspend()).toBeEnabled();
    });

    it('confirms with everything chosen', async () => {
      const props = open();
      setReason('harassment_comments');
      fireEvent.click(screen.getByRole('radio', { name: 'This follows an earlier suspension' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Warn that a future violation means a ban' }));
      setNote('  First line\n\nSecond line  ');
      fireEvent.click(suspend());
      await waitFor(() => expect(props.onConfirm).toHaveBeenCalledWith({ value: 3, unit: 'days' }, {
        reason: 'harassment_comments', qualifier: 'follows_earlier', banWarning: true, note: 'First line\n\nSecond line',
      }));
    });

    // Check the draft was converted to the canonical message with unused fields omitted.
    it('leaves out what was cleared again', async () => {
      const onConfirm = vi.fn();
      open({ onConfirm });
      setReason('harassment_dms');
      fireEvent.click(screen.getByRole('radio', { name: 'This is a more serious violation' }));
      fireEvent.click(screen.getByRole('radio', { name: 'None' }));
      const warn = screen.getByRole('checkbox', { name: 'Warn that a future violation means a ban' });
      fireEvent.click(warn);
      fireEvent.click(warn);
      setNote('   ');
      fireEvent.click(suspend());
      await waitFor(() => expect(onConfirm).toHaveBeenCalled());
      expect(onConfirm.mock.calls[0][1]).toStrictEqual({ reason: 'harassment_dms' });
    });

    it.each(['', '   ', '\u200B\u2060', '\u2800'])('Other needs a note someone can see, not %j', (blank) => {
      open();
      setReason('other');
      expect(screen.getByRole('textbox', { name: 'Note to the person (required)' })).toBeInTheDocument();
      setNote('something');
      expect(suspend()).toBeEnabled();
      setNote(blank);
      expect(suspend()).toBeDisabled();
      expect(screen.getByText(/the note is the only reason they get/)).toBeInTheDocument();
    });

    it('keeps the note optional for the other reasons', () => {
      open();
      setReason('harassment_dms');
      expect(screen.getByRole('textbox', { name: 'Note to the person (optional)' })).toBeInTheDocument();
      expect(suspend()).toBeEnabled();
    });

    // An emoji is one character to the limit and two to .length; outer spaces are not sent.
    it('counts the note as the server does', () => {
      open();
      setReason('harassment_dms');
      const full = '\u{1F600}'.repeat(SUSPENSION_NOTE_MAX);
      setNote(`  ${full}  `);
      expect(screen.getByText('500/500')).toBeInTheDocument();
      expect(suspend()).toBeEnabled();
      expect(note()).not.toHaveAttribute('maxlength');
      setNote(`${full}a`);
      expect(screen.getByText('501/500')).toBeInTheDocument();
      expect(screen.getByText('Shorten the note to 500 characters.')).toBeInTheDocument();
      expect(note()).toBeInvalid();
      expect(suspend()).toBeDisabled();
    });

    // suspensionNoteLength stops counting characters past 2,000 UTF-16 units, so 1,001 emoji
    // (2,002 units) must not jump to 2002. Under that cap the cleaned count stays: trailing spaces
    // are not sent, so they are not counted.
    it('keeps counting characters in a note far over the limit', () => {
      open();
      setReason('harassment_dms');
      setNote(`${'a'.repeat(501)}${' '.repeat(100)}`);
      expect(screen.getByText('501/500')).toBeInTheDocument();
      setNote('\u{1F600}'.repeat(1000));
      expect(screen.getByText('1000/500')).toBeInTheDocument();
      setNote('\u{1F600}'.repeat(1001));
      expect(screen.getByText('1001/500')).toBeInTheDocument();
      expect(screen.getByText('Shorten the note to 500 characters.')).toBeInTheDocument();
      expect(suspend()).toBeDisabled();
    });

    it('keeps what was typed after a failure, and sends the same again', async () => {
      const onConfirm = vi.fn().mockRejectedValue(new Error('refused'));
      open({ onConfirm });
      setReason('other');
      setNote('Typed once');
      fireEvent.click(suspend());
      await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
      expect(note()).toHaveValue('Typed once');
      fireEvent.click(suspend());
      await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
      expect(onConfirm.mock.calls[1]).toEqual(onConfirm.mock.calls[0]);
    });

    it('cannot be dismissed while the suspend is running, so a failure never loses the note', () => {
      const props = renderDialog({ isPending: true });
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(props.onOpenChange).not.toHaveBeenCalled();
    });

    // The caller's isPending arrives a render later, so it cannot stop the second click of a pair.
    it('sends once for two clicks in a row, and again after a failure', async () => {
      let fail!: (e: Error) => void;
      const onConfirm = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
      open({ onConfirm });
      setReason('harassment_dms');
      fireEvent.click(suspend());
      fireEvent.click(suspend());
      expect(onConfirm).toHaveBeenCalledTimes(1);
      await act(async () => { fail(new Error('refused')); });
      fireEvent.click(suspend());
      expect(onConfirm).toHaveBeenCalledTimes(2);
    });

    it('keeps the dialog and the note after a stray click outside', async () => {
      const props = open();
      setNote('Half a note');
      await clickOutside();
      expect(props.onOpenChange).not.toHaveBeenCalled();
      expect(note()).toHaveValue('Half a note');
    });

    // A screen reader announces text put into a live region, not a region that arrives with its text.
    it('has the problem line in place before there is a problem', () => {
      open();
      const status = screen.getByRole('status');
      expect(status).toBeEmptyDOMElement();
      expect(status).not.toHaveClass('empty:hidden');
      setReason('other');
      expect(screen.getByRole('status')).toBe(status);
      expect(status).toHaveTextContent(/the note is the only reason they get/);
    });

    it('can be dismissed with Escape otherwise', () => {
      const props = renderDialog();
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      expect(props.onOpenChange).toHaveBeenCalledWith(false);
    });

    it('says the person is not told the length only when it will not be, and there is one', () => {
      const line = /won't be told a length or end date while automatic lifting is off/;
      const { rerender } = render(<SuspensionDurationDialog open onOpenChange={vi.fn()} mode="suspend" isPending={false} onConfirm={vi.fn()} />);
      expect(screen.queryByText(line)).not.toBeInTheDocument();
      rerender(<SuspensionDurationDialog open onOpenChange={vi.fn()} mode="suspend" isPending={false} onConfirm={vi.fn()} endNotTold />);
      expect(screen.getByText(line)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('checkbox', { name: 'No end date' }));
      expect(screen.queryByText(line)).not.toBeInTheDocument();
    });
  });

  describe('change mode', () => {
    it('has its own title, confirm label and no No end date', async () => {
      const props = renderDialog({ mode: 'change', currentEndsAt: '2026-11-24T14:00:00.000Z' });
      expect(screen.getByRole('heading', { name: 'Change end date' })).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: 'No end date' })).not.toBeInTheDocument();
      expect(screen.getByText('Currently: Tue 24 Nov 2026, 14:00 UTC')).toBeInTheDocument();
      fireEvent.change(unit(), { target: { value: 'hours' } });
      setLength('12');
      fireEvent.click(screen.getByRole('button', { name: 'Change end date' }));
      await waitFor(() => expect(props.onConfirm).toHaveBeenCalledWith({ value: 12, unit: 'hours' }));
      expect(vi.mocked(props.onConfirm).mock.calls[0][1]).toBeUndefined();
    });

    it.each([false, true])('closes on a click outside (pending: %s)', async (isPending) => {
      const props = renderDialog({ mode: 'change', isPending });
      await clickOutside();
      expect(props.onOpenChange).toHaveBeenCalledWith(false);
    });

    it('asks for no message, and has no end-not-told line', () => {
      renderDialog({ mode: 'change', endNotTold: true });
      expect(screen.queryByRole('combobox', { name: 'Reason' })).not.toBeInTheDocument();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(screen.queryByText(/We'll try to send them a message/)).not.toBeInTheDocument();
      expect(screen.queryByText(/won't be told/)).not.toBeInTheDocument();
    });

    it('says "no end date" for a suspension without one', () => {
      renderDialog({ mode: 'change', currentEndsAt: null });
      expect(screen.getByText('Currently: no end date')).toBeInTheDocument();
    });

    // Unknown is not "no end date": the line is left out rather than guessed.
    it('leaves the Currently line out when the end is not known', () => {
      renderDialog({ mode: 'change', currentEndsAt: undefined });
      expect(screen.queryByText(/^Currently:/)).not.toBeInTheDocument();
    });

    // An end the dialog can't read is unknown, not a date: same words as the end line.
    it('says the end date is unavailable for an end it cannot parse', () => {
      renderDialog({ mode: 'change', currentEndsAt: 'not-a-date' });
      expect(screen.getByText('Suspended. End date unavailable')).toBeInTheDocument();
      expect(screen.queryByText(/NaN|undefined/)).not.toBeInTheDocument();
    });

    it('shows Saving... while pending', () => {
      renderDialog({ mode: 'change', isPending: true });
      expect(screen.getByRole('button', { name: 'Saving...' })).toBeDisabled();
    });
  });
});

describe('SuspensionDurationDialog message preview', () => {
  const PK = 'ab'.repeat(32);

  function renderWithPreview(over: Partial<Props> = {}) {
    const props: Props = { open: true, onOpenChange: vi.fn(), mode: 'suspend', isPending: false, onConfirm: vi.fn(), pubkey: PK, ...over };
    const client = new QueryClient();
    render(<QueryClientProvider client={client}><SuspensionDurationDialog {...props} /></QueryClientProvider>);
    return props;
  }

  it('shows no box without a pubkey', () => {
    renderDialog();
    expect(screen.queryByRole('heading', { name: "Message they'll get" })).not.toBeInTheDocument();
  });

  it('asks for a reason before one is picked', () => {
    previewSuspensionMessage.mockReset();
    renderWithPreview();
    expect(screen.getByRole('heading', { name: "Message they'll get" })).toBeInTheDocument();
    expect(screen.getByText('Choose a reason to see the message.')).toBeInTheDocument();
  });

  it('asks for the fields to be fixed when the length is wrong', () => {
    previewSuspensionMessage.mockReset();
    renderWithPreview();
    setReason('harassment_dms');
    setLength('0');
    expect(screen.getByText('Fix the fields above to see the message.')).toBeInTheDocument();
  });

  it('asks for the fields to be fixed when "Other" has no note', () => {
    previewSuspensionMessage.mockReset();
    renderWithPreview();
    setLength('3');
    setReason('other');
    expect(screen.getByText('Fix the fields above to see the message.')).toBeInTheDocument();
  });

  it('keeps Suspend enabled while the preview is loading', () => {
    previewSuspensionMessage.mockReset();
    previewSuspensionMessage.mockReturnValue(new Promise(() => {}));
    renderWithPreview();
    setLength('3');
    setReason('harassment_dms');
    expect(screen.getByText('Loading the message...')).toBeInTheDocument();
    expect(suspend()).toBeEnabled();
  });

  it.each([
    ['the worker says why', () => Promise.resolve({ unavailable: { cause: 'timeout', seconds: 3 } }), 'moderation-service timed out after 3s'],
    ['the worker refuses', () => Promise.reject(new ApiError('HTTP 404: ', 404)), 'relay-manager answered 404'],
    ['the worker is out of reach', () => Promise.reject(new TypeError('Failed to fetch')), 'no answer from relay-manager'],
  ])('keeps Suspend enabled when the preview fails and %s', async (_name, answer, words) => {
    previewSuspensionMessage.mockReset();
    previewSuspensionMessage.mockImplementation(answer);
    const { onConfirm } = renderWithPreview();
    setLength('3');
    setReason('harassment_dms');
    expect(await screen.findByText('Something went wrong loading this message.', undefined, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`^suspend-preview: ${words}, \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC$`))).toBeInTheDocument();
    expect(suspend()).toBeEnabled();
    await act(async () => { fireEvent.click(suspend()); });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('leaves the status area untouched while one failure follows another, so it is announced once', async () => {
    previewSuspensionMessage.mockReset();
    previewSuspensionMessage.mockRejectedValue(new TypeError('Failed to fetch'));
    renderWithPreview();
    setLength('3');
    setReason('harassment_dms');
    const live = (await screen.findByText('Something went wrong loading this message.', undefined, { timeout: 2000 })).closest('[aria-live]')!;

    // Collected as they are delivered: the waits below hand records over, so takeRecords() alone would miss them.
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver(records => { changes.push(...records); });
    observer.observe(live, { childList: true, characterData: true, subtree: true, attributes: true });
    setLength('4');
    await waitFor(() => expect(previewSuspensionMessage).toHaveBeenCalledTimes(2), { timeout: 2000 });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    changes.push(...observer.takeRecords());
    observer.disconnect();
    expect(changes).toEqual([]);
    expect(live).toBeInTheDocument();
    expect(live.textContent).toMatch(/^Something went wrong/);
  });

  it('replaces the failure with the message when asking again on return to the window succeeds', async () => {
    previewSuspensionMessage.mockReset();
    previewSuspensionMessage.mockResolvedValueOnce({ unavailable: { cause: 'timeout', seconds: 3 } });
    previewSuspensionMessage.mockResolvedValue({ text: 'Hi,\nsuspended.' });
    renderWithPreview();
    setLength('3');
    setReason('harassment_dms');
    await screen.findByText(/^suspend-preview: /, undefined, { timeout: 2000 });
    try {
      act(() => { focusManager.setFocused(false); });
      act(() => { focusManager.setFocused(true); });
      const r = await screen.findByRole('region', { name: "Message they'll get" }, { timeout: 2000 });
      expect(r.textContent).toBe('Hi,\nsuspended.');
      expect(screen.queryByText(/^suspend-preview: /)).not.toBeInTheDocument();
      expect(screen.queryByText('Something went wrong loading this message.')).not.toBeInTheDocument();
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('previews with no duration when "No end date" is ticked, and shows the text', async () => {
    previewSuspensionMessage.mockReset();
    previewSuspensionMessage.mockResolvedValue({ text: 'Hi,\nsuspended.' });
    renderWithPreview();
    fireEvent.click(screen.getByRole('checkbox', { name: 'No end date' }));
    setReason('harassment_dms');
    const r = await screen.findByRole('region', { name: "Message they'll get" }, { timeout: 2000 });
    expect(r.textContent).toBe('Hi,\nsuspended.');
    expect(previewSuspensionMessage).toHaveBeenCalledWith(PK, { duration: null, message: { reason: 'harassment_dms' } });
  });

  it('marks the text as updating from the first edit, and after the length is cleared and typed again', async () => {
    previewSuspensionMessage.mockReset();
    previewSuspensionMessage.mockImplementation(async (_pk: string, s: { duration: { value: number } }) => ({ text: `For ${s.duration.value} days.` }));
    renderWithPreview();
    setLength('3');
    setReason('harassment_dms');
    const box = () => screen.getByRole('region', { name: "Message they'll get" });
    await waitFor(() => expect(box().textContent).toBe('For 3 days.'), { timeout: 2000 });
    expect(screen.queryByText('updating...')).not.toBeInTheDocument();

    // Straight after each edit: no time passes, so the pause has not ended and nothing is being asked.
    setLength('4');
    expect(box().textContent).toBe('For 3 days.');
    expect(box().className).toContain('opacity-60');
    expect(screen.getByText('updating...')).toBeInTheDocument();

    setLength('');
    expect(screen.getByText('Fix the fields above to see the message.')).toBeInTheDocument();
    setLength('5');
    expect(box().textContent).toBe('For 3 days.');
    expect(screen.getByText('updating...')).toBeInTheDocument();
    expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(box().textContent).toBe('For 5 days.'), { timeout: 2000 });
    expect(screen.queryByText('updating...')).not.toBeInTheDocument();
  });

  describe('while the dialog fades out', () => {
    // jsdom runs no animations, so Radix would unmount the dialog at once. Give it an exit animation
    // that never ends, so the form stays mounted as it does for the length of the real one.
    function stayMounted() {
      const real = window.getComputedStyle.bind(window);
      vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        const style = real(el, pseudo);
        return new Proxy(style, {
          get(target, key) {
            if (key === 'animationName') return el.getAttribute('data-state') === 'closed' ? 'exit' : 'enter';
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });
    }
    function renderClosable() {
      const client = new QueryClient();
      const ui = (open: boolean) => (
        <QueryClientProvider client={client}>
          <SuspensionDurationDialog open={open} onOpenChange={vi.fn()} mode="suspend" isPending={false} onConfirm={vi.fn()} pubkey={PK} />
        </QueryClientProvider>
      );
      const { rerender } = render(ui(true));
      return { close: () => rerender(ui(false)) };
    }
    const box = () => screen.getByRole('region', { name: "Message they'll get", hidden: true });
    const afterThePause = () => act(async () => { await new Promise(r => setTimeout(r, 600)); });
    afterEach(() => { vi.restoreAllMocks(); });

    it('does not send choices that were still waiting for the pause', async () => {
      stayMounted();
      previewSuspensionMessage.mockReset();
      previewSuspensionMessage.mockResolvedValue({ text: 'Hi' });
      const { close } = renderClosable();
      setLength('3');
      setReason('harassment_dms');
      close();
      await afterThePause();
      expect(screen.getByText('Loading the message...')).toBeInTheDocument();
      expect(previewSuspensionMessage).not.toHaveBeenCalled();
    });

    it('keeps what the box shows, and asks nothing more', async () => {
      stayMounted();
      previewSuspensionMessage.mockReset();
      previewSuspensionMessage.mockResolvedValue({ text: 'Hi,\nsuspended.' });
      const { close } = renderClosable();
      setLength('3');
      setReason('harassment_dms');
      await waitFor(() => expect(box().textContent).toBe('Hi,\nsuspended.'), { timeout: 2000 });
      const before = box().outerHTML;
      close();
      expect(box().outerHTML).toBe(before);
      await afterThePause();
      expect(box().outerHTML).toBe(before);
      expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
    });

    it('leaves a message marked as updating that way', async () => {
      stayMounted();
      previewSuspensionMessage.mockReset();
      previewSuspensionMessage.mockResolvedValue({ text: 'Hi,\nsuspended.' });
      const { close } = renderClosable();
      setLength('3');
      setReason('harassment_dms');
      await waitFor(() => expect(box().textContent).toBe('Hi,\nsuspended.'), { timeout: 2000 });
      setLength('4');
      expect(screen.getByText('updating...')).toBeInTheDocument();
      close();
      await afterThePause();
      expect(screen.getByText('updating...')).toBeInTheDocument();
      expect(box().textContent).toBe('Hi,\nsuspended.');
      expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
    });

    it('does not ask again after a failure, on return to the window', async () => {
      stayMounted();
      previewSuspensionMessage.mockReset();
      previewSuspensionMessage.mockRejectedValue(new TypeError('Failed to fetch'));
      const { close } = renderClosable();
      setLength('3');
      setReason('harassment_dms');
      const line = await screen.findByText(/^suspend-preview: /, undefined, { timeout: 2000 });
      close();
      try {
        act(() => { focusManager.setFocused(false); });
        act(() => { focusManager.setFocused(true); });
        await afterThePause();
      } finally {
        focusManager.setFocused(undefined);
      }
      expect(line).toBeInTheDocument();
      expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the line about lifting being off', () => {
    previewSuspensionMessage.mockReset();
    previewSuspensionMessage.mockReturnValue(new Promise(() => {}));
    renderWithPreview({ endNotTold: true });
    setLength('3');
    expect(screen.getByText("They won't be told a length or end date while automatic lifting is off.")).toBeInTheDocument();
  });
});
