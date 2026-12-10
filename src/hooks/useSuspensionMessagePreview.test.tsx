// ABOUTME: Pins when the suspend dialog asks for the message preview: only for checked input,
// ABOUTME: once per pause in typing, with the last text kept on screen while the next loads.
import { act, render, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager, onlineManager } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SuspensionDuration } from '../../shared/suspension';
import type { SuspensionMessage } from '../../shared/suspension-message';

const previewSuspensionMessage = vi.hoisted(() => vi.fn());

vi.mock('@/hooks/useAdminApi', () => ({
  useAdminApi: () => ({ previewSuspensionMessage }),
}));

import { ApiError } from '@/lib/adminApi';
import { PREVIEW_PAUSE_MS, useSuspensionMessagePreview } from './useSuspensionMessagePreview';

const PK = 'ab'.repeat(32);
const FAILED = { receipt: expect.stringMatching(/^suspend-preview: /) };
type Ready = { duration: SuspensionDuration | null; message: SuspensionMessage } | null;
const ready = (note: string): Ready => ({ duration: { value: 3, unit: 'days' }, message: { reason: 'other', note } });

// Plain defaults: the hook's own settings are under test.
function Wrapper({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient());
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

// The dialog opening and closing under an app that stays up, as the one QueryClient does.
function openAndClose(note: string) {
  const client = new QueryClient();
  function Dialog() {
    const { data } = useSuspensionMessagePreview(PK, ready(note), true);
    return <>{data && JSON.stringify(data)}</>;
  }
  const app = (open: boolean) => <QueryClientProvider client={client}>{open && <Dialog />}</QueryClientProvider>;
  const { rerender, container } = render(app(true));
  return { client, container, open: () => rerender(app(true)), close: () => rerender(app(false)) };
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
    renderHook(() => useSuspensionMessagePreview(PK, null, true), { wrapper: Wrapper });
    await pass(5000);
    expect(previewSuspensionMessage).not.toHaveBeenCalled();
  });

  it('asks once, after the pause, with the account and the input', async () => {
    const input = ready('a');
    const { result } = renderHook(() => useSuspensionMessagePreview(PK, input, true), { wrapper: Wrapper });
    await pass(PREVIEW_PAUSE_MS - 1);
    expect(previewSuspensionMessage).not.toHaveBeenCalled();
    await pass(1);
    expect(previewSuspensionMessage).toHaveBeenCalledExactlyOnceWith(PK, input);
    expect(result.current.data).toEqual({ text: 'TEXT a' });
  });

  it('sends one request for changes 100 ms apart, with the last value', async () => {
    const { rerender } = renderHook(({ r }) => useSuspensionMessagePreview(PK, r, true), { wrapper: Wrapper, initialProps: { r: ready('a') } });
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
    const { rerender } = renderHook(({ r }) => useSuspensionMessagePreview(PK, r, true), { wrapper: Wrapper, initialProps: { r: ready('a') } });
    await pass(300);
    rerender({ r: ready('a') });
    await pass(100);
    expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps the last text while the next is fetching', async () => {
    const { result, rerender } = renderHook(({ r }) => useSuspensionMessagePreview(PK, r, true), { wrapper: Wrapper, initialProps: { r: ready('a') } });
    await pass(PREVIEW_PAUSE_MS);
    expect(result.current.data).toEqual({ text: 'TEXT a' });

    let finish!: (v: unknown) => void;
    previewSuspensionMessage.mockImplementationOnce(() => new Promise(r => { finish = r; }));
    rerender({ r: ready('b') });
    await pass(PREVIEW_PAUSE_MS);
    expect(result.current.outOfDate).toBe(true);
    expect(result.current.data).toEqual({ text: 'TEXT a' });

    await act(async () => { finish({ text: 'TEXT b' }); });
    await pass(0);
    expect(result.current.data).toEqual({ text: 'TEXT b' });
    expect(result.current.outOfDate).toBe(false);
  });

  describe('marks the kept text out of date', () => {
    async function showing(note: string) {
      const view = renderHook(({ r }) => useSuspensionMessagePreview(PK, r, true), { wrapper: Wrapper, initialProps: { r: ready(note) } });
      await pass(PREVIEW_PAUSE_MS);
      expect(view.result.current).toMatchObject({ data: { text: `TEXT ${note}` }, outOfDate: false });
      return view;
    }

    it('from the edit itself, before the pause ends', async () => {
      const { result, rerender } = await showing('a');
      rerender({ r: ready('ab') });
      expect(result.current).toMatchObject({ data: { text: 'TEXT a' }, outOfDate: true });
      await pass(PREVIEW_PAUSE_MS);
      expect(result.current).toMatchObject({ data: { text: 'TEXT ab' }, outOfDate: false });
    });

    it('for as long as typing goes on, though nothing is asked', async () => {
      const { result, rerender } = await showing('a');
      for (let i = 1; i <= 12; i++) {
        rerender({ r: ready('a'.repeat(i + 1)) });
        await pass(PREVIEW_PAUSE_MS / 4);
        expect(result.current).toMatchObject({ data: { text: 'TEXT a' }, outOfDate: true });
      }
      expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
    });

    it('when the input stops being ready and then is ready with another value', async () => {
      const { result, rerender } = await showing('a');
      rerender({ r: null });
      await pass(PREVIEW_PAUSE_MS * 2);
      rerender({ r: ready('b') });
      expect(result.current).toMatchObject({ data: { text: 'TEXT a' }, outOfDate: true });
    });

    it('but not once an edit is undone', async () => {
      const { result, rerender } = await showing('a');
      rerender({ r: ready('ab') });
      rerender({ r: ready('a') });
      expect(result.current).toMatchObject({ data: { text: 'TEXT a' }, outOfDate: false });
    });
  });

  describe('gives the line to send when there is no message', () => {
    beforeEach(() => { vi.setSystemTime(new Date('2026-12-10T20:34:10Z')); });

    it.each([
      ['the worker says why', () => Promise.resolve({ unavailable: { cause: 'status', status: 503 } }), 'moderation-service answered 503'],
      ['the worker has no route', () => Promise.reject(new ApiError('HTTP 404: ', 404)), 'relay-manager answered 404'],
      ['the login is refused', () => Promise.reject(new ApiError('You need to be signed in with Divine to do this.', 401, '', 'moderator_login_required')), 'relay-manager answered 401'],
      ['the network is down', () => Promise.reject(new TypeError('Failed to fetch')), 'no answer from relay-manager'],
    ])('%s, without retrying', async (_name, answer, words) => {
      previewSuspensionMessage.mockImplementation(answer);
      const { result } = renderHook(() => useSuspensionMessagePreview(PK, ready('a'), true), { wrapper: Wrapper });
      await pass(PREVIEW_PAUSE_MS);
      await pass(5000);
      expect(result.current).toEqual({ data: { receipt: `suspend-preview: ${words}, 2026-12-10 20:34 UTC` }, outOfDate: false });
      expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
    });

    it('with the time that failure arrived, not the time it was asked for or is read', async () => {
      let fail!: (e: unknown) => void;
      previewSuspensionMessage.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
      const { result, rerender } = renderHook(({ r }) => useSuspensionMessagePreview(PK, r, true), { wrapper: Wrapper, initialProps: { r: ready('a') } });
      await pass(PREVIEW_PAUSE_MS);
      vi.setSystemTime(new Date('2026-12-10T20:36:00Z'));
      await act(async () => { fail(new TypeError('Failed to fetch')); });
      await pass(0);
      const line = 'suspend-preview: no answer from relay-manager, 2026-12-10 20:36 UTC';
      expect(result.current.data).toEqual({ receipt: line });
      vi.setSystemTime(new Date('2026-12-10T20:50:00Z'));
      rerender({ r: ready('a') });
      expect(result.current.data).toEqual({ receipt: line });
    });

    it('with nothing of the note, the account or the error in it', async () => {
      const note = 'ZEBRA-7731';
      previewSuspensionMessage.mockRejectedValue(Object.assign(new Error(`boom ${note} ${PK} https://x.test`), { name: `Err ${note}`, code: note }));
      const { result } = renderHook(() => useSuspensionMessagePreview(PK, ready(note), true), { wrapper: Wrapper });
      await pass(PREVIEW_PAUSE_MS);
      expect(result.current.data).toEqual({ receipt: 'suspend-preview: no answer from relay-manager, 2026-12-10 20:34 UTC' });
    });
  });

  it('never brings an earlier text back between failures', async () => {
    const seen: unknown[] = [];
    const { rerender } = renderHook(({ r }) => {
      const preview = useSuspensionMessagePreview(PK, r, true);
      seen.push(preview.data);
      return preview;
    }, { wrapper: Wrapper, initialProps: { r: ready('a') } });
    await pass(PREVIEW_PAUSE_MS);
    previewSuspensionMessage.mockRejectedValue(new ApiError('HTTP 404: ', 404));
    rerender({ r: ready('b') });
    await pass(PREVIEW_PAUSE_MS);
    expect(seen.at(-1)).toEqual(FAILED);

    seen.length = 0;
    rerender({ r: ready('c') });
    await pass(PREVIEW_PAUSE_MS);
    expect(previewSuspensionMessage).toHaveBeenCalledTimes(3);
    expect(seen.length).toBeGreaterThan(0);
    for (const data of seen) expect(data).toEqual(FAILED);
  });

  describe('coming back to the window', () => {
    const comeBack = async () => {
      act(() => { focusManager.setFocused(false); });
      act(() => { focusManager.setFocused(true); });
      await pass(0);
    };
    afterEach(() => { focusManager.setFocused(undefined); });

    it('asks again after a failure', async () => {
      previewSuspensionMessage.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { result } = renderHook(() => useSuspensionMessagePreview(PK, ready('a'), true), { wrapper: Wrapper });
      await pass(PREVIEW_PAUSE_MS);
      expect(result.current.data).toEqual(FAILED);
      await comeBack();
      expect(result.current.data).toEqual({ text: 'TEXT a' });
    });

    it('does not ask again for a message already shown', async () => {
      const { result } = renderHook(() => useSuspensionMessagePreview(PK, ready('a'), true), { wrapper: Wrapper });
      await pass(PREVIEW_PAUSE_MS);
      expect(result.current.data).toEqual({ text: 'TEXT a' });
      await comeBack();
      expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe('offline', () => {
    // What fetch does with no network.
    const noNetwork = () => previewSuspensionMessage.mockRejectedValue(new TypeError('Failed to fetch'));
    afterEach(() => { onlineManager.setOnline(true); });

    it('says the message cannot be shown instead of keeping the old text', async () => {
      const { result, rerender } = renderHook(({ r }) => useSuspensionMessagePreview(PK, r, true), { wrapper: Wrapper, initialProps: { r: ready('a') } });
      await pass(PREVIEW_PAUSE_MS);
      expect(result.current.data).toEqual({ text: 'TEXT a' });
      act(() => { onlineManager.setOnline(false); });
      noNetwork();
      rerender({ r: ready('b') });
      await pass(PREVIEW_PAUSE_MS);
      expect(result.current).toEqual({ data: FAILED, outOfDate: false });
    });

    it('asks again on reconnecting, while the dialog is open', async () => {
      const { result } = renderHook(() => useSuspensionMessagePreview(PK, ready('a'), true), { wrapper: Wrapper });
      act(() => { onlineManager.setOnline(false); });
      previewSuspensionMessage.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await pass(PREVIEW_PAUSE_MS);
      expect(result.current.data).toEqual(FAILED);
      act(() => { onlineManager.setOnline(true); });
      await pass(0);
      expect(result.current.data).toEqual({ text: 'TEXT a' });
    });

    it('leaves no note behind and sends nothing on reconnecting, once the dialog is closed', async () => {
      act(() => { onlineManager.setOnline(false); });
      noNetwork();
      const { client, close } = openAndClose('a');
      await pass(PREVIEW_PAUSE_MS);
      close();
      await pass(0);
      expect(client.getQueryCache().getAll()).toEqual([]);
      previewSuspensionMessage.mockClear();
      act(() => { onlineManager.setOnline(true); });
      await pass(5000);
      expect(previewSuspensionMessage).not.toHaveBeenCalled();
    });
  });

  describe('closing the dialog', () => {
    it('means opening it again with the same choices asks again', async () => {
      const { container, open, close } = openAndClose('a');
      await pass(PREVIEW_PAUSE_MS);
      expect(container.textContent).toBe('{"text":"TEXT a"}');
      close();
      await pass(0);
      open();
      await pass(PREVIEW_PAUSE_MS);
      expect(previewSuspensionMessage).toHaveBeenCalledTimes(2);
    });

    it('drops the message and its note from the cache', async () => {
      const { client, close } = openAndClose('a');
      await pass(PREVIEW_PAUSE_MS);
      expect(client.getQueryCache().getAll()).toHaveLength(1);
      close();
      await pass(0);
      expect(client.getQueryCache().getAll()).toEqual([]);
    });

    it('mid-request leaves no note in the cache once the request settles', async () => {
      let finish!: (v: unknown) => void;
      previewSuspensionMessage.mockImplementationOnce(() => new Promise(r => { finish = r; }));
      const { client, close } = openAndClose('a');
      await pass(PREVIEW_PAUSE_MS);
      expect(previewSuspensionMessage).toHaveBeenCalledTimes(1);
      close();
      await act(async () => { finish({ text: 'TEXT a' }); });
      await pass(0);
      expect(client.getQueryCache().getAll()).toEqual([]);
    });
  });
});
