// ABOUTME: Pins the rule for an action result that arrives after another action's toast.
// ABOUTME: The app shows one toast at a time, so a late result must not take away an open Undo.

import { act } from '@testing-library/react';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { getToasts, toast } from '@/hooks/useToast';
import { showLateResult } from './lateResultToast';

const POST = '7'.repeat(64);
const OTHER_POST = '6'.repeat(64);
// The report pane's Undo names its post the same way.
const onUndo = vi.fn();
const undo = createElement('button', { 'data-event-id': POST, onClick: onUndo }) as unknown as Parameters<typeof toast>[0]['action'];

function openToasts() {
  return getToasts().filter((t) => t.open);
}

function openUndoToast() {
  act(() => { toast({ title: 'Event deleted', description: 'The event has been removed from the relay.', action: undo }); });
}

describe('showLateResult', () => {
  it('shows the result when no toast is open', () => {
    act(() => { toast({ title: 'Earlier notice' }).dismiss(); });

    act(() => { showLateResult(toast, POST, { title: 'Event restored' }, false); });

    expect(openToasts()).toEqual([expect.objectContaining({ title: 'Event restored' })]);
  });

  it("drops a plain result while another action's toast is open", () => {
    openUndoToast();

    act(() => { showLateResult(toast, POST, { title: 'Event restored' }, false); });

    expect(openToasts()).toEqual([expect.objectContaining({
      title: 'Event deleted',
      description: 'The event has been removed from the relay.',
      action: undo,
    })]);
  });

  it("adds a warning to the open action toast's description, keeping its title and action", () => {
    openUndoToast();

    act(() => {
      showLateResult(toast, POST, {
        title: 'Restore applied but not recorded',
        description: 'ReportWatcher may reverse this decision.',
        variant: 'destructive',
      }, true);
    });

    expect(openToasts()).toEqual([expect.objectContaining({
      title: 'Event deleted',
      description: 'The event has been removed from the relay. Restore applied but not recorded. ReportWatcher may reverse this decision.',
      action: undo,
    })]);
  });

  it('a closed action toast does not hold the result back', () => {
    act(() => { toast({ title: 'Event deleted', action: undo }).dismiss(); });

    act(() => { showLateResult(toast, POST, { title: 'Event restored' }, false); });

    expect(openToasts()).toEqual([expect.objectContaining({ title: 'Event restored' })]);
  });

  it('an open toast with no action gives way to the result', () => {
    act(() => { toast({ title: 'Some other notice' }); });

    act(() => { showLateResult(toast, POST, { title: 'Event restored' }, false); });

    expect(openToasts()).toEqual([expect.objectContaining({ title: 'Event restored' })]);
  });
  it("says when the warning is about another post than the open toast's", () => {
    openUndoToast();

    act(() => { showLateResult(toast, OTHER_POST, { title: 'Event restored; audit log not recorded' }, true); });

    expect(openToasts()).toEqual([expect.objectContaining({
      title: 'Event deleted',
      description: 'The event has been removed from the relay. Another post: Event restored; audit log not recorded.',
    })]);
    // The Undo on the updated toast is still the open toast's own.
    onUndo.mockClear();
    (openToasts()[0].action as unknown as { props: { onClick: () => void } }).props.onClick();
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it("says when the warning is about an account, not a post", () => {
    openUndoToast();

    act(() => { showLateResult(toast, null, { title: 'User banned; audit log not recorded' }, true); });

    expect(openToasts()).toEqual([expect.objectContaining({
      title: 'Event deleted',
      description: 'The event has been removed from the relay. Account: User banned; audit log not recorded.',
      action: undo,
    })]);
  });

  it('shows the standalone text when the result shows on its own', () => {
    act(() => { toast({ title: 'Earlier notice' }).dismiss(); });

    act(() => {
      showLateResult(toast, POST, { title: 'Event deleted; audit log not recorded', standaloneText: 'Verifying...' }, true);
    });

    expect(openToasts()).toEqual([expect.objectContaining({
      title: 'Event deleted; audit log not recorded',
      description: 'Verifying...',
    })]);
    // Not a toast prop: it would reach the DOM.
    expect(openToasts()[0]).not.toHaveProperty('standaloneText');
  });

  it('leaves the standalone text out when the warning joins another toast', () => {
    openUndoToast();

    act(() => {
      showLateResult(toast, POST, { title: 'Event deleted; audit log not recorded', standaloneText: 'Verifying...' }, true);
    });

    expect(openToasts()).toEqual([expect.objectContaining({
      description: 'The event has been removed from the relay. Event deleted; audit log not recorded.',
    })]);
  });
});
