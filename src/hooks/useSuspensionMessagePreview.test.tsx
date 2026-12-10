// ABOUTME: Pins when the suspend dialog asks for the message preview: only for checked input,
// ABOUTME: once per pause in typing, with the last text kept on screen while the next loads.
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SuspensionDuration } from '../../shared/suspension';
import type { SuspensionMessage } from '../../shared/suspension-message';

const previewSuspensionMessage = vi.hoisted(() => vi.fn());

vi.mock('@/hooks/useAdminApi', () => ({
  useAdminApi: () => ({ previewSuspensionMessage }),
}));

import { PREVIEW_PAUSE_MS, useSuspensionMessagePreview } from './useSuspensionMessagePreview';

const PK = 'ab'.repeat(32);
type Ready = { duration: SuspensionDuration | null; message: SuspensionMessage } | null;
const ready = (note: string): Ready => ({ duration: { value: 3, unit: 'days' }, message: { reason: 'other', note } });

function wrapper({ children }: { children: ReactNode }) {
  // No retry default here: the hook's own retry setting is under test.
  const client = new QueryClient();
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

// Advance fake time, then let the query's promises settle.
// TanStack Query batches its notifications on a zero-delay timer, hence the second step.
async function pass(ms: number) {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

describe('useSuspensionMessagePreview', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    previewSuspensionMessage.mockReset();
    previewSuspensionMessage.mockImplementation(async (_pk: string, s: { message: SuspensionMessage }) => ({ text: `TEXT ${s.message.note}` }));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('pauses for 400 ms', () => {
    expect(PREVIEW_PAUSE_MS).toBe(400);
  });

  it('asks nothing while the input is not ready', async () => {
    renderHook(() => useSuspensionMessagePreview(PK, null), { wrapper });
    await pass(5000);
    expect(previewSuspensionMessage).not.toHaveBeenCalled();
  });

  it('asks once, after the pause, with the account and the input', async () => {
    const input = ready('a');
    const { result } = renderHook(() => useSuspensionMessagePreview(PK, input), { wrapper });
    await pass(PREVIEW_PAUSE_MS - 1);
    expect(previewSuspensionMessage).not.toHaveBeenCalled();
    await pass(1);
    expect(previewSuspensionMessage).toHaveBeenCalledExactlyOnceWith(PK, input);
    expect(result.current.data).toEqual({ text: 'TEXT a' });
  });

  it('sends one request for changes 100 ms apart, with the last value', async () => {
    const { rerender } = renderHook(({ r }) => useSuspensionMessagePreview(PK, r), { wrapper, initialProps: { r: ready('a') } });
    await pass(100);
    rerender({ r: ready('ab') });
    await pass(100);
    rerender({ r: ready('abc') });
    await pass(PREVIEW_PAUSE_MS - 1);
    expect(previewSuspensionMessage).not.toHaveBeenCalled();
    await pass(1);
    expect(previewSuspensionMessage).toHaveBeenCalledExactlyOnceWith(PK, ready('abc'));
  });

  it('treats an equal input on a new render as no change', async () => {
    const { rerender } = renderHook(({ r }) => useSuspensionMessagePreview(PK, r), { wrapper, initialProps: { r: ready('a') } });
    await pass(300);
    rerender({ r: ready('a') });
    await pass(100);
    expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps the last text while the next is fetching', async () => {
    const { result, rerender } = renderHook(({ r }) => useSuspensionMessagePreview(PK, r), { wrapper, initialProps: { r: ready('a') } });
    await pass(PREVIEW_PAUSE_MS);
    expect(result.current.data).toEqual({ text: 'TEXT a' });

    let finish!: (v: unknown) => void;
    previewSuspensionMessage.mockImplementationOnce(() => new Promise(r => { finish = r; }));
    rerender({ r: ready('b') });
    await pass(PREVIEW_PAUSE_MS);
    expect(result.current.isFetching).toBe(true);
    expect(result.current.data).toEqual({ text: 'TEXT a' });

    await act(async () => { finish({ text: 'TEXT b' }); });
    await pass(0);
    expect(result.current.data).toEqual({ text: 'TEXT b' });
    expect(result.current.isFetching).toBe(false);
  });

  it('reports a rejected request as an error, without retrying', async () => {
    previewSuspensionMessage.mockRejectedValue(new Error('HTTP 404'));
    const { result } = renderHook(() => useSuspensionMessagePreview(PK, ready('a')), { wrapper });
    await pass(PREVIEW_PAUSE_MS);
    await pass(5000);
    expect(result.current.isError).toBe(true);
    expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
  });
});
