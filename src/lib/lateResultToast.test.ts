// ABOUTME: Pins the rule for an action result that arrives after another action's toast.
// ABOUTME: The app shows one toast at a time, so a late result must not take away an open Undo.

import { act } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { getToasts, toast } from '@/hooks/useToast';
import { showLateResult } from './lateResultToast';

const undo = { type: 'button' } as unknown as Parameters<typeof toast>[0]['action'];

function openToasts() {
  return getToasts().filter((t) => t.open);
}

function openUndoToast() {
  act(() => { toast({ title: 'Event deleted', description: 'The event has been removed from the relay.', action: undo }); });
}

describe('showLateResult', () => {
  it('shows the result when no toast is open', () => {
    act(() => { toast({ title: 'Earlier notice' }).dismiss(); });

    act(() => { showLateResult(toast, { title: 'Event restored' }, false); });

    expect(openToasts()).toEqual([expect.objectContaining({ title: 'Event restored' })]);
  });

  it("drops a plain result while another action's toast is open", () => {
    openUndoToast();

    act(() => { showLateResult(toast, { title: 'Event restored' }, false); });

    expect(openToasts()).toEqual([expect.objectContaining({
      title: 'Event deleted',
      description: 'The event has been removed from the relay.',
      action: undo,
    })]);
  });

  it("adds a warning to the open action toast's description, keeping its title and action", () => {
    openUndoToast();

    act(() => {
      showLateResult(toast, {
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

    act(() => { showLateResult(toast, { title: 'Event restored' }, false); });

    expect(openToasts()).toEqual([expect.objectContaining({ title: 'Event restored' })]);
  });

  it('an open toast with no action gives way to the result', () => {
    act(() => { toast({ title: 'Some other notice' }); });

    act(() => { showLateResult(toast, { title: 'Event restored' }, false); });

    expect(openToasts()).toEqual([expect.objectContaining({ title: 'Event restored' })]);
  });
});
