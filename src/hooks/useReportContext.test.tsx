// ABOUTME: Tests that useReportContext leaves isFunnelcakeUser unresolved until the
// ABOUTME: profile lookup answers, so report detail shows no relay-profile badge early (#132).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { NostrEvent } from '@nostrify/nostrify';
import { useReportContext } from './useReportContext';
import { ReportDetailErrorFallback } from '@/components/ReportDetailErrorFallback';
import { consolidateReports } from '@/lib/consolidateReports';
import { getReportTargetIds } from '../../shared/report-target';

vi.mock('@/hooks/useAppContext', () => ({ useAppContext: () => ({ config: { apiUrl: 'https://api.example.test' } }) }));
// What the thread read holds right now: a post, a read that found none, or no read.
const threadState = vi.hoisted(() => ({ event: undefined as NostrEvent | null | undefined, isLoading: false }));
// Every call's arguments, so a test can see the relay hint the read was given.
const threadCalls = vi.hoisted(() => [] as unknown[][]);
vi.mock('@/hooks/useThread', () => ({
  useThread: (...args: unknown[]) => (threadCalls.push(args), {
    data: threadState.event === undefined ? undefined : { event: threadState.event, ancestors: [], replies: [] },
    isLoading: threadState.isLoading,
    error: null,
  }),
}));
// What the admin read of a banned post answers: the post, or null for none.
const bannedState = vi.hoisted(() => ({ event: null as NostrEvent | null, asked: false }));
vi.mock('@/hooks/useBannedEvent', () => ({
  useBannedEvent: (_id: string | undefined, enabled: boolean) => {
    bannedState.asked = enabled;
    return { data: enabled ? bannedState.event : undefined };
  },
}));
vi.mock('@/hooks/useUserStats', () => ({ useUserStats: () => ({ data: undefined, isLoading: false, error: null }) }));

const authorState = vi.hoisted(() => ({
  /** A pubkey whose lookup is still in flight while every other one answers with `result`. */
  loadingFor: undefined as string | undefined,
  result: { data: undefined, isLoading: true, error: null } as {
    data: { isFunnelcakeUser: boolean } | undefined;
    isLoading: boolean;
    error: null;
  },
}));
vi.mock('@/hooks/useAuthor', () => ({
  useAuthor: (pubkey?: string) =>
    pubkey !== undefined && pubkey === authorState.loadingFor
      ? { data: undefined, isLoading: true, error: null }
      : authorState.result,
}));

const report: NostrEvent = {
  id: '1'.repeat(64),
  pubkey: 'a'.repeat(64),
  kind: 1984,
  content: '',
  tags: [['p', 'b'.repeat(64), 'spam']],
  created_at: 1_750_000_000,
  sig: 'f'.repeat(128),
};

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  threadState.event = undefined;
  threadState.isLoading = false;
  bannedState.event = null;
  authorState.loadingFor = undefined;
  authorState.result = { data: undefined, isLoading: true, error: null };
});

describe('useReportContext isFunnelcakeUser', () => {
  it('is unresolved while the profile lookup is in flight', () => {
    const { result } = renderHook(() => useReportContext(report), { wrapper });
    expect(result.current.reportedUser.isFunnelcakeUser).toBeUndefined();
  });

  it('carries the lookup answer once it arrives', () => {
    authorState.result = { data: { isFunnelcakeUser: false }, isLoading: false, error: null };
    const { result } = renderHook(() => useReportContext(report), { wrapper });
    expect(result.current.reportedUser.isFunnelcakeUser).toBe(false);
  });
});

describe('useReportContext reported pubkey', () => {
  // Cases, decisions and the active-case lookup all hold pubkeys in lowercase,
  // so the account actions and the Age Review hand-off get the lowercase form
  // even when the report's p tag spells it in uppercase (#316).
  it('lowercases a p tag written in uppercase hex', () => {
    const pubkey = 'cd'.repeat(32);
    const upper = { ...report, tags: [['p', pubkey.toUpperCase(), 'spam']] };
    const { result } = renderHook(() => useReportContext(upper), { wrapper });
    expect(result.current.reportedUser.pubkey).toBe(pubkey);
  });

  it('uses the list owner for the account card when a report only names an address', () => {
    const owner = 'cd'.repeat(32);
    const listReport = { ...report, tags: [['a', `30005:${owner}:show`]] };
    const { result } = renderHook(() => useReportContext(listReport, owner), { wrapper });

    expect(result.current.reportedUser.pubkey).toBe(owner);
    expect(result.current.target).toBeNull();
  });

  it('leaves a p tag that is not a 64-character hex id as written', () => {
    const odd = { ...report, tags: [['p', 'Not-A-Pubkey', 'spam']] };
    const { result } = renderHook(() => useReportContext(odd), { wrapper });
    expect(result.current.reportedUser.pubkey).toBe('Not-A-Pubkey');
  });
});

describe('useReportContext isLoading', () => {
  // The reporter's profile isn't returned, but the pane still waits for it.
  it('waits for the reporter lookup even when the reported user has loaded', () => {
    authorState.loadingFor = report.pubkey;
    authorState.result = { data: { isFunnelcakeUser: false }, isLoading: false, error: null };
    const { result } = renderHook(() => useReportContext(report), { wrapper });
    expect(result.current.isLoading).toBe(true);
  });
});

describe('useReportContext reported account after a re-read finds no post', () => {
  // After this tab unsuspends or unbans the post's author, the pane re-reads
  // the post and the relay can still return nothing. The pane must
  // keep acting on the author it already read, not switch to the p tag.
  const POST_ID = '2'.repeat(64);
  const AUTHOR = '3'.repeat(64);
  const OTHER = '4'.repeat(64);
  const post: NostrEvent = { ...report, id: POST_ID, pubkey: AUTHOR, kind: 1, tags: [] };

  it.each([
    ['the p tag names another account', [['e', POST_ID], ['p', OTHER]]],
    ['the report has no p tag', [['e', POST_ID]]],
  ])('keeps the post\'s author when %s', (_, tags) => {
    const postReport = { ...report, tags };
    threadState.event = post;
    const { result, rerender } = renderHook(() => useReportContext(postReport), { wrapper });
    expect(result.current.reportedUser.pubkey).toBe(AUTHOR);

    threadState.event = null;
    rerender();
    expect(result.current.reportedUser.pubkey).toBe(AUTHOR);
  });

  it('keeps the author after the moderator opens a report on another post and comes back', () => {
    threadState.event = post;
    const first: NostrEvent = { ...report, tags: [['e', POST_ID], ['p', OTHER]] };
    let current = first;
    const { result, rerender } = renderHook(() => useReportContext(current), { wrapper });
    threadState.event = null;
    rerender();
    expect(result.current.reportedUser.pubkey).toBe(AUTHOR);

    // Another report, whose post is found and has another author.
    const elsewhere = '5'.repeat(64);
    threadState.event = { ...post, id: elsewhere, pubkey: '6'.repeat(64) };
    current = { ...report, tags: [['e', elsewhere]] };
    rerender();
    expect(result.current.reportedUser.pubkey).toBe('6'.repeat(64));

    // Back to the first: its read still holds no post.
    threadState.event = null;
    current = first;
    rerender();
    expect(result.current.reportedUser.pubkey).toBe(AUTHOR);
  });

  it('does not carry one report\'s author over to a report on another post', () => {
    threadState.event = post;
    let current: NostrEvent = { ...report, tags: [['e', POST_ID], ['p', OTHER]] };
    const { result, rerender } = renderHook(() => useReportContext(current), { wrapper });
    expect(result.current.reportedUser.pubkey).toBe(AUTHOR);

    // The pane is not keyed per report: the next report reuses this hook.
    threadState.event = null;
    current = { ...report, tags: [['e', '5'.repeat(64)], ['p', OTHER]] };
    rerender();
    expect(result.current.reportedUser.pubkey).toBe(OTHER);
  });
});

describe('useReportContext reported account on a banned post', () => {
  // The p tag is the reporter's claim and isn't verified. The relay withholds a
  // banned post from the thread read, but the admin read still returns it.
  const POST_ID = '2'.repeat(64);
  const AUTHOR = '3'.repeat(64);
  const NAMED = '4'.repeat(64);
  const post: NostrEvent = { ...report, id: POST_ID, pubkey: AUTHOR, kind: 1, tags: [] };
  const postReport: NostrEvent = { ...report, tags: [['e', POST_ID], ['p', NAMED]] };

  beforeEach(() => {
    threadState.event = null;
    bannedState.event = post;
  });

  it("takes the banned post's author over the p tag", () => {
    const { result } = renderHook(() => useReportContext(postReport), { wrapper });
    expect(result.current.reportedUser.pubkey).toBe(AUTHOR);
    expect(result.current.postAuthor).toBe(AUTHOR);
  });

  // Suspending the author makes the worker refuse the next admin read.
  it('keeps that author when a later admin read returns nothing', () => {
    const { result, rerender } = renderHook(() => useReportContext(postReport), { wrapper });
    bannedState.event = null;
    rerender();
    expect(result.current.reportedUser.pubkey).toBe(AUTHOR);
  });

  it('ignores a thread read that returned another post', () => {
    threadState.event = { ...post, id: '5'.repeat(64) };
    const { result } = renderHook(() => useReportContext(postReport), { wrapper });
    expect(result.current.reportedUser.pubkey).toBe(NAMED);
    expect(result.current.postAuthor).toBeUndefined();
    expect(result.current.accountCheck).toBe('unconfirmed');
  });

  it('ignores an admin read that returned another post', () => {
    bannedState.event = { ...post, id: '5'.repeat(64) };
    const { result } = renderHook(() => useReportContext(postReport), { wrapper });
    expect(result.current.reportedUser.pubkey).toBe(NAMED);
    expect(result.current.postAuthor).toBeUndefined();
  });

  // ReportDetail asks on these terms too. Asking sooner would send the admin
  // read for every report opened, not only those whose post is missing.
  it.each([
    ['the thread read is still out', () => { threadState.isLoading = true; }],
    ['the thread read has the post', () => { threadState.event = post; }],
  ])('does not ask for the banned post while %s', (_, arrange) => {
    arrange();
    renderHook(() => useReportContext(postReport), { wrapper });
    expect(bannedState.asked).toBe(false);
  });

  it('asks for the banned post once the thread read finds none', () => {
    renderHook(() => useReportContext(postReport), { wrapper });
    expect(bannedState.asked).toBe(true);
  });
});

// Issue #160's acceptance: the queue, the report pane and the crash fallback
// name the same post and account for a report, hostile shapes included. The
// queue groups by consolidateReports' target and author; the pane reads this
// hook; the fallback reads getReportTargetIds.
describe('the queue, the report pane and the crash fallback agree on a report', () => {
  const ID = 'ab'.repeat(32);
  const PK = 'cd'.repeat(32);

  it.each([
    ['["e"] then a valid e', [['e'], ['e', ID]]],
    ['["e", ""] then a valid e', [['e', ''], ['e', ID]]],
    ['["e"] then a valid p', [['e'], ['p', PK]]],
    ['every tag valueless', [['e'], ['p']]],
    ['a valid e, ["p"], then a valid p', [['e', ID], ['p'], ['p', PK]]],
  ])('for %s', (_shape, tags) => {
    const hostile: NostrEvent = { ...report, tags };
    const [group] = consolidateReports([hostile]);
    const { result } = renderHook(() => useReportContext(hostile), { wrapper });
    const ids = getReportTargetIds(hostile);

    // The post: the queue's group, the pane's target and the fallback's row.
    expect(result.current.target).toEqual(group.target);
    expect(group.target.type).toBe('event');
    expect(group.target.value).toBe(ids.eventId?.toLowerCase());
    // The account: the pane's reported user, the group's author and the
    // fallback's row (no post was read, so the pane falls back to the tag).
    expect(result.current.reportedUser.pubkey ?? undefined).toBe(ids.pubkey?.toLowerCase());
    expect(group.authorPubkey).toBe(ids.pubkey?.toLowerCase());

    // What the crash fallback shows: the same kind of report as the queue
    // and the pane, and the post's id only when it is a valid one.
    render(<ReportDetailErrorFallback report={hostile} onRetry={() => {}} onDismiss={() => {}} />);
    expect(screen.getByText('a post')).toBeInTheDocument();
    expect(screen.queryByText('an account')).not.toBeInTheDocument();
    if (ids.eventId) expect(screen.getByText(ids.eventId.toLowerCase())).toBeInTheDocument();
    else expect(screen.queryByText(/target event/)).not.toBeInTheDocument();
  });

  it('shows an account report as one in the crash fallback', () => {
    const accountReport: NostrEvent = { ...report, tags: [['p'], ['p', PK]] };
    expect(consolidateReports([accountReport])[0].target).toEqual({ type: 'pubkey', value: PK });
    render(<ReportDetailErrorFallback report={accountReport} onRetry={() => {}} onDismiss={() => {}} />);
    expect(screen.getByText('an account')).toBeInTheDocument();
    expect(screen.queryByText('a post')).not.toBeInTheDocument();
  });
});

// The relay hint belongs to the post the report names, so it is read from the
// tag the target came from (#160 review), not from an earlier malformed one.
describe('useReportContext relay hint', () => {
  it("comes from the target's e tag when a malformed e tag comes first", () => {
    const hostile: NostrEvent = { ...report, tags: [['e', 'junk', 'wss://a.example'], ['e', 'ab'.repeat(32), 'wss://b.example']] };
    const { result } = renderHook(() => useReportContext(hostile), { wrapper });
    expect(result.current.relayHint).toBe('wss://b.example');
  });

  // Read as the report-tag card reads it, and trimmed for the fetch.
  it.each(['WSS://b.example', ' wss://b.example '])('takes %j as a relay hint, trimmed', hint => {
    const spelled: NostrEvent = { ...report, tags: [['e', 'ab'.repeat(32), hint]] };
    const { result } = renderHook(() => useReportContext(spelled), { wrapper });
    expect(result.current.relayHint).toBe(hint.trim());
    expect(threadCalls.at(-1)?.[3]).toBe(hint.trim());
  });
});
