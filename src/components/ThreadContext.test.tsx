// ABOUTME: Tests ThreadContext's comments-on-reported-content section (#164 B)

import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { ThreadContext } from './ThreadContext';
import { nip19 } from 'nostr-tools';
import { RELAY_PROFILE_BADGE } from '@/lib/constants';
import { MIXED_TIER_LABEL, MIXED_TIER_LOWER_LABEL, MIXED_TIER_TAGS } from '@/test/mixedTierReport';

// Author metadata is useAuthor's concern (tested elsewhere); stub it so these
// tests exercise the comments section, not profile fetching.
const authorState = vi.hoisted(() => ({
  result: { data: undefined, isLoading: false } as {
    data: { isFunnelcakeUser: boolean } | undefined;
    isLoading: boolean;
  },
}));
vi.mock('@/hooks/useAuthor', () => ({
  useAuthor: () => authorState.result,
}));

// Every test starts from the same unanswered lookup, whichever test ran before it.
beforeEach(() => {
  authorState.result = { data: undefined, isLoading: false };
});

const REPORTED_USER = 'a'.repeat(64);
const OTHER_USER = 'b'.repeat(64);
const VIDEO_ID = 'c'.repeat(64);

function video(): NostrEvent {
  return { id: VIDEO_ID, pubkey: OTHER_USER, kind: 34236, tags: [['d', 'v1']], content: 'a video', created_at: 1_750_000_000, sig: 'f'.repeat(128) };
}

function comment(author: string, content: string, idByte: string, created_at: number): NostrEvent {
  return { id: idByte.repeat(64), pubkey: author, kind: 1111, tags: [['E', VIDEO_ID]], content, created_at, sig: 'f'.repeat(128) };
}

function renderThread(props: Partial<React.ComponentProps<typeof ThreadContext>>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ThreadContext ancestors={[]} reportedEvent={video()} {...props} />
    </QueryClientProvider>
  );
}

describe('ThreadContext comments section (#164 B)', () => {
  it('lists NIP-22 comments left on the reported content', () => {
    renderThread({
      replies: [comment(OTHER_USER, 'nice video', '1', 1_750_000_100)],
      reportedPubkey: REPORTED_USER,
    });

    expect(screen.getByText('nice video')).toBeInTheDocument();
    expect(screen.getByText(/comments on this content/i)).toBeInTheDocument();
  });

  it("flags the reported user's own comment rows and counts them", () => {
    renderThread({
      replies: [
        comment(REPORTED_USER, 'FREE GIVEAWAY click my profile', '1', 1_750_000_300),
        comment(OTHER_USER, 'sick trick', '2', 1_750_000_200),
      ],
      reportedPubkey: REPORTED_USER,
    });

    // header calls out how many are by the reported user
    expect(screen.getByText(/2, 1 by the reported user/i)).toBeInTheDocument();

    // the offender's row carries the flag badge; the other does not
    const flagged = screen.getByText('FREE GIVEAWAY click my profile').closest('div[class*="border-amber"]');
    expect(flagged).not.toBeNull();
    expect(within(flagged as HTMLElement).getByText(/by reported user/i)).toBeInTheDocument();

    const innocent = screen.getByText('sick trick').closest('div[class*="border-amber"]');
    expect(innocent).toBeNull();
  });

  it('renders nothing extra when there are no comments', () => {
    renderThread({ replies: [], reportedPubkey: REPORTED_USER });
    expect(screen.queryByText(/comments on this content/i)).not.toBeInTheDocument();
  });
});

// The moderation summary line used to read "Event not found on relay. User is
// not banned." whenever both flags were falsy and a check timestamp existed.
// ReportDetail collapsed the tri-state outcome with `=== true` on the way in,
// so a check that could not reach the relay arrived here as `false` and was
// stated as fact.
describe('ThreadContext moderation status summary', () => {
  const CHECKED = new Date('2026-08-10T12:00:00Z');

  // `isEventDeleted === false` is the verification REQ getting the event back,
  // not a failed lookup, so this line reports it as present rather than missing.
  it('reports the event as still present when the check found it', () => {
    renderThread({ reportedEvent: undefined, isEventDeleted: false, isUserBanned: false, checkedAt: CHECKED });

    expect(screen.getByText('Event is still on the relay. User is not banned.')).toBeInTheDocument();
    expect(screen.queryByText(/Event not found on relay/)).not.toBeInTheDocument();
  });

  it('does not claim the user is unbanned when that check could not answer', () => {
    renderThread({ reportedEvent: undefined, isEventDeleted: false, isUserBanned: null, checkedAt: CHECKED });

    expect(screen.getByText(/Could not check the user's ban status\./)).toBeInTheDocument();
    expect(screen.queryByText(/User is not banned\./)).not.toBeInTheDocument();
  });

  it('does not claim the event is absent when that check could not answer', () => {
    renderThread({ reportedEvent: undefined, isEventDeleted: null, isUserBanned: false, checkedAt: CHECKED });

    expect(screen.getByText(/Could not check whether the event is on the relay\./)).toBeInTheDocument();
    expect(screen.queryByText(/Event is still on the relay\./)).not.toBeInTheDocument();
  });

  it('still reports a confirmed ban', () => {
    renderThread({ reportedEvent: undefined, isEventDeleted: false, isUserBanned: true, checkedAt: CHECKED });

    expect(screen.getByText('User is banned on the relay')).toBeInTheDocument();
  });

  it('does not present a kept ban as confirmed when the latest check failed', () => {
    renderThread({
      reportedEvent: undefined, isEventDeleted: false, isUserBanned: true, isUserBannedStale: true, checkedAt: CHECKED,
    });

    expect(screen.getByText(/Last known: banned/)).toBeInTheDocument();
    expect(screen.queryByText('User is banned on the relay')).not.toBeInTheDocument();
  });

  // After a live check that could not answer, the banned list's re-read can
  // still be out. The check has not failed to confirm the ban yet.
  it('says a kept ban is being checked, not that the check failed, while the ban is still being checked', () => {
    renderThread({
      reportedEvent: undefined, isEventDeleted: false, isUserBanned: true, isUserBannedStale: true,
      isUserBanChecking: true, checkedAt: CHECKED,
    });

    expect(screen.getByText('Last known: banned. Checking now.')).toBeInTheDocument();
    expect(screen.queryByText(/could not confirm/)).not.toBeInTheDocument();
  });

  it('says the check could not confirm a kept ban once nothing is checking it', () => {
    renderThread({
      reportedEvent: undefined, isEventDeleted: false, isUserBanned: true, isUserBannedStale: true,
      isUserBanChecking: false, checkedAt: CHECKED,
    });

    expect(screen.getByText('Last known: banned. The latest check could not confirm it.')).toBeInTheDocument();
    expect(screen.queryByText(/Checking now/)).not.toBeInTheDocument();
  });
});

// The verification REQ is a public read, and the relay hides a suspended
// account's posts from it, so a suspended author's post comes back "gone".
// Saying it was deleted states something nobody observed. ReportDetail decides
// the cause (lib/goneCause, tested there); this panel states the one it is given.
describe('ThreadContext missing post with a cause from ReportDetail', () => {
  const CHECKED = new Date('2026-08-10T12:00:00Z');
  const DELETED = 'Event has been deleted from the relay';
  const base = { reportedEvent: undefined, isEventDeleted: true, isUserBanned: false, checkedAt: CHECKED } as const;

  it('states a suspension as the cause, not a deletion', () => {
    renderThread({ ...base, goneCause: { kind: 'suspended', stale: false, line: 'withheld for a suspension', badge: 'b', tone: 'withheld' } });

    expect(screen.getByText('withheld for a suspension')).toBeInTheDocument();
    expect(screen.queryByText(DELETED)).not.toBeInTheDocument();
  });

  it('states an unknown cause, not a deletion', () => {
    renderThread({ ...base, goneCause: { kind: 'unknown', line: 'cause not checked', badge: 'b', tone: 'unknown', suspensionNamed: false } });

    expect(screen.getByText('cause not checked')).toBeInTheDocument();
    expect(screen.queryByText(DELETED)).not.toBeInTheDocument();
  });

  // Gone, suspended, and a ban kept from a list that could not be refreshed.
  // ReportDetail calls that cause unknown; the panel must not add "deleted".
  it('does not say deleted beside a last-known ban when the cause is unknown', () => {
    renderThread({
      ...base, isUserBanned: true, isUserBannedStale: true,
      goneCause: { kind: 'unknown', line: 'cause not checked', badge: 'b', tone: 'unknown', suspensionNamed: false },
    });

    expect(screen.getByText(/Last known: banned/)).toBeInTheDocument();
    expect(screen.getByText('cause not checked')).toBeInTheDocument();
    expect(screen.queryByText(DELETED)).not.toBeInTheDocument();
  });

  it('states "none found" in neutral wording, not as a deletion', () => {
    renderThread({ ...base, goneCause: { kind: 'none-found', line: 'not returned, cause unknown', badge: 'b', tone: 'removal' } });

    expect(screen.getByText('not returned, cause unknown')).toBeInTheDocument();
    expect(screen.queryByText(DELETED)).not.toBeInTheDocument();
  });

  it('states an explained cause in its own words, not as a deletion', () => {
    renderThread({ ...base, goneCause: { kind: 'explained', by: 'event-ban', line: 'in the ban list', badge: 'b', tone: 'removal' } });

    expect(screen.getByText('in the ban list')).toBeInTheDocument();
    expect(screen.queryByText(DELETED)).not.toBeInTheDocument();
  });

  it('keeps the deleted line when no cause is passed', () => {
    renderThread({ ...base });

    expect(screen.getByText(DELETED)).toBeInTheDocument();
  });
});

describe('ThreadContext relay-profile globe (#132)', () => {
  // The bare purple globe beside an author our relay returned no profile for
  // used to carry no explanation at all.
  it('labels the globe with what an absent relay profile means', () => {
    authorState.result = { data: { isFunnelcakeUser: false }, isLoading: false };
    renderThread({ replies: [], reportedPubkey: REPORTED_USER });
    expect(screen.getAllByRole('img', { name: RELAY_PROFILE_BADGE.absent.label }).length).toBeGreaterThan(0);
  });

  it('shows no globe while the profile lookup is unresolved', () => {
    authorState.result = { data: undefined, isLoading: true };
    renderThread({ replies: [], reportedPubkey: REPORTED_USER });
    expect(screen.queryByRole('img', { name: RELAY_PROFILE_BADGE.absent.label })).not.toBeInTheDocument();
  });
});

// With the post unavailable, the card lists what the report's own tags say.
// The account shown is the one the queue and the pane read (#160): the first
// valid p tag, else the first p tag as written.
describe('ThreadContext report-tag fallback account', () => {
  const PK = 'cd'.repeat(32);
  const npub = nip19.npubEncode(PK);

  it('shows the valid p tag when a valueless one comes first', () => {
    renderThread({ reportedEvent: null, reportTags: [['e', 'ab'.repeat(32)], ['p'], ['p', PK]] });
    expect(screen.getByText('Account named in report:')).toBeInTheDocument();
    expect(screen.getByText(npub)).toBeInTheDocument();
  });

  it('shows a lone malformed p tag as written', () => {
    renderThread({ reportedEvent: null, reportTags: [['e', 'ab'.repeat(32)], ['p', 'not-a-key'], ['p']] });
    expect(screen.getByText('not-a-key')).toBeInTheDocument();
  });
});

describe('ThreadContext report-tag fallback relay hint', () => {
  it("shows the target's e tag hint when a malformed e tag comes first", () => {
    renderThread({
      reportedEvent: null,
      reportTags: [['e', 'junk', 'wss://a.example'], ['e', 'ab'.repeat(32), 'wss://b.example']],
    });
    expect(screen.getByText('wss://b.example')).toBeInTheDocument();
    expect(screen.queryByText('wss://a.example')).not.toBeInTheDocument();
  });
});

// The card's category is the badge's: the shared classifier's category, under
// its label (#160).
describe('ThreadContext report-tag fallback category', () => {
  const ID = 'ab'.repeat(32);
  const PK = 'cd'.repeat(32);
  it.each([
    { name: 'a bare e before the target', tags: [['e'], ['e', ID, 'sexual_minors']], shown: 'CSAM', hidden: undefined },
    { name: 'a typed malformed e before the target', tags: [['e', 'junk', 'spam'], ['e', ID, 'sexual_minors']], shown: 'CSAM', hidden: 'Spam' },
    { name: 'a type only on a malformed first e', tags: [['e', 'junk', 'sexual_minors'], ['e', ID]], shown: 'CSAM', hidden: undefined },
    { name: 'a relay hint and marker on the target', tags: [['e', 'junk', 'spam'], ['e', ID, 'wss://relay.example', 'root']], shown: 'Spam', hidden: 'root' },
    { name: 'a type only on the p tag', tags: [['e', ID], ['p', PK, 'spam']], shown: 'Spam', hidden: undefined },
    { name: 'no type at all', tags: [['e', ID]], shown: 'Other', hidden: undefined },
    // The badge reads CSAM here; a card on its own reading would say Spam.
    { name: 'a high-priority first e and a spam target', tags: [['e', 'junk', 'sexual_minors'], ['e', ID, 'spam']], shown: 'CSAM', hidden: 'Spam' },
  ])('shows $shown for $name', ({ tags, shown, hidden }) => {
    renderThread({ reportedEvent: null, reportTags: tags });
    expect(screen.getByText(shown)).toBeInTheDocument();
    if (hidden) expect(screen.queryByText(hidden)).not.toBeInTheDocument();
  });
});

// The header badge's half is in ReportDetail.csam.test.tsx, on the same report.
describe('ThreadContext report-tag fallback category on a mixed-tier report', () => {
  it('labels it by its higher tier, as the header badge does', () => {
    renderThread({ reportedEvent: null, reportTags: MIXED_TIER_TAGS });
    expect(screen.getByText(MIXED_TIER_LABEL)).toBeInTheDocument();
    expect(screen.queryByText(MIXED_TIER_LOWER_LABEL)).not.toBeInTheDocument();
  });
});

// A relay hint keeps its row whatever its case or spacing, and is never shown
// as the category.
describe('ThreadContext report-tag fallback relay hint spelling', () => {
  const ID = 'ab'.repeat(32);
  const PK = 'cd'.repeat(32);
  it.each(['WSS://relay.example', ' wss://relay.example'])('shows %j as the relay hint', hint => {
    renderThread({ reportedEvent: null, reportTags: [['e', ID, hint], ['p', PK, 'spam']] });
    expect(screen.getByText('Relay hint:')).toBeInTheDocument();
    expect(screen.getByText(hint.trim())).toBeInTheDocument();
    expect(screen.getByText('Spam')).toBeInTheDocument();
  });
});
