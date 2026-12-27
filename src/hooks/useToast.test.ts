import { describe, expect, it, vi } from 'vitest';
import { getToasts, toast, whenNoToastOpen } from './useToast';

describe('getToasts', () => {
  it('reads the toast store as it is now, open and then dismissed', () => {
    const shown = toast({ title: 'Video blocked; thumbnail NOT blocked' });
    expect(getToasts()).toContainEqual(expect.objectContaining({ id: shown.id, open: true }));

    shown.dismiss();
    expect(getToasts()).toContainEqual(expect.objectContaining({ id: shown.id, open: false }));
  });
});

// One toast shows at a time, so a late warning waits for the open one rather
// than replacing what it says.
describe('whenNoToastOpen', () => {
  it('runs at once when no toast is open', () => {
    toast({ title: 'earlier' }).dismiss();
    const run = vi.fn();
    whenNoToastOpen(run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('waits while a toast is open, then runs once when it closes', () => {
    const shown = toast({ title: 'Event restored' });
    const run = vi.fn();
    whenNoToastOpen(run);
    expect(run).not.toHaveBeenCalled();

    shown.dismiss();
    expect(run).toHaveBeenCalledTimes(1);
    toast({ title: 'later' }).dismiss();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('runs every waiting warning when the toast closes, not every other one', () => {
    const shown = toast({ title: 'Event restored' });
    const first = vi.fn();
    const second = vi.fn();
    whenNoToastOpen(first);
    whenNoToastOpen(second);

    shown.dismiss();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
