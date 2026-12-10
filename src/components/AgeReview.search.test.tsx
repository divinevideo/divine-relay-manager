// ABOUTME: Tests the age-review queue's search box (#446): it asks the worker
// ABOUTME: (the loaded list is capped), shows matches from every state, and opens one.

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect } from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { AgeReviewCase } from '../../shared/age-review';
import { AgeReview } from './AgeReview';
import { ApiError } from '@/lib/adminApi';

// How many times the detail pane mounted. The real one keeps an unsaved
// resolution note in its own state, so a remount loses it.
const detail = vi.hoisted(() => ({ mounts: 0 }));
const viewport = vi.hoisted(() => ({ mobile: false }));
const env = vi.hoisted(() => ({ apiUrl: 'https://api.test.divine.video' }));

const getAgeReviewCases = vi.fn();
const getActiveAgeReviewCase = vi.fn();
const getAgeReviewCase = vi.fn();
const getAgeReviewCaseCounts = vi.fn();
const searchAgeReviewCases = vi.fn();

vi.mock('@/hooks/useAdminApi', () => ({
  useApiUrl: () => env.apiUrl,
  useAdminApi: () => ({
    getAgeReviewCases,
    getActiveAgeReviewCase,
    getAgeReviewCase,
    getAgeReviewCaseCounts,
    searchAgeReviewCases,
  }),
}));

vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => viewport.mobile }));
vi.mock('@/components/AgeReviewDetail', () => ({
  AgeReviewDetail: function MockAgeReviewDetail({ caseData }: { caseData: AgeReviewCase }) {
    useEffect(() => { detail.mounts += 1; }, []);
    return <div data-version={caseData.version}>Detail for {caseData.id}</div>;
  },
}));
vi.mock('@/components/AgeReviewFunnel', () => ({ AgeReviewFunnel: () => null }));
vi.mock('@/components/CreateMinorAccountDialog', () => ({ CreateMinorAccountDialog: () => null }));
vi.mock('@/components/UserIdentifier', () => ({
  UserIdentifier: ({ pubkey, className }: { pubkey: string; className?: string }) => <span className={className}>{pubkey.slice(0, 8)}</span>,
}));

function makeCase(overrides: Partial<AgeReviewCase>): AgeReviewCase {
  return {
    id: 'case-x',
    pubkey: 'e'.repeat(64),
    state: 'open_reported',
    suspected_age_band: 'age_13_15',
    deadline_at: new Date(Date.now() + 5 * 864e5).toISOString(),
    clock_paused: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    account_name: null,
    account_nip05: null,
    account_vine_username: null,
    ...overrides,
  } as AgeReviewCase;
}

const listed = makeCase({ id: 'listed-case', pubkey: 'f'.repeat(64) });

let client: QueryClient;
function renderPage() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/age-review']}>
        <AgeReview />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  detail.mounts = 0;
  viewport.mobile = false;
  env.apiUrl = 'https://api.test.divine.video';
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  for (const fn of [getAgeReviewCases, getActiveAgeReviewCase, getAgeReviewCase, getAgeReviewCaseCounts, searchAgeReviewCases]) {
    fn.mockReset();
  }
  getAgeReviewCases.mockResolvedValue({ success: true, cases: [listed] });
  getAgeReviewCase.mockResolvedValue({ success: true, case: null });
  getAgeReviewCaseCounts.mockResolvedValue({ success: true, by_state: { open_reported: 1 } });
  searchAgeReviewCases.mockResolvedValue({ success: true, cases: [], truncated: false, match: 'name' });
});

const box = () => screen.getByRole('searchbox', { name: /Search age-review cases/ });

describe('AgeReview search', () => {
  it('asks the worker with the trimmed query and lists matches from any state', async () => {
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      cases: [makeCase({ id: 'denied-case', state: 'denied_closed', account_name: 'Skater Kid', account_nip05: '_@kidskater.example.test' })],
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('ffffffff');

    await user.type(box(), '  skater ');

    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledWith('skater'));
    // The stored identity shows on the row, so a banned account whose live
    // profile is hidden can still be recognised. The `_@` root form shows as
    // the bare domain, as NIP-05 clients display it.
    expect((await screen.findByText('Skater Kid')).parentElement).toHaveTextContent('Skater Kid · kidskater.example.test');
    expect(screen.getByText('Denied')).toBeInTheDocument();
    // The tab's list gives way to the results.
    expect(screen.queryByText('ffffffff')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('1 case matches, across every status and age');
  });

  it('shows every stored name on a result, so a vine-username match is visible too', async () => {
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      cases: [makeCase({ id: 'vine-case', account_name: 'Kid', account_nip05: 'kid@example.test', account_vine_username: 'oldvine' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'oldvine');

    expect((await screen.findByText('Kid')).parentElement).toHaveTextContent('Kid · kid@example.test(unverified) · oldvine');
  });

  it('isolates each saved name, so a direction override in one cannot reorder the rest', async () => {
    // Saved names are account-written. Joined in one run of text, a
    // right-to-left override in the name reversed the NIP-05 and vine
    // username after it, the fields the search matched.
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      cases: [
        makeCase({ id: 'rlo-case', account_name: 'Kid\u202E', account_nip05: 'kid@example.test', account_vine_username: 'oldvine' }),
        // A next-line character ends every isolate, so it shows as ¶, as in ClaimedNip05.
        makeCase({ id: 'nel-case', account_name: 'Line\u0085Two' }),
      ],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'oldvine');

    for (const field of ['Kid\u202E', 'kid@example.test', 'oldvine', 'Line¶Two']) {
      expect((await screen.findByText(field)).tagName).toBe('BDI');
    }
  });

  it('wraps the saved fields rather than truncating them, so a long name cannot hide the rest', async () => {
    // One truncated run of text put a long name first, so the NIP-05 or vine
    // username the search matched was cut off. jsdom has no layout; this pins
    // the wrapping line.
    const longName = 'n'.repeat(70);
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      cases: [makeCase({ id: 'long-name-case', account_name: longName, account_vine_username: 'oldvine' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'oldvine');

    const line = (await screen.findByText(longName)).parentElement;
    expect(line).toHaveClass('break-words');
    expect(line).not.toHaveClass('truncate');
    expect(line).toHaveTextContent(`${longName} · oldvine`);
  });

  it('wraps the username label too, so its qualifier is not cut off', async () => {
    // With rows held to the card's width, a truncated label lost its end:
    // "kid.skater resolves to this account on the name se…".
    const owner = 'c'.repeat(64);
    searchAgeReviewCases.mockResolvedValue({
      success: true, truncated: false, match: 'name', username_lookup: 'found',
      username: { name: 'kid.skater', pubkey: owner, exact: false },
      cases: [makeCase({ id: 'owned-case', pubkey: owner, account_name: 'Unrelated Name' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kid.skater');

    const label = await screen.findByText('kid.skater resolves to this account on the name server');
    expect(label).toHaveClass('break-words');
    expect(label).not.toHaveClass('truncate');
  });

  it("blocks the case list's table wrapper, so one wide row cannot widen every row", async () => {
    // Radix wraps the list in a display:table div as wide as its widest row,
    // so one long saved name or full npub pushed every row's dates off the
    // card. jsdom has no layout; this pins the override Reports uses.
    const user = userEvent.setup();
    renderPage();
    await user.type(box(), 'skater');
    const viewports = document.querySelectorAll('[data-radix-scroll-area-viewport]');
    expect(viewports).toHaveLength(1);
    expect(viewports[0].parentElement).toHaveClass('[&>[data-radix-scroll-area-viewport]>div]:!block');
  });

  it("lets a row's identifier shrink, so a full npub truncates instead of running over the dates", async () => {
    // Held to the card's width, the identifier's own truncate works only if
    // it can shrink below its content. jsdom has no layout.
    renderPage();
    expect(await screen.findByText('ffffffff')).toHaveClass('min-w-0');
  });

  it('marks the saved NIP-05 unverified, as the account surfaces mark a claimed NIP-05', async () => {
    // The saved NIP-05 is normally the account's own kind-0 claim. Any account
    // can claim `_@kidskater.<domain>`, so shown bare it read like the holder
    // of that username, most of all when the username check could not run.
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      username_lookup: 'unavailable',
      cases: [makeCase({ id: 'claim-case', account_name: 'Skater', account_nip05: '_@kidskater.example.test' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kidskater');

    const nip05 = await screen.findByText('kidskater.example.test');
    expect(screen.getByText('(unverified)').parentElement).toBe(nip05.parentElement);
    expect(nip05.closest('[title]')).toHaveAttribute('title', expect.stringContaining('Nothing has checked it with the domain'));
    // It flows in the wrapping line, and one longer than the line truncates
    // before its mark instead of overflowing (jsdom has no layout to measure).
    expect(nip05.parentElement).toHaveClass('inline-flex', 'max-w-full');
    expect(nip05).toHaveClass('truncate');
  });

  it('keeps the unverified mark when the saved name repeats the NIP-05', async () => {
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      cases: [makeCase({ id: 'same-case', account_name: 'kidskater.example.test', account_nip05: '_@kidskater.example.test' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kidskater');

    expect(await screen.findAllByText('kidskater.example.test')).toHaveLength(1);
    expect(screen.getByText('(unverified)')).toBeInTheDocument();
  });

  it('shows a name once when two stored fields hold the same value', async () => {
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      cases: [makeCase({ id: 'dup-case', account_name: 'samename', account_vine_username: 'samename' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'samename');

    expect(await screen.findByText('samename')).toBeInTheDocument();
  });

  it('labels the cases found through the username as its current owner\'s', async () => {
    const owner = 'c'.repeat(64);
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      username_lookup: 'found',
      username: { name: 'kidskater', pubkey: owner, exact: true },
      cases: [
        makeCase({ id: 'owned-case', pubkey: owner, account_name: 'Unrelated Name' }),
        makeCase({ id: 'name-case', pubkey: 'f'.repeat(64), account_name: 'kidskater fan' }),
      ],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kidskater');

    const label = await screen.findByText('Username kidskater currently belongs to this account');
    expect(label.closest('button')).toHaveTextContent('Unrelated Name');
    // Only the owner's rows carry it.
    expect(screen.getAllByText(/currently belongs to this account/)).toHaveLength(1);
    // The holder has a case on screen, so the status does not say it has none.
    expect(screen.queryByText(/an account with no age-review case/)).not.toBeInTheDocument();
  });

  it('does not claim a username is held when the match may not be exact', async () => {
    const owner = 'c'.repeat(64);
    searchAgeReviewCases.mockResolvedValue({
      success: true, truncated: false, match: 'name', username_lookup: 'found',
      username: { name: 'kid.skater', pubkey: owner, exact: false },
      cases: [makeCase({ id: 'owned-case', pubkey: owner, account_name: 'Unrelated Name' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kid.skater');

    expect(await screen.findByText('kid.skater resolves to this account on the name server')).toBeInTheDocument();
    expect(screen.queryByText(/currently belongs/)).not.toBeInTheDocument();
  });

  it('says the username belongs to an account with no case, rather than that no name matched', async () => {
    searchAgeReviewCases.mockResolvedValue({
      success: true, truncated: false, match: 'name', username_lookup: 'found',
      username: { name: 'kidskater', pubkey: 'c'.repeat(64), exact: true }, cases: [],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kidskater');

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(
      'Username kidskater currently belongs to an account with no age-review case, and no case has that name saved. If the username changed hands, search by the earlier account\'s npub to be sure.'));
    // Said once: the line shown beside other matches stays out of the empty state.
    expect(within(screen.getByRole('status')).getAllByText(/an account with no age-review case/)).toHaveLength(1);
  });

  it('says the username belongs to an account with no case when other saved names match', async () => {
    // Only the empty state named the username's holder, so another account's
    // case could pass for it: searching "sam" listed a "Samantha" case under
    // "1 case matches" and said nothing about who holds "sam".
    searchAgeReviewCases.mockResolvedValue({
      success: true, truncated: false, match: 'name', username_lookup: 'found',
      username: { name: 'sam', pubkey: 'c'.repeat(64), exact: true },
      cases: [makeCase({ id: 'samantha-case', pubkey: 'f'.repeat(64), account_name: 'Samantha' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'sam');

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 case matches, across every status and age'));
    expect(within(screen.getByRole('status')).getByText(
      'Username sam currently belongs to an account with no age-review case. If the username changed hands, search by the earlier account\'s npub to be sure.',
    )).toBeInTheDocument();
  });

  it('words the no-case state without claiming ownership when the match may not be exact', async () => {
    searchAgeReviewCases.mockResolvedValue({
      success: true, truncated: false, match: 'name', username_lookup: 'found',
      username: { name: 'kid.skater', pubkey: 'c'.repeat(64), exact: false }, cases: [],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kid.skater');

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(
      'kid.skater resolves to an account with no age-review case, and no case has that name saved. If the username changed hands, search by the earlier account\'s npub to be sure.'));
  });

  it('says when the username check could not run, alongside the saved-name results', async () => {
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      username_lookup: 'unavailable',
      username: null,
      cases: [makeCase({ id: 'name-case', account_name: 'kidskater' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kidskater');

    expect(await screen.findByText(
      'The username check could not run, so these are matches on saved names only. Search by npub to be sure.')).toBeInTheDocument();
  });

  it('words the username-check note for an empty result without calling it matches', async () => {
    // Beside "No case has that name saved... to be sure", the note said "these
    // are matches on saved names only. Search by npub to be sure" over no rows.
    searchAgeReviewCases.mockResolvedValue({
      success: true, truncated: false, match: 'name', username_lookup: 'unavailable', username: null, cases: [],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kidskater');

    expect(await screen.findByText('The username check could not run, so only saved names were searched.')).toBeInTheDocument();
    expect(screen.queryByText(/these are matches/)).not.toBeInTheDocument();
  });

  it.each(['not_found', 'skipped'])('shows no username note when the check was %s', async (status) => {
    searchAgeReviewCases.mockResolvedValue({
      success: true, truncated: false, match: 'name', username_lookup: status, username: null,
      cases: [makeCase({ id: `c-${status}`, account_name: 'kidskater' })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'kidskater');

    await screen.findByText('kidskater');
    expect(screen.queryByText(/username check could not run/)).not.toBeInTheDocument();
    expect(screen.queryByText(/currently belongs/)).not.toBeInTheDocument();
  });

  it('hides the tab, age and status filters while searching, since search ignores them', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('group', { name: /Filter by case status/ });

    await user.type(box(), 'skater');

    await waitFor(() => expect(screen.queryByRole('group', { name: /Filter by case status/ })).not.toBeInTheDocument());
    expect(screen.queryByRole('tab', { name: 'Closed' })).not.toBeInTheDocument();
  });

  it('does not search on a single character', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('ffffffff');

    await user.type(box(), 's');

    // Past the debounce, the tab's list is still showing and nothing was asked.
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(searchAgeReviewCases).not.toHaveBeenCalled();
    expect(screen.getByText('ffffffff')).toBeInTheDocument();
  });

  it('hides the previous matches as soon as the search text changes', async () => {
    searchAgeReviewCases
      .mockResolvedValueOnce({ success: true, truncated: false, match: 'name', cases: [makeCase({ account_name: 'Skater' })] })
      .mockResolvedValueOnce({ success: true, truncated: false, match: 'name', cases: [] });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'skater');
    expect(await screen.findByText('Skater')).toBeInTheDocument();

    await user.type(box(), 'x');

    expect(screen.queryByText('Skater')).not.toBeInTheDocument();
    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenLastCalledWith('skaterx'));
  });

  it('opens the case a result names', async () => {
    const hit = makeCase({ id: 'hit-case', state: 'cleared', account_name: 'Found' });
    searchAgeReviewCases.mockResolvedValue({ success: true, truncated: false, match: 'name', cases: [hit] });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'found');
    await user.click(await screen.findByRole('button', { name: /Found/ }));

    expect(await screen.findByText('Detail for hit-case')).toBeInTheDocument();
  });

  it('keeps an open case on screen while a search is typed over its list', async () => {
    // The pane read the open case from the list on screen. Typing a search
    // hides that list until the results come back, so the pane unmounted,
    // dropping an unsaved resolution note, until a read of the case answered.
    getAgeReviewCase.mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: /ffffffff/ }));
    await screen.findByText('Detail for listed-case');

    await user.type(box(), 'sk');
    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledWith('sk'));

    expect(screen.getByText('Detail for listed-case')).toBeInTheDocument();
    expect(detail.mounts).toBe(1);
  });

  it('keeps a case opened from the results on screen when the search is cleared', async () => {
    const hit = makeCase({ id: 'hit-case', state: 'cleared', account_name: 'Found' });
    searchAgeReviewCases.mockResolvedValue({ success: true, truncated: false, match: 'name', cases: [hit] });
    getAgeReviewCase.mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    renderPage();
    await user.type(box(), 'found');
    await user.click(await screen.findByRole('button', { name: /Found/ }));
    await screen.findByText('Detail for hit-case');

    // The tab's list is back, and the closed case is not in it.
    await user.clear(box());
    await screen.findByText('ffffffff');

    expect(screen.getByText('Detail for hit-case')).toBeInTheDocument();
    expect(detail.mounts).toBe(1);
  });

  it("shows the list's latest row, not an older read of the case, once the list hides it", async () => {
    // A read of the case kept from an earlier visit can predate the list row.
    // Shown instead, its older resolution note would reset the unsaved one.
    getAgeReviewCases.mockResolvedValue({ success: true, cases: [{ ...listed, version: 2 }] });
    getAgeReviewCase.mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    renderPage();
    client.setQueryData(['age-review-case', 'listed-case'], { success: true, case: { ...listed, version: 1 } });
    await user.click(await screen.findByRole('button', { name: /ffffffff/ }));
    expect(await screen.findByText('Detail for listed-case')).toHaveAttribute('data-version', '2');

    await user.type(box(), 'sk');
    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledWith('sk'));

    expect(screen.getByText('Detail for listed-case')).toHaveAttribute('data-version', '2');
    expect(detail.mounts).toBe(1);
  });

  it('reads the open case again when Refresh drops it from the list', async () => {
    // Seeded from the list a moment before, the entry looked fresh, so a case
    // another moderator had closed stayed open here, actions and all.
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: /ffffffff/ }));
    await screen.findByText('Detail for listed-case');
    getAgeReviewCases.mockResolvedValue({ success: true, cases: [] });
    getAgeReviewCase.mockResolvedValue({ success: true, case: { ...listed, state: 'denied_closed', version: 2 } });

    await user.click(screen.getByRole('button', { name: 'Refresh cases' }));

    await waitFor(() => expect(screen.getByText('Detail for listed-case')).toHaveAttribute('data-version', '2'));
    expect(detail.mounts).toBe(1);
  });

  it('reads the open case again as soon as a list poll drops it, once', async () => {
    // The copy kept from the list row counted as fresh, so a case another
    // moderator closed just after it was opened here stayed open, actions and
    // all, until the read's own 30 second poll.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderPage();
      const row = await screen.findByRole('button', { name: /ffffffff/ });
      // Opened part way to the poll, so the copy is under 30 seconds old at it.
      await vi.advanceTimersByTimeAsync(15_000);
      await user.click(row);
      await screen.findByText('Detail for listed-case');
      expect(getAgeReviewCase).not.toHaveBeenCalled();
      getAgeReviewCases.mockResolvedValue({ success: true, cases: [] });
      getAgeReviewCase.mockResolvedValue({ success: true, case: { ...listed, state: 'denied_closed', version: 2 } });

      await vi.advanceTimersByTimeAsync(16_000);

      expect(screen.queryByText('ffffffff')).not.toBeInTheDocument();
      expect(screen.getByText('Detail for listed-case')).toHaveAttribute('data-version', '2');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getAgeReviewCase).toHaveBeenCalledTimes(1);
      expect(detail.mounts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads an open case the list does not hold again when Refresh is clicked', async () => {
    const hit = makeCase({ id: 'hit-case', state: 'cleared', account_name: 'Found' });
    searchAgeReviewCases.mockResolvedValue({ success: true, truncated: false, match: 'name', cases: [hit] });
    getAgeReviewCase.mockResolvedValue({ success: true, case: { ...hit, version: 2 } });
    const user = userEvent.setup();
    renderPage();
    await user.type(box(), 'found');
    await user.click(await screen.findByRole('button', { name: /Found/ }));
    await user.clear(box());
    await waitFor(() => expect(screen.getByText('Detail for hit-case')).toHaveAttribute('data-version', '2'));
    getAgeReviewCase.mockResolvedValue({ success: true, case: { ...hit, version: 3 } });

    await user.click(screen.getByRole('button', { name: 'Refresh cases' }));

    await waitFor(() => expect(screen.getByText('Detail for hit-case')).toHaveAttribute('data-version', '3'));
  });

  it('keeps reading an open case the list does not hold, every 30 seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const hit = makeCase({ id: 'hit-case', state: 'cleared', account_name: 'Found' });
      searchAgeReviewCases.mockResolvedValue({ success: true, truncated: false, match: 'name', cases: [hit] });
      getAgeReviewCase.mockResolvedValue({ success: true, case: hit });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderPage();
      await user.type(box(), 'found');
      await user.click(await screen.findByRole('button', { name: /Found/ }));
      // Back to the tab list, which does not hold the closed case.
      await user.clear(box());
      await screen.findByText('ffffffff');
      const readsBefore = getAgeReviewCase.mock.calls.length;

      await vi.advanceTimersByTimeAsync(30_500);

      await waitFor(() => expect(getAgeReviewCase.mock.calls.length).toBeGreaterThan(readsBefore));
      expect(screen.getByText('Detail for hit-case')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets an environment switch clear the open case with the cache', async () => {
    // RelayManager clears the query cache on a switch without remounting this
    // screen, so nothing outside the cache may keep the old environment's case
    // open with live actions.
    getAgeReviewCase.mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    const view = renderPage();
    await user.click(await screen.findByRole('button', { name: /ffffffff/ }));
    await screen.findByText('Detail for listed-case');

    getAgeReviewCases.mockResolvedValue({ success: true, cases: [] });
    act(() => client.clear());
    view.rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/age-review']}>
          <AgeReview />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.queryByText('Detail for listed-case')).not.toBeInTheDocument());
    expect(screen.getByText('Select a case to view details')).toBeInTheDocument();
  });

  it('closes the open case once the list drops it and its read says it no longer exists', async () => {
    // The pane's per-case entry is seeded with the list row, and a failed read
    // keeps that data, so a case retention deleted stayed on screen.
    getAgeReviewCase.mockRejectedValue(new ApiError('Case not found', 404));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: /ffffffff/ }));
    await screen.findByText('Detail for listed-case');

    getAgeReviewCases.mockResolvedValue({ success: true, cases: [] });
    await act(() => client.invalidateQueries({ queryKey: ['age-review-cases'] }));

    await waitFor(() => expect(screen.queryByText('Detail for listed-case')).not.toBeInTheDocument());
    expect(getAgeReviewCase).toHaveBeenCalledWith('listed-case');

    // A later failed read must not bring the deleted case back.
    getAgeReviewCase.mockRejectedValue(new ApiError('Service unavailable', 503));
    const readsBefore = getAgeReviewCase.mock.calls.length;
    await act(() => client.invalidateQueries({ queryKey: ['age-review-case', 'listed-case'] }));
    await waitFor(() => expect(getAgeReviewCase.mock.calls.length).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(client.getQueryState(['age-review-case', 'listed-case'])?.status).toBe('error'));
    expect(screen.queryByText('Detail for listed-case')).not.toBeInTheDocument();
  });

  it("drops an unused search's results after five minutes, though the app keeps queries forever", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderPage();
      // The app's client keeps unused queries for the session (src/lib/queryClient.ts);
      // this file's client would expire them after five minutes on its own.
      client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, gcTime: Infinity } });
      await user.type(box(), 'skater');
      await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledWith('skater'));
      await user.clear(box());
      const entry = () => client.getQueryCache().find({ queryKey: ['age-review-cases', { q: 'skater' }], exact: true });
      expect(entry()).toBeDefined();

      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);

      expect(entry()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not search the next environment with the term typed in the last one', async () => {
    // The switch clears the cache and swaps the API without remounting this
    // screen, so a kept term would be posted to the new environment's worker.
    const user = userEvent.setup();
    const view = renderPage();
    await user.type(box(), 'skater');
    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledWith('skater'));
    const callsBefore = searchAgeReviewCases.mock.calls.length;

    env.apiUrl = 'https://api.other.divine.video';
    act(() => client.clear());
    view.rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/age-review']}>
          <AgeReview />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(box()).toHaveValue(''));
    await screen.findByText('ffffffff');
    expect(searchAgeReviewCases.mock.calls.length).toBe(callsBefore);
  });

  it('keeps the mobile case sheet open when a refresh drops the case from the results, and still closes it', async () => {
    // On mobile the case opens in a sheet. A poll whose username check fails
    // can drop a case found only through the username, and the sheet closed.
    viewport.mobile = true;
    const hit = makeCase({ id: 'hit-case', state: 'cleared', account_name: 'Found' });
    searchAgeReviewCases
      .mockResolvedValueOnce({ success: true, truncated: false, match: 'name', cases: [hit] })
      .mockResolvedValue({ success: true, truncated: false, match: 'name', username_lookup: 'unavailable', cases: [] });
    getAgeReviewCase.mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    renderPage();
    await user.type(box(), 'found');
    await user.click(await screen.findByRole('button', { name: /Found/ }));
    await screen.findByText('Detail for hit-case');

    await client.invalidateQueries({ queryKey: ['age-review-cases'] });
    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledTimes(2));

    expect(screen.getByText('Detail for hit-case')).toBeInTheDocument();
    expect(detail.mounts).toBe(1);

    // The seeded entry stands in only for the open case, so closing the
    // sheet, which clears ?case=, still closes it.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('Detail for hit-case')).not.toBeInTheDocument());
  });

  it('says a name miss is not proof, and points to the npub', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'nobody');

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(
      'No case has that name saved. Names are the ones recorded when each case opened, so search by npub or hex pubkey to be sure.'));
  });

  it.each([
    ['a cut-short npub', `npub1${'q'.repeat(35)}`],
    ['a mistyped nostr: link', `nostr:NPUB1${'Q'.repeat(58)}`],
    ['a hex pubkey one character short', 'a'.repeat(63)],
  ])('says %s was searched as a name, not to search by npub', async (_label, query) => {
    // It does not decode, so the worker searches it as text, and the empty
    // state advised searching by npub: what the moderator had just done.
    const user = userEvent.setup();
    renderPage();

    await user.click(box());
    await user.paste(query);

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(
      "That isn't a valid npub or hex pubkey, so it was searched as a name, and no case has that name saved. Check it was copied in full."));
  });

  it('says a pubkey miss plainly, since a pubkey search is exhaustive', async () => {
    searchAgeReviewCases.mockResolvedValue({ success: true, cases: [], truncated: false, match: 'pubkey' });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'a'.repeat(64));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('No age-review case for this account'));
    expect(screen.getByRole('status')).not.toHaveTextContent(/to be sure/);
  });

  it('asks for a second character instead of silently showing the whole list', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('ffffffff');

    await user.type(box(), 's');

    expect(await screen.findByText('Type at least 2 characters, or paste an npub or hex pubkey')).toBeInTheDocument();
  });

  it('cleans and caps a saved name before showing it', async () => {
    // Saved names are account-authored and stored verbatim up to 512 characters.
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      cases: [makeCase({ id: 'long-case', account_name: `line\none\u0007${'x'.repeat(100)}` })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'line');

    expect(await screen.findByText(`line one ${'x'.repeat(71)}…`)).toBeInTheDocument();
  });

  it('caps a saved name without cutting an emoji in half', async () => {
    // The cap counted UTF-16 units, so an emoji across the 80th character kept
    // only its first half, drawn as a replacement character.
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: false,
      match: 'name',
      cases: [makeCase({ id: 'emoji-case', account_name: `${'a'.repeat(79)}\u{1F600}zz` })],
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'aaa');

    expect(await screen.findByText(`${'a'.repeat(79)}\u{1F600}…`)).toBeInTheDocument();
  });

  it('reloads the shown search when Refresh is clicked', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(box(), 'skater');
    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: 'Refresh cases' }));

    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledTimes(2));
  });

  it('polls the shown search on the same 30 second interval as the list', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderPage();
      await user.type(box(), 'skater');
      await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledTimes(1));

      await vi.advanceTimersByTimeAsync(30_500);

      await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('says when the worker cut the matches short', async () => {
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: true,
      match: 'name',
      cases: Array.from({ length: 50 }, (_, i) => makeCase({ id: `m${i}`, account_name: 'common' })),
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'common');

    await waitFor(() => expect(screen.getByRole('status'))
      .toHaveTextContent('Showing the first 50 matches. Add more of the name or paste the npub to narrow it.'));
  });

  it('describes a capped pubkey search without suggesting a narrower identifier', async () => {
    searchAgeReviewCases.mockResolvedValue({
      success: true,
      truncated: true,
      match: 'pubkey',
      cases: Array.from({ length: 50 }, (_, i) => makeCase({ id: `m${i}` })),
    });
    const user = userEvent.setup();
    renderPage();

    await user.click(box());
    await user.paste('a'.repeat(64));

    expect(await screen.findByText('Showing the first 50 cases for this account.')).toBeInTheDocument();
  });

  it('says when the search failed rather than showing no matches', async () => {
    searchAgeReviewCases.mockRejectedValue(new Error('boom'));
    const user = userEvent.setup();
    renderPage();

    await user.type(box(), 'skater');

    expect(await screen.findByText('Search failed. Try again.')).toBeInTheDocument();
    expect(screen.queryByText(/No case has that name/)).not.toBeInTheDocument();
  });

  it('refreshes results when a case action invalidates the case lists', async () => {
    // AgeReviewDetail writes an updated case into, and invalidates, every query
    // under ['age-review-cases'] after an action. Results outside that prefix
    // would keep the pre-action row, and the detail prefers the list row.
    const user = userEvent.setup();
    renderPage();
    await user.type(box(), 'skater');
    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledTimes(1));

    await client.invalidateQueries({ queryKey: ['age-review-cases'] });

    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalledTimes(2));
  });

  it('returns to the tab list and its filters when the box is cleared', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(box(), 'skater');
    await waitFor(() => expect(searchAgeReviewCases).toHaveBeenCalled());

    await user.clear(box());

    const chips = await screen.findByRole('group', { name: /Filter by case status/ });
    expect(within(chips).getByRole('button', { name: /^All/ })).toBeInTheDocument();
    expect(await screen.findByText('ffffffff')).toBeInTheDocument();
  });
});
