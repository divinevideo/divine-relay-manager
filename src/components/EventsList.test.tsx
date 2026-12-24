// ABOUTME: Tests EventsList search parsing plus the #164 A runtime paths:
// ABOUTME: ?event= internal nav, naddr lookup, banned id-fallback, parent links

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { QueryClientProvider, focusManager, onlineManager } from '@tanstack/react-query';
import { createQueryClient } from '@/lib/queryClient';
import { nip19 } from 'nostr-tools';
import type { NostrEvent, NostrFilter } from '@nostrify/nostrify';
import { EventsList } from './EventsList';
import { parseSearchInput } from '@/lib/searchInput';
import { RELAY_PROFILE_BADGE, RECENT_CONTENT_KINDS } from '@/lib/constants';
import { VIDEO_KINDS } from '@/lib/kindNames';
import { tokensFor, withAsModerator } from '@/test/adminApiMock';
import { queueEventAudit } from '@/lib/eventAuditQueue';

const PK = 'b'.repeat(64);

describe('parseSearchInput naddr', () => {
  it('parses an naddr into an address search mode', () => {
    const naddr = nip19.naddrEncode({ kind: 34236, pubkey: PK, identifier: 'vid1' });
    expect(parseSearchInput(naddr)).toEqual({
      type: 'address', addressKind: 34236, pubkey: PK, identifier: 'vid1',
    });
  });

  it('still parses nevent as event_id', () => {
    const nevent = nip19.neventEncode({ id: 'c'.repeat(64) });
    expect(parseSearchInput(nevent)).toEqual({ type: 'event_id', hex: 'c'.repeat(64) });
  });

  it('still parses npub as pubkey', () => {
    const npub = nip19.npubEncode(PK);
    expect(parseSearchInput(npub)).toEqual({ type: 'pubkey', hex: PK });
  });
});

// ---------------------------------------------------------------------------
// Render tests: the internal-nav lookup paths (#164 A, plan Task 8)
// ---------------------------------------------------------------------------

const relayQuery = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('@/hooks/useNostr', () => ({
  useNostr: () => ({ nostr: { query: relayQuery.fn } }),
}));

const rpc = vi.hoisted(() => ({ fn: vi.fn() }));
const eventModeration = vi.hoisted(() => ({
  hide: vi.fn(),
  restore: vi.fn(),
  verifyDeleted: vi.fn(),
  log: vi.fn(),
}));
const moderatorApi = withAsModerator({
  callRelayRpc: (...args: unknown[]) => rpc.fn(...args),
  // Banned posts are read through the shared useBannedEvents definition, which
  // calls listBannedEvents rather than callRelayRpc('listbannedevents'). Route it
  // to the same mock so the assertions below keep one source of relay data.
  listBannedEvents: () => rpc.fn('listbannedevents'),
  hideEvent: (...args: unknown[]) => eventModeration.hide(...args),
  restoreEvent: (...args: unknown[]) => eventModeration.restore(...args),
  verifyEventDeleted: (...args: unknown[]) => eventModeration.verifyDeleted(...args),
  logDecision: (...args: unknown[]) => eventModeration.log(...args),
  // The environment the shared event audit queue is keyed by.
  apiUrl: 'https://api.example.test',
});
vi.mock('@/hooks/useAdminApi', () => ({
  useAdminApi: () => moderatorApi,
}));

const MOD_TOKEN = 'moderator-login-token';
// The live token, read at call time, so a test can switch accounts mid-action.
const session = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: { pubkey: 'a'.repeat(64) },
    getModeratorToken: () => session.token,
  }),
}));

// EventsList gates its banned-event lookups on session presence, not on the
// resolved moderator identity: those lookups go through the worker, which
// authorizes them without a pubkey.
vi.mock('@/hooks/useDivineSession', () => ({
  useDivineSession: () => ({ isSignedIn: true }),
}));

// Profile loading is useAuthor's concern (tested elsewhere); tests set what it answered.
const authorState = vi.hoisted(() => ({
  result: { data: undefined, isLoading: false } as { data?: { isFunnelcakeUser?: boolean }; isLoading: boolean },
}));
vi.mock('@/hooks/useAuthor', () => ({
  useAuthor: () => authorState.result,
}));

const toast = vi.hoisted(() => vi.fn());
// The toasts in the store; a test sets another action's open toast here.
const getToasts = vi.hoisted(() => vi.fn().mockReturnValue([]));
const updateToast = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useToast', () => ({
  getToasts,
  updateToast,
  useToast: () => ({ toast }),
}));

// Heavy children irrelevant to lookup/nav behavior
vi.mock('@/components/EventDetail', () => ({
  EventDetail: ({ event, onSelectPubkey }: { event: NostrEvent; onSelectPubkey: (pubkey: string) => void }) => (
    <button onClick={() => onSelectPubkey(event.pubkey)}>View All by User</button>
  ),
}));
vi.mock('@/components/BulkDeleteByKind', () => ({
  BulkDeleteByKind: ({ onComplete }: { onComplete: () => void }) => (
    <button onClick={onComplete}>Complete bulk delete</button>
  ),
}));

// The batched parent-title hook is mocked so comment-row links are
// deterministic; calls are recorded to assert what resolution was requested
const titleCalls = vi.hoisted(() => ({ targets: [] as string[][] }));
vi.mock('@/hooks/useEventTitles', () => ({
  useEventTitles: (targets: string[]) => {
    titleCalls.targets.push(targets);
    return {
      titles: new Map(targets.map(t => [t, { target: t, title: 'Parent Video', encoded: 'nevent1parent' }])),
      isLoading: false,
    };
  },
}));

function event(over: Partial<NostrEvent>): NostrEvent {
  return {
    id: 'e'.repeat(64), pubkey: PK, kind: 1, content: '', tags: [],
    created_at: 1_750_000_000, sig: 'f'.repeat(128), ...over,
  };
}

// Route the relay mock by filter shape: the direct lookup queries by ids or
// by kind+author+#d; everything else is the infinite list query.
function setRelay({ byId = [], byAddress = [], list = [] }: {
  byId?: NostrEvent[]; byAddress?: NostrEvent[]; list?: NostrEvent[];
}) {
  relayQuery.fn.mockImplementation(async (filters: NostrFilter[]) => {
    const f = filters[0] ?? {};
    if (f.ids) return [...byId];
    if (f['#d']) return [...byAddress];
    if (f.until) return []; // pagination: pages after the first are empty
    return list.filter(row =>
      (!f.kinds || f.kinds.includes(row.kind)) && (!f.authors || f.authors.includes(row.pubkey)));
  });
}

// Probe MemoryRouter's current query string so tests can pin param consumption
const location = { search: '' };
const navigation = { go: (() => {}) as (delta: number) => void };
function LocationProbe() {
  location.search = useLocation().search;
  navigation.go = useNavigate();
  return null;
}

function renderEvents(initialEntry: string, client = createQueryClient()) {
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <EventsList relayUrl="wss://relay.test" />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...view, client };
}

function eventListViewport(container: HTMLElement): HTMLElement {
  const viewport = container.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]');
  if (!viewport) throw new Error('Missing event list viewport');
  return viewport;
}

async function pickKind(name: string) {
  fireEvent.click(screen.getByLabelText('Event Kind'));
  fireEvent.click(await screen.findByRole('option', { name }));
}

beforeEach(() => {
  moderatorApi.moderatorCall.mockClear();
  session.token = MOD_TOKEN;
  toast.mockClear();
  getToasts.mockReset().mockReturnValue([]);
  updateToast.mockReset();
  authorState.result = { data: undefined, isLoading: false };
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  relayQuery.fn.mockReset();
  rpc.fn.mockReset();
  rpc.fn.mockResolvedValue([]);
  eventModeration.hide.mockReset();
  eventModeration.hide.mockResolvedValue({ success: true, recorded: true });
  eventModeration.restore.mockReset();
  eventModeration.restore.mockResolvedValue({ success: true, recorded: true });
  eventModeration.verifyDeleted.mockReset();
  eventModeration.log.mockReset();
  eventModeration.log.mockResolvedValue(undefined);
  titleCalls.targets.length = 0;
  setRelay({});
});

it('replaces a pending first banned-events read after bulk delete by kind', async () => {
  const bannedEventReads = () => rpc.fn.mock.calls.filter(([method]) => method === 'listbannedevents').length;
  rpc.fn.mockImplementation((method: string) =>
    method === 'listbannedevents' && bannedEventReads() === 1
      ? new Promise(() => {})
      : Promise.resolve([]));
  renderEvents(`/events?pubkey=${PK}`);
  await waitFor(() => expect(bannedEventReads()).toBe(1));

  fireEvent.click(await screen.findByRole('button', { name: 'Complete bulk delete' }));

  await waitFor(() => expect(bannedEventReads()).toBe(2));
});

describe('EventsList internal navigation (#164 A)', () => {
  it('consumes ?event=<naddr> into an address lookup with the kind+author+d filter', async () => {
    const naddr = nip19.naddrEncode({ kind: 34236, pubkey: PK, identifier: 'vid1' });
    setRelay({ byAddress: [event({ id: 'd'.repeat(64), kind: 34236, content: 'the video', tags: [['d', 'vid1'], ['title', 'My Video']] })] });

    renderEvents(`/events?event=${naddr}`);

    await waitFor(() => {
      const addressFilter = relayQuery.fn.mock.calls
        .map(args => args[0]?.[0])
        .find((f: NostrFilter) => f?.['#d']);
      expect(addressFilter).toEqual({ kinds: [34236], authors: [PK], '#d': ['vid1'], limit: 1 });
    });

    // The param seeds the search box (visible, clearable), the status strip
    // reports the hit, and the resolved video renders in the detail pane
    expect(screen.getByDisplayValue(naddr)).toBeInTheDocument();
    expect(await screen.findByText('Event found')).toBeInTheDocument();
    expect(await screen.findByText(/the video/)).toBeInTheDocument();

    // The param is consumed from the URL — left in place, the effect would
    // re-fire and revert every later clear/re-search back to this event
    expect(location.search).not.toContain('event=');
  });

  it('shows a removed/banned parent for an event-id target via the getbannedevent fallback', async () => {
    const id = 'c'.repeat(64);
    const nevent = nip19.neventEncode({ id });
    setRelay({ byId: [] }); // gone from the live relay
    rpc.fn.mockImplementation(async (method: string) =>
      method === 'getbannedevent' ? event({ id, kind: 1, content: 'the banned parent' }) : []);

    renderEvents(`/events?event=${nevent}`);

    expect(await screen.findByText('Event found (banned)')).toBeInTheDocument();
    expect(screen.getByText('Banned event')).toBeInTheDocument();
    expect(rpc.fn).toHaveBeenCalledWith('getbannedevent', [id]);
  });

  it('labels an address-mode miss with the id-only banned-lookup caveat', async () => {
    const naddr = nip19.naddrEncode({ kind: 34236, pubkey: PK, identifier: 'gone' });
    setRelay({ byAddress: [] });

    renderEvents(`/events?event=${naddr}`);

    expect(await screen.findByText(/Banned events can only be retrieved by event id/i)).toBeInTheDocument();
  });

  it('renders an "on <parent>" link on a kind-1111 row and resolves only surviving rows', async () => {
    const shownTarget = '1'.repeat(64);
    const bannedTarget = '2'.repeat(64);
    const bannedId = '9'.repeat(64);
    setRelay({
      list: [
        event({ id: '8'.repeat(64), kind: 1111, content: 'visible comment', tags: [['E', shownTarget], ['K', '34236']] }),
        event({ id: bannedId, kind: 1111, content: 'banned comment', tags: [['E', bannedTarget], ['K', '34236']] }),
      ],
    });
    // The banned row is filtered out of the list before rendering
    rpc.fn.mockImplementation(async (method: string) =>
      method === 'listbannedevents' ? [{ id: bannedId }] : []);

    renderEvents(`/events?pubkey=${PK}`);

    const link = await screen.findByRole('link', { name: /on Parent Video/ });
    expect(link).toHaveAttribute('href', '/events?event=nevent1parent');

    // Only the rendered row's target is resolved — the filtered-out banned
    // row must not feed the batched title query (#165 review)
    await waitFor(() => {
      expect(titleCalls.targets.at(-1)).toEqual([shownTarget]);
    });
  });
});

describe('EventsList recorded moderation', () => {
  it('restores an event through the worker and replaces a pending ban-list read', async () => {
    const target = event({ id: 'd'.repeat(64), kind: 34236, content: 'review me' });
    setRelay({ list: [target] });
    rpc.fn.mockReturnValueOnce(new Promise(() => {}));
    const { client } = renderEvents('/events');

    await screen.findByText('review me');
    expect(client.getQueryState(['banned-events'])?.fetchStatus).toBe('fetching');
    const actions = screen.getByRole('button', { name: 'Event actions' });
    actions.focus();
    fireEvent.keyDown(actions, { key: 'Enter', code: 'Enter' });
    fireEvent.click(await screen.findByText('Moderate Event'));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: 'Allow Event' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Allow Event' }));

    await waitFor(() => expect(eventModeration.restore).toHaveBeenCalledWith(
      target.id,
      'Allowed from event list',
    ));
    expect(eventModeration.hide).not.toHaveBeenCalled();
    // Through asModerator(token) (#178).
    expect(tokensFor(moderatorApi, 'restoreEvent')).toEqual([MOD_TOKEN]);
    await waitFor(() => expect(client.getQueryData(['banned-events'])).toEqual([]));
  });
});

// An allow or ban from the events list writes a decision row, as EventActions'
// Restore Event and Ban Event do, under the same action names (#182). The row
// is written after the action lands, and a failed write leaves the action
// standing and is noted on every toast the action raises.
describe('EventsList audit log (#182)', () => {
  const target = event({ id: 'd'.repeat(64), kind: 34236, content: 'review me' });

  async function moderate(option: 'Allow Event' | 'Ban Event', client = createQueryClient()) {
    setRelay({ list: [target] });
    renderEvents('/events', client);
    await screen.findByText('review me');
    const actions = screen.getByRole('button', { name: 'Event actions' });
    actions.focus();
    fireEvent.keyDown(actions, { key: 'Enter', code: 'Enter' });
    fireEvent.click(await screen.findByText('Moderate Event'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: option }));
    fireEvent.click(await within(dialog).findByRole('button', { name: option }));
  }

  it.each(['Allow Event', 'Ban Event'] as const)('refreshes cached decision history and report queues after %s', async (option) => {
    const client = createQueryClient();
    const keys = [['decisions', target.id], ['resolution-state'], ['reports'], ['reports-resolved']];
    for (const key of keys) client.setQueryData(key, []);
    let finishAudit!: () => void;
    eventModeration.log.mockReturnValueOnce(new Promise<void>((resolve) => { finishAudit = resolve; }));
    eventModeration.verifyDeleted.mockResolvedValue(true);
    await moderate(option, client);
    await waitFor(() => expect(eventModeration.log).toHaveBeenCalled());
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(false);

    finishAudit();
    await waitFor(() => {
      for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    });
  });

  // #182: the report pane can still be writing an earlier row for this event;
  // the list's row joins the same queue, so it cannot land first.
  it.each(['Allow Event', 'Ban Event'] as const)("writes the %s row only after the event's earlier queued row lands", async (option) => {
    const client = createQueryClient();
    eventModeration.verifyDeleted.mockResolvedValue(true);
    let finishEarlier!: () => void;
    void queueEventAudit(client, moderatorApi.apiUrl, target.id, () => new Promise<boolean>((resolve) => {
      finishEarlier = () => resolve(true);
    }));
    await moderate(option, client);
    await waitFor(() => expect(option === 'Allow Event' ? eventModeration.restore : eventModeration.hide).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(eventModeration.log).not.toHaveBeenCalled();

    await act(async () => { finishEarlier(); });
    await waitFor(() => expect(eventModeration.log).toHaveBeenCalledWith(expect.objectContaining({
      action: option === 'Allow Event' ? 'restore_event' : 'ban_event',
    })));
  });

  it('an allow writes a restore_event row with the token taken at the click', async () => {
    let release!: () => void;
    eventModeration.restore.mockReturnValue(new Promise((resolve) => {
      release = () => resolve({ success: true, recorded: true, reconciled: true });
    }));
    await moderate('Allow Event');
    await waitFor(() => expect(eventModeration.restore).toHaveBeenCalled());
    session.token = 'other-account-token';
    release();

    await waitFor(() => expect(eventModeration.log).toHaveBeenCalledWith({
      targetType: 'event',
      targetId: target.id,
      action: 'restore_event',
      reason: 'Allowed from event list',
    }));
    expect(tokensFor(moderatorApi, 'logDecision')).toEqual([MOD_TOKEN]);
  });

  it('a ban writes a ban_event row with the token taken at the click', async () => {
    eventModeration.verifyDeleted.mockResolvedValue(true);
    let release!: () => void;
    eventModeration.hide.mockReturnValue(new Promise((resolve) => {
      release = () => resolve({ success: true, recorded: true });
    }));
    await moderate('Ban Event');
    await waitFor(() => expect(eventModeration.hide).toHaveBeenCalled());
    session.token = 'other-account-token';
    release();

    await waitFor(() => expect(eventModeration.log).toHaveBeenCalledWith({
      targetType: 'event',
      targetId: target.id,
      action: 'ban_event',
      reason: 'Banned from event list',
    }));
    expect(tokensFor(moderatorApi, 'logDecision')).toEqual([MOD_TOKEN]);
  });

  it.each([
    ['Allow Event', 'allow', () => eventModeration.restore],
    ['Ban Event', 'ban', () => eventModeration.hide],
  ] as const)('%s, when it fails, writes no row', async (option, verb, call) => {
    call().mockRejectedValue(new Error('relay refused'));
    await moderate(option);

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: `Failed to ${verb} event` })));
    expect(eventModeration.log).not.toHaveBeenCalled();
  });

  it('an allow whose audit write fails still stands, with the note on its toast', async () => {
    eventModeration.restore.mockResolvedValue({ success: true, recorded: true, reconciled: true });
    eventModeration.log.mockRejectedValue(new Error('D1 unavailable'));
    await moderate('Allow Event');

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Event approved; audit log not recorded',
    })));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Failed to allow event' }));
  });

  // The app shows one toast at a time, so a human-review mark that failed is
  // carried into the verification toast, or "Ban Verified" would replace it.
  it('a ban whose human-review mark failed keeps that warning on the verification toast', async () => {
    eventModeration.hide.mockResolvedValue({ success: true, recorded: false });
    eventModeration.verifyDeleted.mockResolvedValue(true);
    await moderate('Ban Event');

    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Ban Verified; human-review mark not recorded',
      description: 'Event confirmed removed from relay. ReportWatcher may still reverse this decision.',
      variant: 'destructive',
    })));
  });

  it('a ban whose audit write fails still stands, with the note on every toast', async () => {
    eventModeration.verifyDeleted.mockResolvedValue(true);
    eventModeration.log.mockRejectedValue(new Error('D1 unavailable'));
    await moderate('Ban Event');

    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Ban Verified; audit log not recorded',
    })));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Event banned; audit log not recorded' }));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Failed to ban event' }));
  });
});

// #182: the list's result can wait on the shared queue, so it follows the
// report pane's late-result rule and reports the queue's result.
describe('EventsList late results (#182)', () => {
  const target = event({ id: 'd'.repeat(64), kind: 34236, content: 'review me' });
  const OPEN_UNDO = { id: 'other-delete', open: true, action: {}, title: 'Event deleted', description: 'Removed.' };

  async function moderate(option: 'Allow Event' | 'Ban Event', client = createQueryClient()) {
    setRelay({ list: [target] });
    renderEvents('/events', client);
    await screen.findByText('review me');
    const actions = screen.getByRole('button', { name: 'Event actions' });
    actions.focus();
    fireEvent.keyDown(actions, { key: 'Enter', code: 'Enter' });
    fireEvent.click(await screen.findByText('Moderate Event'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: option }));
    fireEvent.click(await within(dialog).findByRole('button', { name: option }));
    await waitFor(() => expect(option === 'Allow Event' ? eventModeration.restore : eventModeration.hide).toHaveBeenCalled());
  }

  async function settle(option: 'Allow Event' | 'Ban Event') {
    await waitFor(() => expect(eventModeration.log).toHaveBeenCalled());
    if (option === 'Ban Event') await waitFor(() => expect(eventModeration.verifyDeleted).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  beforeEach(() => {
    eventModeration.restore.mockResolvedValue({ success: true, recorded: true, reconciled: true });
    eventModeration.verifyDeleted.mockResolvedValue(true);
  });

  it.each(['Allow Event', 'Ban Event'] as const)("%s reports an earlier queued row's failure", async (option) => {
    const client = createQueryClient();
    // Still pending when this action queues its row; a settled entry is dropped.
    let failEarlier!: () => void;
    void queueEventAudit(client, moderatorApi.apiUrl, target.id, () => new Promise<boolean>((resolve) => {
      failEarlier = () => resolve(false);
    }));
    await moderate(option, client);
    await act(async () => { failEarlier(); });
    await settle(option);

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: option === 'Allow Event'
        ? 'Event approved; earlier action not recorded in the audit log'
        : 'Event banned; earlier action not recorded in the audit log',
    }));
    // The verification toast replaces the first one, so it keeps the note.
    if (option === 'Ban Event') {
      expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({
        title: 'Ban Verified; earlier action not recorded in the audit log',
      }));
    }
  });

  // "Repeat rather than lose": the toast that reports a failure can be
  // replaced before it is seen (one toast at a time), so the failure is still
  // passed to the next write on the post, such as the event viewer's restore,
  // whose result shows it again.
  it.each(['Allow Event', 'Ban Event'] as const)("%s passes its audit failure to the next write on the post", async (option) => {
    const client = createQueryClient();
    let failRow!: () => void;
    eventModeration.log.mockReturnValue(new Promise<void>((_resolve, reject) => {
      failRow = () => reject(new Error('D1 unavailable'));
    }));
    let carried: boolean | undefined;
    await moderate(option, client);
    await waitFor(() => expect(eventModeration.log).toHaveBeenCalled());
    const next = queueEventAudit(client, moderatorApi.apiUrl, target.id, async (earlierRecorded) => {
      carried = earlierRecorded;
      return true;
    });
    await act(async () => { failRow(); await next; });
    await settle(option);

    expect(carried).toBe(false);
  });

  // The first warning can be replaced before it is seen, so a failed check
  // added to another toast repeats the ban's notes.
  it("a failed check keeps the ban's notes when its first warning was replaced", async () => {
    const store = await vi.importActual<typeof import('@/hooks/useToast')>('@/hooks/useToast');
    getToasts.mockImplementation(store.getToasts);
    updateToast.mockImplementation(store.updateToast);
    toast.mockImplementation(store.toast);
    try {
      eventModeration.hide.mockResolvedValue({ success: true, recorded: false });
      eventModeration.log.mockRejectedValue(new Error('D1 unavailable'));
      let answerCheck!: (found: boolean) => void;
      eventModeration.verifyDeleted.mockReturnValue(new Promise<boolean>((resolve) => { answerCheck = resolve; }));
      await moderate('Ban Event');
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Action applied; human-review mark not recorded; audit log not recorded',
      })));

      // Another post's delete toast takes the only slot before this one is seen.
      act(() => { store.toast({ title: 'Event deleted', description: 'Removed.', action: <button data-event-id={'6'.repeat(64)} /> }); });
      await act(async () => { answerCheck(false); });

      expect(store.getToasts().filter((t) => t.open)).toEqual([expect.objectContaining({
        title: 'Event deleted',
        description: 'Removed. Another post: Verification Warning; human-review mark not recorded; audit log not recorded. '
          + 'Could not confirm event removal - check manually. ReportWatcher may still reverse this decision.',
      })]);
    } finally {
      toast.mockReset();
      getToasts.mockReset().mockReturnValue([]);
      updateToast.mockReset();
    }
  });

  // A check that confirms the ban still repeats the ban's notes: the first
  // warning may already have been replaced.
  it("a confirmed check keeps the ban's notes when its first warning was replaced", async () => {
    const store = await vi.importActual<typeof import('@/hooks/useToast')>('@/hooks/useToast');
    getToasts.mockImplementation(store.getToasts);
    updateToast.mockImplementation(store.updateToast);
    toast.mockImplementation(store.toast);
    // The store outlives each test: clear the one slot an earlier test filled.
    act(() => { store.toast({ title: 'cleared' }).dismiss(); });
    try {
      eventModeration.hide.mockResolvedValue({ success: true, recorded: false });
      eventModeration.log.mockRejectedValue(new Error('D1 unavailable'));
      let answerCheck!: (found: boolean) => void;
      eventModeration.verifyDeleted.mockReturnValue(new Promise<boolean>((resolve) => { answerCheck = resolve; }));
      await moderate('Ban Event');
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Action applied; human-review mark not recorded; audit log not recorded',
      })));

      act(() => { store.toast({ title: 'Event deleted', description: 'Removed.', action: <button data-event-id={'6'.repeat(64)} /> }); });
      await act(async () => { answerCheck(true); });

      expect(store.getToasts().filter((t) => t.open)).toEqual([expect.objectContaining({
        title: 'Event deleted',
        description: 'Removed. Another post: Ban Verified; human-review mark not recorded; audit log not recorded. '
          + 'Event confirmed removed from relay. ReportWatcher may still reverse this decision.',
      })]);
    } finally {
      toast.mockReset();
      getToasts.mockReset().mockReturnValue([]);
      updateToast.mockReset();
    }
  });

  it.each(['Allow Event', 'Ban Event'] as const)("%s's carried earlier failure joins another action's open toast", async (option) => {
    getToasts.mockReturnValue([OPEN_UNDO]);
    const client = createQueryClient();
    let failEarlier!: () => void;
    void queueEventAudit(client, moderatorApi.apiUrl, target.id, () => new Promise<boolean>((resolve) => {
      failEarlier = () => resolve(false);
    }));
    await moderate(option, client);
    await act(async () => { failEarlier(); });
    await settle(option);

    expect(toast).not.toHaveBeenCalled();
    expect(updateToast).toHaveBeenCalledWith('other-delete', {
      description: expect.stringContaining('earlier action not recorded in the audit log'),
    });
  });

  it.each(['Allow Event', 'Ban Event'] as const)("a plain %s result leaves another action's open toast alone", async (option) => {
    getToasts.mockReturnValue([OPEN_UNDO]);
    await moderate(option);
    await settle(option);

    expect(toast).not.toHaveBeenCalled();
    expect(updateToast).not.toHaveBeenCalled();
  });

  it.each([
    ['Allow Event', 'its audit row fails', () => eventModeration.log.mockRejectedValue(new Error('D1 unavailable')), 'Event approved; audit log not recorded.'],
    ['Allow Event', 'it is not recorded', () => eventModeration.restore.mockResolvedValue({ success: true, recorded: false, reconciled: true }), 'Action applied; human-review mark not recorded.'],
    ['Allow Event', 'its relay state is uncertain', () => eventModeration.restore.mockResolvedValue({ success: true, recorded: true, reconciled: false }), 'Restore recorded; final relay state uncertain.'],
    ['Ban Event', 'its audit row fails', () => eventModeration.log.mockRejectedValue(new Error('D1 unavailable')), 'Event banned; audit log not recorded.'],
    ['Ban Event', 'the relay may still serve it', () => eventModeration.verifyDeleted.mockResolvedValue(false), 'Verification Warning.'],
  ] as const)("a %s warning (%s) joins another action's open toast", async (option, _cause, arrange, note) => {
    getToasts.mockReturnValue([OPEN_UNDO]);
    arrange();
    await moderate(option);
    await settle(option);

    expect(toast).not.toHaveBeenCalled();
    expect(updateToast).toHaveBeenCalledWith('other-delete', {
      description: expect.stringContaining(`Removed. Another post: ${note}`),
    });
    // Nothing follows up a "Verifying..." added to another toast.
    expect(JSON.stringify(updateToast.mock.calls)).not.toContain('Verifying');
  });

  it.each([
    ['Allow Event', 'its audit row fails', () => eventModeration.log.mockRejectedValue(new Error('D1 unavailable'))],
    ['Ban Event', 'its audit row fails', () => eventModeration.log.mockRejectedValue(new Error('D1 unavailable'))],
    ['Ban Event', 'the relay may still serve it', () => eventModeration.verifyDeleted.mockResolvedValue(false)],
  ] as const)("a %s warning (%s) joins the same post's open toast without the other-post note", async (option, _cause, arrange) => {
    getToasts.mockReturnValue([{ ...OPEN_UNDO, action: <button data-event-id={target.id} /> }]);
    arrange();
    await moderate(option);
    await settle(option);

    expect(updateToast).toHaveBeenCalled();
    for (const [, props] of updateToast.mock.calls) expect(props.description).toMatch(/^Removed\. (?!Another post)/);
  });
});

describe('EventsList no-relay-profile globe', () => {
  const globe = () => screen.queryByRole('img', { name: RELAY_PROFILE_BADGE.absent.label });

  it('shows no globe while the author lookup has not answered', async () => {
    setRelay({ list: [event({ id: 'd'.repeat(64), kind: 34236, content: 'listed event' })] });
    renderEvents('/events');
    await screen.findByText('listed event');
    expect(globe()).not.toBeInTheDocument();
  });

  it('shows the globe once the lookup answers that the relay has no profile', async () => {
    authorState.result = { data: { isFunnelcakeUser: false }, isLoading: false };
    setRelay({ list: [event({ id: 'd'.repeat(64), kind: 34236, content: 'listed event' })] });
    renderEvents('/events');
    await screen.findByText('listed event');
    expect(globe()).toBeInTheDocument();
  });
});

// Kind 0 content is whatever the profile's author published, so a field can
// hold any JSON value and the content need not be an object at all.
describe('EventsList profile row', () => {
  async function renderProfileRow(content: string) {
    setRelay({ list: [event({ id: 'd'.repeat(64), kind: 0, content })] });
    renderEvents('/events');
    await pickKind('Profiles (0)');
  }

  it('shows the name and about when they are text', async () => {
    await renderProfileRow(JSON.stringify({ display_name: 'Synthetic Name', about: 'synthetic about' }));
    expect(await screen.findByText('Synthetic Name — synthetic about')).toBeInTheDocument();
  });

  it('leaves out fields that are not text', async () => {
    await renderProfileRow(JSON.stringify({
      display_name: { nested: true },
      about: ['about-as-a-list', 'second-item'],
      nip05: 'synthetic@example.test',
    }));
    expect(await screen.findByText('synthetic@example.test')).toBeInTheDocument();
    expect(screen.queryByText(/\[object Object\]/)).not.toBeInTheDocument();
    expect(screen.queryByText(/about-as-a-list/)).not.toBeInTheDocument();
  });

  it('says "Profile update" when no field is text', async () => {
    await renderProfileRow(JSON.stringify({ display_name: 4205, about: { a: 1 }, nip05: ['n'] }));
    expect(await screen.findByText('Profile update')).toBeInTheDocument();
    expect(screen.queryByText(/4205/)).not.toBeInTheDocument();
  });

  it('shows the content as written when it is JSON but not an object', async () => {
    await renderProfileRow('["not","a","profile"]');
    expect(await screen.findByText('["not","a","profile"]')).toBeInTheDocument();
  });
});

// A report's tag is reporter-written and can spell its target in uppercase
// (#315); relay events carry the lowercase id, so the tag is lowercased.
describe('EventsList "Has reports" filter', () => {
  // The report names the post the queue would group it under (#160): the first
  // valid e tag, even after a valueless or malformed one.
  it.each([
    ['lowercase (control)', (id: string) => [['e', id, 'spam']]],
    ['uppercase', (id: string) => [['e', id.toUpperCase(), 'spam']]],
    ['after a valueless e tag', (id: string) => [['e'], ['e', id, 'spam']]],
    ['after a malformed e tag', (id: string) => [['e', 'junk'], ['e', id, 'spam']]],
    // The reported post's author is 'cd'.repeat(32): an account report counts too.
    ['by its author, after a valueless p tag', () => [['p'], ['p', 'cd'.repeat(32), 'spam']]],
  ])('counts a report that names the event %s', async (_label, tagsFor) => {
    const reported = event({ id: 'ab'.repeat(32), pubkey: 'cd'.repeat(32), kind: 34236, content: 'reported post' });
    const quiet = event({ id: '12'.repeat(32), pubkey: '34'.repeat(32), kind: 34236, content: 'quiet post' });
    const report = event({ id: '9'.repeat(64), kind: 1984, pubkey: '5'.repeat(64), tags: tagsFor(reported.id) });
    relayQuery.fn.mockImplementation(async (filters: NostrFilter[]) => {
      const f = filters[0] ?? {};
      if (f.kinds?.includes(1984)) return [report];
      if (f.ids || f['#d'] || f.until) return [];
      return [reported, quiet];
    });
    rpc.fn.mockImplementation(async () => []);

    renderEvents('/events');
    expect(await screen.findByText('quiet post')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Has reports/ }));

    // Every row is filtered out until the reports read lands, so wait for the
    // reported row to come back rather than for the quiet one to go.
    expect(await screen.findByText('reported post')).toBeInTheDocument();
    expect(screen.queryByText('quiet post')).not.toBeInTheDocument();
  });
});

// The unfiltered `{ limit }` query is the relay's most expensive shape (no
// kinds -> full-table merge), so the tab must not send it by default, on a
// timer, or by accident. Paged (`until`) requests count: they are list queries.
describe('EventsList list query cost', () => {
  const listFilters = () =>
    relayQuery.fn.mock.calls
      .map(args => args[0]?.[0] as NostrFilter | undefined)
      .filter((f): f is NostrFilter => !!f && !f.ids && !f['#d'] && f.limit !== 500);
  const video = () => event({ kind: 34236, content: 'a video' });
  const olderVideo = () => event({ id: 'd'.repeat(64), kind: 34236, content: 'older', created_at: 1_700_000_000 });

  it('defaults every list request, paged ones included, to the video kinds', async () => {
    relayQuery.fn.mockImplementation(async (filters: NostrFilter[]) =>
      filters[0]?.until ? [olderVideo()] : [video()]);
    const { container } = renderEvents('/events');
    await screen.findByText('a video');
    const viewport = eventListViewport(container);
    Object.defineProperties(viewport, { scrollHeight: { value: 800 }, clientHeight: { value: 300 } });
    fireEvent.scroll(viewport, { target: { scrollTop: 480 } });
    expect(await screen.findByText('older')).toBeInTheDocument();
    const filters = listFilters();
    expect(filters.some(f => f.until)).toBe(true);
    for (const f of filters) expect(f.kinds).toEqual([...VIDEO_KINDS]);
  });

  it('does not refetch the list on a timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      setRelay({ list: [video()] });
      renderEvents('/events');
      await vi.advanceTimersByTimeAsync(100);
      const before = listFilters().length;
      expect(before).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(listFilters().length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not refetch the list when the window regains focus', async () => {
    try {
      setRelay({ list: [video()] });
      const { client } = renderEvents('/events');
      await screen.findByText('a video');
      await client.invalidateQueries({ queryKey: ['relay-events'], refetchType: 'none' });
      relayQuery.fn.mockClear();
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      expect(listFilters()).toEqual([]);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('does not refetch stale All Events results when the network reconnects', async () => {
    try {
      setRelay({ list: [video()] });
      const { client } = renderEvents('/events');
      await screen.findByText('a video');
      await pickKind('All Events');
      await screen.findByText('a video');
      expect(listFilters().some(f => !f.kinds)).toBe(true);
      await client.invalidateQueries({ queryKey: ['relay-events'], refetchType: 'none' });
      relayQuery.fn.mockClear();
      await act(async () => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      expect(listFilters()).toEqual([]);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('reuses cached pages after reopening the tab and reloads an invalidated list', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      setRelay({ list: [video()] });
      const firstView = renderEvents('/events');
      await screen.findByText('a video');
      firstView.unmount();
      vi.setSystemTime(Date.now() + 5 * 60 * 1000);
      relayQuery.fn.mockClear();

      const reopenedView = renderEvents('/events', firstView.client);
      expect(screen.getByText('a video')).toBeInTheDocument();
      expect(listFilters()).toEqual([]);
      reopenedView.unmount();

      await firstView.client.invalidateQueries({ queryKey: ['relay-events'] });
      setRelay({ list: [event({ kind: 34236, content: 'updated video' })] });
      renderEvents('/events', firstView.client);
      expect(await screen.findByText('updated video')).toBeInTheDocument();
      expect(listFilters()).toEqual([{ limit: 20, kinds: [...VIDEO_KINDS] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends no kinds once "All Events" is chosen explicitly', async () => {
    setRelay({ list: [video()] });
    renderEvents('/events');
    await screen.findByText('a video');
    expect(listFilters().every(f => f.kinds)).toBe(true);
    await pickKind('All Events');
    await waitFor(() => expect(listFilters().some(f => f.kinds === undefined)).toBe(true));
  });

  it('aborts the in-flight list request when the kind filter changes', async () => {
    relayQuery.fn.mockImplementation(() => new Promise(() => {})); // never answers
    renderEvents('/events');
    await waitFor(() => expect(relayQuery.fn).toHaveBeenCalled());
    const signal = relayQuery.fn.mock.calls[0][1]?.signal as AbortSignal;
    await pickKind('All Events');
    await waitFor(() => expect(signal.aborted).toBe(true));
  });

  it('shows a timeout on the initial list read and can retry when reopening the tab', async () => {
    const clock = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal);
    try {
      relayQuery.fn.mockImplementation(async (_filters, { signal }: { signal: AbortSignal }) =>
        new Promise(resolve => signal.addEventListener('abort', () => resolve([]), { once: true })));
      const firstView = renderEvents('/events');
      await waitFor(() => expect(listFilters()).toHaveLength(1));
      clock.abort(new DOMException('Relay read timed out', 'TimeoutError'));
      expect(await screen.findByText('Failed to load events: Relay read timed out')).toBeInTheDocument();
      expect(screen.queryByText('No events found')).not.toBeInTheDocument();
      firstView.unmount();

      timeout.mockRestore();
      setRelay({ list: [video()] });
      renderEvents('/events', firstView.client);
      expect(await screen.findByText('a video')).toBeInTheDocument();
    } finally {
      timeout.mockRestore();
    }
  });

  it('keeps loaded rows visible when an older page times out and allows retry', async () => {
    const clock = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal);
    try {
      relayQuery.fn.mockImplementation(async ([filter]: NostrFilter[], { signal }: { signal: AbortSignal }) =>
        filter.until
          ? new Promise(resolve => signal.addEventListener('abort', () => resolve([]), { once: true }))
          : [video()]);
      renderEvents('/events');
      fireEvent.click(await screen.findByRole('button', { name: 'Load older events' }));
      await waitFor(() => expect(listFilters()).toHaveLength(2));
      clock.abort(new DOMException('Relay read timed out', 'TimeoutError'));
      expect(await screen.findByText('Failed to load events: Relay read timed out')).toBeInTheDocument();
      expect(screen.getByText('a video')).toBeInTheDocument();

      timeout.mockRestore();
      relayQuery.fn.mockResolvedValue([olderVideo()]);
      fireEvent.click(screen.getByRole('button', { name: 'Load older events' }));
      expect(await screen.findByText('older')).toBeInTheDocument();
    } finally {
      timeout.mockRestore();
    }
  });

  it('keeps profiles from indexers that answer before the timeout', async () => {
    const clock = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal);
    try {
      const profile = event({ kind: 0, content: '{"display_name":"Found profile"}' });
      relayQuery.fn.mockImplementation(async ([filter]: NostrFilter[], { signal }: { signal: AbortSignal }) =>
        filter.kinds?.includes(0)
          ? new Promise(resolve => signal.addEventListener('abort', () => resolve([profile]), { once: true }))
          : [video()]);
      renderEvents('/events');
      await screen.findByText('a video');
      await pickKind('Profiles (0)');
      await waitFor(() => expect(listFilters().some(f => f.kinds?.includes(0))).toBe(true));
      clock.abort(new DOMException('Relay read timed out', 'TimeoutError'));
      expect(await screen.findByText('Found profile')).toBeInTheDocument();
    } finally {
      timeout.mockRestore();
    }
  });

  it('does not run the list query in direct-lookup mode', async () => {
    // Not on the relay and not banned. The shared rpc mock answers `[]`, which is
    // truthy, so the lookup would take it for a banned event with no pubkey and
    // crash EventCard; a real miss is an RPC error (the lookup's catch turns it
    // into "not found").
    rpc.fn.mockImplementation(async (method: string) => {
      if (method === 'getbannedevent') throw new Error('Event not found or not banned');
      return [];
    });
    renderEvents(`/events?event=${nip19.neventEncode({ id: 'c'.repeat(64) })}`);
    expect(await screen.findByText('No event found on relay', { selector: 'span' })).toBeInTheDocument();
    expect(listFilters()).toEqual([]);
  });

  it('does not fetch another page while scrolling a direct lookup after using the list', async () => {
    const id = 'c'.repeat(64);
    setRelay({ list: [video()], byId: [event({ id, content: 'looked up' })] });
    const { container } = renderEvents('/events');
    const viewport = eventListViewport(container);
    Object.defineProperties(viewport, { scrollHeight: { value: 800 }, clientHeight: { value: 300 } });
    await screen.findByText('a video');

    const search = screen.getByPlaceholderText(/Search by event ID/);
    fireEvent.change(search, { target: { value: id } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await screen.findByText('Event found');
    relayQuery.fn.mockClear();
    fireEvent.scroll(viewport, { target: { scrollTop: 480 } });
    expect(listFilters()).toEqual([]);
  });

  it('can open the author activity from a direct lookup', async () => {
    const id = 'c'.repeat(64);
    setRelay({ list: [video()], byId: [event({ id, content: 'looked up' })] });
    renderEvents(`/events?event=${nip19.neventEncode({ id })}`);
    fireEvent.click(await screen.findByRole('button', { name: 'View All by User' }));

    expect(await screen.findByText('a video')).toBeInTheDocument();
    expect(screen.queryByText('Event found')).not.toBeInTheDocument();
    expect(listFilters().every(f => f.authors?.[0] === PK)).toBe(true);
  });

  it('cancels an in-flight list refetch when a direct lookup opens', async () => {
    const id = 'c'.repeat(64);
    const firstPage = video();
    const olderPage = olderVideo();
    let reloadSignal: AbortSignal | undefined;
    let releaseReload = () => {};
    let holdReload = false;
    relayQuery.fn.mockImplementation(async ([filter]: NostrFilter[], { signal }: { signal: AbortSignal }) => {
      if (filter.ids) return [event({ id, content: 'looked up' })];
      if (filter.until) return [olderPage];
      if (!holdReload) return [firstPage];
      reloadSignal = signal;
      return new Promise<NostrEvent[]>(resolve => { releaseReload = () => resolve([firstPage]); });
    });
    const { client } = renderEvents('/events');
    await screen.findByText('a video');
    await pickKind('All Events');
    fireEvent.click(await screen.findByRole('button', { name: 'Load older events' }));
    await screen.findByText('older');

    holdReload = true;
    relayQuery.fn.mockClear();
    const reload = client.invalidateQueries({ queryKey: ['relay-events'] });
    await waitFor(() => expect(reloadSignal).toBeDefined());
    const search = screen.getByPlaceholderText(/Search by event ID/);
    fireEvent.change(search, { target: { value: id } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await screen.findByText('Event found');
    expect(reloadSignal?.aborted).toBe(true);
    releaseReload();
    await reload;
    expect(listFilters()).toEqual([{ limit: 20 }]);
  });

  describe('Refresh', () => {
    it('does not run the hidden list query in direct-lookup mode', async () => {
      setRelay({ byId: [event({ id: 'c'.repeat(64), kind: 1, content: 'looked up' })] });
      renderEvents(`/events?event=${nip19.neventEncode({ id: 'c'.repeat(64) })}`);
      await screen.findByText('Event found');
      relayQuery.fn.mockClear();
      expect(screen.getByRole('button', { name: /Refresh/ })).toBeDisabled();
      expect(listFilters()).toEqual([]);
    });

    it('spins and disables while a refresh is in flight', async () => {
      setRelay({ list: [video()] });
      renderEvents('/events');
      await screen.findByText('a video');
      let release: () => void = () => {};
      relayQuery.fn.mockImplementation(() => new Promise(r => { release = () => r([video()]); }));
      const button = screen.getByRole('button', { name: /Refresh/ });
      fireEvent.click(button);
      await waitFor(() => expect(button).toBeDisabled());
      release();
      await waitFor(() => expect(button).not.toBeDisabled());
    });

    it('refreshes only the first page even when it does not fill the viewport', async () => {
      let newest = video();
      relayQuery.fn.mockImplementation(async (filters: NostrFilter[]) => {
        const until = filters[0]?.until;
        if (!until) return [newest];
        return until > olderVideo().created_at ? [olderVideo()] : [];
      });
      renderEvents('/events');
      fireEvent.click(await screen.findByRole('button', { name: 'Load older events' }));
      await screen.findByText('older');
      await waitFor(() => expect(screen.getByRole('button', { name: /Refresh/ })).toBeEnabled());
      newest = event({ id: 'c'.repeat(64), kind: 34236, content: 'fresh video' });
      relayQuery.fn.mockClear();
      fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
      await screen.findByText('fresh video');
      expect(listFilters()).toEqual([{ limit: 20, kinds: [...VIDEO_KINDS] }]);
      expect(screen.queryByText('older')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Load older events' }));
      expect(await screen.findByText('older')).toBeInTheDocument();
    });

    it('preserves cached older pages from another kind filter', async () => {
      relayQuery.fn.mockImplementation(async (filters: NostrFilter[]) => {
        const filter = filters[0];
        if (!filter.until) return [video()];
        return !filter.kinds && filter.until > olderVideo().created_at ? [olderVideo()] : [];
      });
      renderEvents('/events');
      await screen.findByText('a video');
      await pickKind('All Events');
      fireEvent.click(await screen.findByRole('button', { name: 'Load older events' }));
      await screen.findByText('older');

      await pickKind(`All Video Kinds (${VIDEO_KINDS.join(', ')})`);
      const refresh = screen.getByRole('button', { name: /Refresh/ });
      await waitFor(() => expect(refresh).toBeEnabled());
      relayQuery.fn.mockClear();
      fireEvent.click(refresh);
      await waitFor(() => expect(refresh).toBeEnabled());
      expect(listFilters()).toEqual([{ limit: 20, kinds: [...VIDEO_KINDS] }]);
      relayQuery.fn.mockClear();
      await pickKind('All Events');
      expect(await screen.findByText('older')).toBeInTheDocument();
      expect(listFilters()).toEqual([]);
    });
  });

  describe('author view', () => {
    it('requests and displays both comments and reactions in recent author activity', async () => {
      const activity = [
        event({ kind: 1111, content: 'spam comment' }),
        event({ id: 'd'.repeat(64), kind: 7, content: 'author reaction' }),
      ];
      relayQuery.fn.mockImplementation(async ([filter]: NostrFilter[]) =>
        activity.filter(row => filter.authors?.includes(row.pubkey) && filter.kinds?.includes(row.kind)));
      renderEvents(`/events?pubkey=${PK}`);
      expect(await screen.findByText('spam comment')).toBeInTheDocument();
      expect(screen.getByText('author reaction')).toBeInTheDocument();
      const filters = listFilters();
      expect(filters.length).toBeGreaterThan(0);
      for (const f of filters) {
        expect(f.authors).toEqual([PK]);
        expect(f.kinds).toEqual([...RECENT_CONTENT_KINDS, 7]);
      }
    });

    it('says which kinds are shown and offers one click to show all', async () => {
      setRelay({ list: [event({ kind: 1111, content: 'spam comment' })] });
      renderEvents(`/events?pubkey=${PK}`);
      await screen.findByText('spam comment');
      expect(screen.getByText(/Showing recent activity kinds/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Show all kinds/ }));
      await waitFor(() => expect(listFilters().some(f => f.authors && f.kinds === undefined)).toBe(true));
    });

    it('returns to kinds-scoped queries once the author filter is cleared after Show all kinds', async () => {
      setRelay({ list: [event({ kind: 1111, content: 'spam comment' })] });
      renderEvents(`/events?pubkey=${PK}`);
      await screen.findByText('spam comment');
      fireEvent.click(screen.getByRole('button', { name: /Show all kinds/ }));
      await waitFor(() => expect(listFilters().some(f => f.authors && f.kinds === undefined)).toBe(true));
      relayQuery.fn.mockClear();
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
      await waitFor(() => expect(listFilters().length).toBeGreaterThan(0));
      await new Promise(r => setTimeout(r, 50));
      for (const f of listFilters()) expect(f.kinds).toEqual([...VIDEO_KINDS]);
    });

    it('returns to kinds-scoped queries when browser Back leaves the author view after Show all kinds', async () => {
      setRelay({ list: [event({ kind: 1111, content: 'spam comment' })] });
      renderEvents('/events');
      const box = screen.getByPlaceholderText(/Search by event ID/);
      fireEvent.change(box, { target: { value: nip19.npubEncode(PK) } });
      fireEvent.keyDown(box, { key: 'Enter' }); // pushes ?pubkey=
      await screen.findByRole('button', { name: /Show all kinds/ });
      fireEvent.click(screen.getByRole('button', { name: /Show all kinds/ }));
      await waitFor(() => expect(listFilters().some(f => f.authors && f.kinds === undefined)).toBe(true));
      relayQuery.fn.mockClear();
      act(() => navigation.go(-1));
      await waitFor(() => expect(location.search).not.toContain('pubkey'));
      expect(screen.getByLabelText('Event Kind')).toHaveTextContent('All Video Kinds');
      act(() => navigation.go(1));
      await screen.findByRole('button', { name: 'Show all kinds' });
      expect(listFilters().every(f => f.kinds)).toBe(true);
    });

    it('keeps the plain list on the video kinds', async () => {
      setRelay({ list: [video()] });
      renderEvents('/events');
      await screen.findByText('a video');
      expect(screen.queryByText(/Showing recent activity kinds/)).not.toBeInTheDocument();
    });
  });

  describe('Custom Kind', () => {
    it('keeps the cached All Events pages after using a custom kind', async () => {
      const older = olderVideo();
      relayQuery.fn.mockImplementation(async ([filter]: NostrFilter[]) => {
        if (filter.kinds?.includes(1111)) return [event({ kind: 1111, content: 'custom comment' })];
        return filter.until ? [older] : [video()];
      });
      renderEvents('/events');
      await screen.findByText('a video');
      await pickKind('All Events');
      fireEvent.click(await screen.findByRole('button', { name: 'Load older events' }));
      await screen.findByText('older');

      await pickKind('Custom Kind');
      fireEvent.change(screen.getByLabelText('Kind #'), { target: { value: '1111' } });
      await screen.findByText('custom comment');
      relayQuery.fn.mockClear();
      await pickKind('All Events');
      expect(await screen.findByText('older')).toBeInTheDocument();
      expect(listFilters()).toEqual([]);
    });

    it('sends nothing until a valid kind number is entered, then scopes to it', async () => {
      setRelay({ list: [video()] });
      renderEvents('/events');
      await screen.findByText('a video');
      relayQuery.fn.mockClear();
      await pickKind('Custom Kind');
      expect(await screen.findByText('Enter a kind number')).toBeInTheDocument();
      const input = screen.getByLabelText('Kind #');
      fireEvent.change(input, { target: { value: '-5' } });
      await new Promise(r => setTimeout(r, 50));
      expect(listFilters()).toEqual([]);
      fireEvent.change(input, { target: { value: '70000' } }); // above NIP-01's 65535
      expect(screen.getByRole('button', { name: /Refresh/ })).toBeDisabled();
      await new Promise(r => setTimeout(r, 50));
      expect(listFilters()).toEqual([]);
      fireEvent.change(input, { target: { value: '1111' } });
      await waitFor(() => expect(listFilters().some(f => f.kinds?.[0] === 1111)).toBe(true));
      expect(listFilters().every(f => f.kinds)).toBe(true);
    });
  });
});

// When an event id finds nothing, the pane offers to search the same 64-hex
// value as an author pubkey instead. The offer is keyed on the text exactly as
// committed: a raw 64-hex value in either case gets it; an nevent (which also
// looks up by id) and a hex value with surrounding spaces (trimmed by the
// lookup, but not by the offer) do not. A 63- or 65-character or non-hex value
// never reaches this pane: it parses as a text search.
describe('EventsList "Try as author pubkey instead?" offer', () => {
  const HEX = 'c'.repeat(60) + 'abcd';
  const OFFER = 'Try as author pubkey instead?';

  beforeEach(() => {
    rpc.fn.mockImplementation(async (method: string) => {
      if (method === 'getbannedevent') throw new Error('Event not found or not banned');
      return [];
    });
  });

  async function searchFor(value: string) {
    renderEvents('/events');
    const search = screen.getByPlaceholderText(/Search by event ID/);
    fireEvent.change(search, { target: { value } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await screen.findByText('No event found on relay', { selector: 'p' });
  }

  it.each([
    ['a lowercase 64-hex id', HEX],
    ['an uppercase 64-hex id', HEX.toUpperCase()],
  ])('is offered for %s', async (_shape, value) => {
    await searchFor(value);
    expect(screen.getByRole('button', { name: OFFER })).toBeInTheDocument();
  });

  it.each([
    ['an nevent', nip19.neventEncode({ id: HEX })],
    ['a 64-hex id with surrounding spaces', ` ${HEX} `],
  ])('is not offered for %s', async (_shape, value) => {
    await searchFor(value);
    expect(screen.queryByRole('button', { name: OFFER })).not.toBeInTheDocument();
  });
});
