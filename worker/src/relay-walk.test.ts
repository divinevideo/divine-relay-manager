import { describe, it, expect, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, type Event as NostrEvent } from 'nostr-tools';
import * as relayProfile from './relay-profile';
import { walkRelayEvents, type WalkOptions } from './relay-walk';

const sk = generateSecretKey();
let counter = 0;

function signed(created_at: number, kind = 1984): NostrEvent {
  counter += 1;
  return finalizeEvent({ kind, created_at, tags: [['n', String(counter)]], content: `r${counter}` }, sk);
}

// An in-memory relay: newest first, inclusive until/since, `cap` models a relay
// that returns fewer rows than the requested limit.
function relayOver(corpus: NostrEvent[], cap = Infinity) {
  const requests: Record<string, unknown>[] = [];
  const fetchPage = vi.fn(async (filter: Record<string, unknown>) => {
    requests.push(filter);
    const until = filter.until as number | undefined;
    const since = filter.since as number | undefined;
    return corpus
      .filter((e) => (filter.kinds as number[]).includes(e.kind))
      .filter((e) => (until === undefined || e.created_at <= until) && (since === undefined || e.created_at >= since))
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
      .slice(0, Math.min(filter.limit as number, cap));
  });
  return { fetchPage, requests };
}

function opts(fetchPage: WalkOptions['fetchPage'], extra: Partial<WalkOptions> = {}): WalkOptions {
  return { relayUrl: 'wss://relay.invalid', filter: {}, kind: 1984, pageSize: 5, maxPages: 50, pageTimeoutMs: 15000, fetchPage, ...extra };
}

async function collect(o: WalkOptions) {
  const got: NostrEvent[] = [];
  const result = await walkRelayEvents<NostrEvent>(o, async (events) => {
    got.push(...events);
  });
  return { got, result };
}

const series = (n: number, start = 1000) => Array.from({ length: n }, (_, i) => signed(start + i));

describe('walkRelayEvents', () => {
  it('ends only on a page that adds no new ids', async () => {
    const corpus = series(7);
    const { fetchPage, requests } = relayOver(corpus);
    const { got, result } = await collect(opts(fetchPage));
    const byAge = [...corpus].sort((a, b) => b.created_at - a.created_at);
    expect(requests).toHaveLength(3);
    expect(requests[0].until).toBeUndefined();
    expect(requests[1].until).toBe(byAge[4].created_at);
    expect(requests[2].until).toBe(byAge[6].created_at);
    expect(got.map((e) => e.id).sort()).toEqual(corpus.map((e) => e.id).sort());
    expect(result).toEqual({ complete: true, truncated: false, pages: 3, rejected: 0 });
  });

  it('collects everything when the relay caps limit below the page size', async () => {
    const corpus = series(11);
    const { fetchPage } = relayOver(corpus, 3);
    const { got, result } = await collect(opts(fetchPage));
    expect(got).toHaveLength(11);
    expect(new Set(got.map((e) => e.id)).size).toBe(11);
    expect(result.complete).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it('continues past a short page that is not the end', async () => {
    const corpus = series(9);
    const dropped = [...corpus].sort((a, b) => b.created_at - a.created_at)[2];
    let first = true;
    const fetchPage = vi.fn(async (filter: Record<string, unknown>) => {
      const rows = await relayOver(corpus).fetchPage(filter);
      if (first) {
        first = false;
        return rows.filter((e) => e.id !== dropped.id);
      }
      return rows;
    });
    const { got, result } = await collect(opts(fetchPage));
    expect(got).toHaveLength(8);
    expect(got.filter((e) => e.created_at < dropped.created_at)).toHaveLength(6);
    expect(result.complete).toBe(true);
  });

  it('throws on a failed page and requests nothing more', async () => {
    const corpus = series(12);
    const rel = relayOver(corpus);
    let n = 0;
    const fetchPage = vi.fn(async (filter: Record<string, unknown>) => {
      n += 1;
      if (n === 2) throw new Error('Relay query timed out before EOSE');
      return rel.fetchPage(filter);
    });
    await expect(collect(opts(fetchPage))).rejects.toThrow(/timed out/);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it('stops truncated when one second fills a whole page', async () => {
    const corpus = [...Array.from({ length: 8 }, () => signed(2000)), signed(1000)];
    const { fetchPage, requests } = relayOver(corpus);
    const { result, got } = await collect(opts(fetchPage));
    expect(result.truncated).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.stopReason).toBe('saturated_second');
    expect(requests.length).toBeLessThanOrEqual(2);
    expect(got.length).toBeGreaterThan(0);
  });

  it('does not read a full page of already-seen rows plus a few new ones in an older second as saturated', async () => {
    // A full page whose new rows all share one second is not a saturated
    // second when the page also holds seen rows from a newer second.
    const corpus = [
      signed(2005),
      ...Array.from({ length: 4 }, () => signed(2000)),
      signed(1999), signed(1999),
    ];
    const { fetchPage } = relayOver(corpus);
    const { result, got } = await collect(opts(fetchPage));
    expect(got.map(e => e.id).sort()).toEqual(corpus.map(e => e.id).sort());
    expect(result).toMatchObject({ complete: true, truncated: false });
  });

  it('stops truncated at maxPages', async () => {
    const { fetchPage } = relayOver(series(40));
    const { result } = await collect(opts(fetchPage, { maxPages: 3 }));
    expect(result).toMatchObject({ complete: false, truncated: true, pages: 3, stopReason: 'page_cap' });
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('sends since and an inclusive until, and kinds [kind]', async () => {
    const { fetchPage, requests } = relayOver(series(7));
    await collect(opts(fetchPage, { since: 1002, until: 1005, filter: { '#p': ['abc'] } }));
    expect(requests[0]).toEqual({ '#p': ['abc'], kinds: [1984], limit: 5, since: 1002, until: 1005 });
    // Later pages keep since and cursor on the page's oldest second, inclusive.
    expect(requests[1]).toMatchObject({ since: 1002, until: 1002 });
  });

  it('rejects events that fail verification or have another kind, counting them', async () => {
    const good = series(3);
    // JSON round trip drops nostr-tools' cached verified flag, as a real relay frame does.
    const tampered = { ...JSON.parse(JSON.stringify(signed(1500))), content: 'changed after signing' } as NostrEvent;
    const wrongKind = signed(1501, 7);
    const corpus = [...good, tampered, wrongKind];
    const fetchPage = vi.fn(async (filter: Record<string, unknown>) => {
      const until = filter.until as number | undefined;
      return corpus.filter((e) => until === undefined || e.created_at <= until).sort((a, b) => b.created_at - a.created_at).slice(0, 10);
    });
    const { got, result } = await collect(opts(fetchPage, { pageSize: 10 }));
    expect(got.map((e) => e.id).sort()).toEqual(good.map((e) => e.id).sort());
    expect(result.rejected).toBe(2);
    expect(result.complete).toBe(true);
  });

  // A relay that adds a frame the filter excludes (another author here) to
  // every page that reaches its second. The frame sits below a genuine row the
  // honest pages have not reached yet.
  function strayRelay(own: NostrEvent[], stray: NostrEvent) {
    const honest = relayOver(own);
    const fetchPage = vi.fn(async (filter: Record<string, unknown>) => {
      const page = await honest.fetchPage(filter);
      const until = filter.until as number | undefined;
      return until === undefined || stray.created_at <= until ? [...page, stray] : page;
    });
    return { fetchPage, requests: honest.requests };
  }

  it('with a matcher, a frame outside it neither moves the cursor nor counts as new', async () => {
    const own = [signed(3000), signed(2000), signed(1500)];
    const stray = finalizeEvent({ kind: 1984, created_at: 1000, tags: [], content: 'stray' }, generateSecretKey());
    const { fetchPage, requests } = strayRelay(own, stray);
    const { got, result } = await collect(opts(fetchPage, { pageSize: 2, matches: (e) => (e as NostrEvent).pubkey === own[0].pubkey }));
    expect(got.map((e) => e.id).sort()).toEqual(own.map((e) => e.id).sort());
    expect(requests.map((r) => r.until)).not.toContain(1000);
    // The last page is the seen 1500 plus the stray: full, nothing new. The
    // stray took a slot an older row could have had, so it is not the end.
    expect(result).toEqual({ complete: false, truncated: true, pages: 3, rejected: 0, offFilter: 1, stopReason: 'stuck_page' });
  });

  it('without a matcher, every verified frame of the kind is used, as before', async () => {
    const own = [signed(3000), signed(2000), signed(1500)];
    const stray = finalizeEvent({ kind: 1984, created_at: 1000, tags: [], content: 'stray' }, generateSecretKey());
    const { got, result } = await collect(opts(strayRelay(own, stray).fetchPage, { pageSize: 2 }));
    expect(got.map((e) => e.id)).toContain(stray.id);
    expect(result).not.toHaveProperty('offFilter');
  });

  it('passes onPage the rejected and off-filter frames seen so far', async () => {
    const good = series(2, 3000);
    const tampered = { ...JSON.parse(JSON.stringify(signed(2500))), content: 'changed after signing' } as NostrEvent;
    const corpus = [...good, tampered];
    const fetchPage = vi.fn(async (filter: Record<string, unknown>) => {
      const until = filter.until as number | undefined;
      return corpus.filter((e) => until === undefined || e.created_at <= until).sort((a, b) => b.created_at - a.created_at);
    });
    const counts: unknown[] = [];
    await walkRelayEvents<NostrEvent>(opts(fetchPage, { pageSize: 10, matches: () => true }), async (_events, _until, soFar) => {
      counts.push({ ...soFar });
    });
    expect(counts[0]).toEqual({ rejected: 1, offFilter: 0 });
  });

  // With a matcher (a caller that does not trust the relay to apply its
  // filter), the walk is strict about continuation too.
  describe('with a matcher', () => {
    const own = () => [signed(300), signed(200), signed(100), signed(50)];
    const mine = (e: unknown) => (e as NostrEvent).pubkey === own()[0].pubkey;

    // A relay stuck at the cursor sends a full page of rows already read:
    // nothing new, but the walk cannot have reached the end, since older rows
    // could not fit. shared/relay-pager.ts calls a full page stuck at its
    // cursor truncated; so does this.
    it('ends truncated, not complete, on a full page that brings nothing new', async () => {
      const corpus = own();
      const fetchPage = async (filter: Record<string, unknown>) =>
        (filter.until === undefined ? corpus.slice(0, 2) : [corpus[1], corpus[1]]);
      const { result } = await collect(opts(fetchPage, { pageSize: 2, matches: mine }));
      expect(result).toMatchObject({ complete: false, truncated: true, stopReason: 'stuck_page', offFilter: 0 });
    });

    // A frame newer than the page's `until` is outside the filter: taken as new,
    // it would move the cursor back up and skip older rows.
    // The reviewer's repro: the page after `until: 200` is one row from 350,
    // which as the cursor moved the walk back up to 350, where it saw only rows
    // it had read and ended complete with 100 and 50 unread.
    it('counts a frame newer than the active until as off-filter, never as the cursor', async () => {
      const corpus = own();
      const later = signed(350);
      const requests: Array<number | undefined> = [];
      const fetchPage = async (filter: Record<string, unknown>) => {
        const until = filter.until as number | undefined;
        requests.push(until);
        if (until === undefined) return corpus.slice(0, 2);
        return until === 200 ? [later] : corpus.filter(e => e.created_at <= until).slice(0, 2);
      };
      const { result } = await collect(opts(fetchPage, { pageSize: 2, matches: mine }));
      expect(requests.every(u => u === undefined || u <= 200)).toBe(true);
      expect(result.offFilter).toBe(1);
    });

    // A frame reusing a seen id is still checked: one from another author is
    // off-filter, not quietly skipped as a repeat.
    it('checks a frame with an already-seen id against the matcher', async () => {
      const corpus = own();
      // A copy of the row at the cursor second (200), so it is not newer than
      // `until` and only the matcher can catch it.
      const impostor = { ...JSON.parse(JSON.stringify(corpus[1])), pubkey: 'f'.repeat(64) } as NostrEvent;
      const fetchPage = async (filter: Record<string, unknown>) => {
        const until = filter.until as number | undefined;
        const honest = corpus.filter(e => until === undefined || e.created_at <= until).slice(0, 2);
        return until === undefined ? honest : [impostor, ...honest];
      };
      const { result } = await collect(opts(fetchPage, { pageSize: 3, matches: mine }));
      expect(result.offFilter).toBe(1);
    });

    // The review's repro: an altered copy of C keeps C's id, author and
    // namespace, so it passes the matcher; skipped as a seen id, it took D's
    // slot unrefused and E moved the cursor below D. It is verified, and
    // refused, like any other frame.
    it('verifies a frame with an already-seen id, and refuses an altered copy', async () => {
      const [a, b, c, e] = [signed(400), signed(300), signed(200), signed(100)];
      const altered = { ...JSON.parse(JSON.stringify(c)), content: 'altered' } as NostrEvent;
      const fetchPage = async (filter: Record<string, unknown>) => {
        const until = filter.until as number | undefined;
        if (until === undefined) return [a, b, c];
        return until === 200 ? [c, altered, e] : [e];
      };
      const { result } = await collect(opts(fetchPage, { pageSize: 3, matches: mine }));
      expect(result.rejected).toBe(1);
      expect(result.offFilter).toBe(0);
    });

    it('passes onPage the off-filter frames a matcher refused', async () => {
      const corpus = own();
      const stray = finalizeEvent({ kind: 1984, created_at: 250, tags: [], content: 'stray' }, generateSecretKey());
      const fetchPage = async (filter: Record<string, unknown>) => {
        const until = filter.until as number | undefined;
        return [...corpus, stray].filter(e => until === undefined || e.created_at <= until)
          .sort((a, b) => b.created_at - a.created_at);
      };
      const counts: unknown[] = [];
      await walkRelayEvents<NostrEvent>(opts(fetchPage, { pageSize: 10, matches: mine }), async (_events, _until, soFar) => {
        counts.push({ ...soFar });
      });
      expect(counts[0]).toEqual({ rejected: 0, offFilter: 1 });
    });
  });

  // Without a matcher a seen id is skipped unverified, as before.
  it('without a matcher, an altered copy of a seen id is skipped as before', async () => {
    const [a, b, c, e] = [signed(400), signed(300), signed(200), signed(100)];
    const altered = { ...JSON.parse(JSON.stringify(c)), content: 'altered' } as NostrEvent;
    const fetchPage = async (filter: Record<string, unknown>) => {
      const until = filter.until as number | undefined;
      if (until === undefined) return [a, b, c];
      return until === 200 ? [c, altered, e] : [e];
    };
    const { result } = await collect(opts(fetchPage, { pageSize: 3 }));
    expect(result.rejected).toBe(0);
  });

  // Other callers pass no matcher and keep the walk as it was.
  it('without a matcher, a repeated full page still ends the walk complete', async () => {
    const page = series(2, 300);
    const { result } = await collect(opts(async () => page, { pageSize: 2 }));
    expect(result).toEqual({ complete: true, truncated: false, pages: 2, rejected: 0 });
  });

  // The default page fetch passes the page timeout through to queryRelay on
  // both paths, with and without a byte budget.
  it('passes the page timeout to queryRelay, with and without a byte budget', async () => {
    const query = vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [] });
    await walkRelayEvents<NostrEvent>({ relayUrl: 'wss://relay.invalid', filter: {}, kind: 1984, pageSize: 5, maxPages: 1, pageTimeoutMs: 12_345 }, async () => {});
    expect(query.mock.calls[0][2]).toEqual({ timeoutMs: 12_345 });
    await walkRelayEvents<NostrEvent>({ relayUrl: 'wss://relay.invalid', filter: {}, kind: 1984, pageSize: 5, maxPages: 1, pageTimeoutMs: 23_456, pageByteBudget: 1000 }, async () => {});
    expect(query.mock.calls[1][2]).toEqual({ timeoutMs: 23_456, byteBudget: 1000 });
    query.mockRestore();
  });

  // The label reconcile is the walk with a matcher. A frame it cannot decode
  // fails its page rather than being dropped before the EOSE confirms it.
  it('asks queryRelay for a strict read when the walk has a matcher', async () => {
    const query = vi.spyOn(relayProfile, 'queryRelay').mockResolvedValue({ success: true, events: [] });
    try {
      await walkRelayEvents<NostrEvent>({
        relayUrl: 'wss://relay.invalid', filter: {}, kind: 1984, pageSize: 5, maxPages: 1, pageTimeoutMs: 12_345, matches: () => true,
      }, async () => {});
      expect(query.mock.calls[0][2]).toEqual({ timeoutMs: 12_345, strict: true });
    } finally {
      query.mockRestore();
    }
  });

  it('ends complete when a same-second burst is split across the last page boundary', async () => {
    const corpus = [signed(1010), signed(1011), signed(1012), signed(1000), signed(1000), signed(1000)];
    const { fetchPage } = relayOver(corpus);
    const { got, result } = await collect(opts(fetchPage));
    expect(got).toHaveLength(6);
    expect(result).toEqual({ complete: true, truncated: false, pages: 3, rejected: 0 });
  });

  it('ends complete when the window holds only events in the caller until second', async () => {
    const corpus = [signed(1000), signed(1000)];
    const { fetchPage } = relayOver(corpus);
    const { got, result } = await collect(opts(fetchPage, { until: 1000 }));
    expect(got).toHaveLength(2);
    expect(result.complete).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it('stops truncated when a capped relay cannot return a whole second it has shown to be capped', async () => {
    const corpus = [signed(3003), signed(3002), signed(3001), signed(3000), ...Array.from({ length: 5 }, () => signed(1000))];
    const { fetchPage } = relayOver(corpus, 3);
    const { result } = await collect(opts(fetchPage));
    expect(result.truncated).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.stopReason).toBe('evidenced_cap');
  });

  it('stops truncated with no cursor when a page carries no usable timestamps', async () => {
    const fetchPage = vi.fn(async () => [{ id: 'f'.repeat(64), kind: 1984 }]);
    const { result } = await collect(opts(fetchPage));
    expect(result).toMatchObject({ complete: false, truncated: true, pages: 1, stopReason: 'no_cursor' });
  });

  it('does not read a plain end as truncated when a page was merely short', async () => {
    const corpus = [signed(2000), signed(1999), signed(1998), signed(1000), signed(1000)];
    const { fetchPage } = relayOver(corpus);
    const { result } = await collect(opts(fetchPage, { pageSize: 4 }));
    expect(result.complete).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it('keeps the genuine copy when a tampered copy of the same id arrived first', async () => {
    const a = signed(1005);
    const g = signed(1004);
    const b = signed(1003);
    const tamperedG = { ...JSON.parse(JSON.stringify(g)), content: 'changed after signing' } as NostrEvent;
    const pages: unknown[][] = [[a, tamperedG], [g, b], [b]];
    let i = 0;
    const fetchPage = vi.fn(async () => pages[i++] ?? []);
    const { got, result } = await collect(opts(fetchPage, { pageSize: 2 }));
    expect(got.map((e) => e.id).sort()).toEqual([a.id, g.id, b.id].sort());
    expect(result.rejected).toBe(1);
    expect(result.complete).toBe(true);
  });
});

// A relay read that ran out of byte budget: the first `fit` rows of what the
// relay would have sent (newest first), flagged as cut short. `fit` can vary
// by query (0-based), as it does when events differ in size. `cutPage` picks
// which queries are cut; the rest are answered whole.
function budgetedRelayOver(corpus: NostrEvent[], fit: number | ((n: number) => number), cutPage: (n: number) => boolean = () => true) {
  const whole = relayOver(corpus);
  let n = 0;
  const fetchPage = vi.fn(async (filter: Record<string, unknown>) => {
    const rows = await whole.fetchPage(filter);
    const fits = typeof fit === 'number' ? fit : fit(n);
    const cut = cutPage(n++) && rows.length > fits;
    // cutAt: the created_at of the first row that did not fit, as queryRelay reports it.
    return cut ? { events: rows.slice(0, fits), byteBudgetReached: true as const, cutAt: rows[fits].created_at } : rows;
  });
  return { fetchPage, requests: whole.requests };
}

describe('walkRelayEvents with pages cut short by a byte budget', () => {
  it('collects everything and ends complete when pages are cut short across many seconds', async () => {
    const corpus = series(12);
    const { fetchPage } = budgetedRelayOver(corpus, 3);
    const { got, result } = await collect(opts(fetchPage));
    expect(got.map((e) => e.id).sort()).toEqual(corpus.map((e) => e.id).sort());
    expect(result).toMatchObject({ complete: true, truncated: false });
  });

  it('stops on the first page when a cut-short page lies in one second', async () => {
    // More of second 2000 exists than one read can hold; the cursor cannot
    // move below it without skipping the rest, and reading it again returns
    // the same cut-short prefix.
    const corpus = [...Array.from({ length: 4 }, () => signed(2000)), signed(1000)];
    const { fetchPage } = budgetedRelayOver(corpus, 2);
    const { result } = await collect(opts(fetchPage));
    expect(result).toMatchObject({ complete: false, truncated: true, stopReason: 'byte_budget', pages: 1 });
  });

  it('never reads a cut-short page of already-seen rows as the end', async () => {
    // Page 1 holds 2001 and the first two rows of 2000, so it is not a
    // one-second page. Page 2 asks for 2000 again and its third row is large:
    // only the two rows page 1 already had fit. The rest of 2000 is unread.
    const corpus = [signed(2001), ...Array.from({ length: 4 }, () => signed(2000)), signed(1000)];
    const { fetchPage } = budgetedRelayOver(corpus, (n) => (n === 0 ? 3 : 2));
    const { result } = await collect(opts(fetchPage));
    expect(result).toMatchObject({ complete: false, truncated: true, stopReason: 'byte_budget', pages: 2 });
  });

  it('reads on when the row that did not fit is from an older second, so the cursor second was read in full', async () => {
    // Page 1 keeps 2001 and both rows of 2000 and is cut on the 1999 row:
    // 2000 is complete, so the walk reads on from 1999 rather than stop.
    const corpus = [signed(2001), signed(2000), signed(2000), signed(1999), signed(1998)];
    const { fetchPage, requests } = budgetedRelayOver(corpus, (n) => (n === 0 ? 3 : 2));
    const { got, result } = await collect(opts(fetchPage));
    expect(got.map((e) => e.id).sort()).toEqual(corpus.map((e) => e.id).sort());
    expect(result).toMatchObject({ complete: true, truncated: false });
    expect(requests[1].until).toBe(1999);
  });

  it('reads on when a page of already-seen rows is cut on an older second after a whole page', async () => {
    // Page 1 is whole (limit 3) and ends on 2000. Page 2 re-reads 2000, holds
    // only the two rows page 1 already had, and is cut on the 1999 row: 2000
    // was read in full, so this is no reason to stop or alert.
    const corpus = [signed(2001), signed(2000), signed(2000), signed(1999), signed(1998)];
    const { fetchPage, requests } = budgetedRelayOver(corpus, 2, (n) => n === 1);
    const { got, result } = await collect(opts(fetchPage, { pageSize: 3 }));
    expect(got.map((e) => e.id).sort()).toEqual(corpus.map((e) => e.id).sort());
    expect(result).toMatchObject({ complete: true, truncated: false });
    expect(requests[2].until).toBe(1999);
  });

  it('reads on from a one-second cut-short page when the row that did not fit is older', async () => {
    const corpus = [signed(2000), signed(2000), signed(1999), signed(1000)];
    const { fetchPage } = budgetedRelayOver(corpus, 2, (n) => n === 0);
    const { got, result } = await collect(opts(fetchPage));
    expect(got).toHaveLength(4);
    expect(result).toMatchObject({ complete: true, truncated: false });
  });

  it('stops as before when a cut-short page does not say where it was cut', async () => {
    const corpus = [signed(2000), signed(2000), signed(1999), signed(1000)];
    const fetchPage = vi.fn(async (filter: Record<string, unknown>) => {
      const rows = await relayOver(corpus).fetchPage(filter);
      return { events: rows.slice(0, 2), byteBudgetReached: true as const };
    });
    const { result } = await collect(opts(fetchPage));
    expect(result).toMatchObject({ complete: false, truncated: true, stopReason: 'byte_budget', pages: 1 });
  });

  it('fails a cut-short page whose rows are not newest first', async () => {
    // A cut-short page is safe only in that order; out of order, rows that
    // did not fit could be newer than the cursor.
    const a = signed(1999);
    const b = signed(2000);
    const fetchPage = vi.fn(async () => ({ events: [a, b], byteBudgetReached: true as const, cutAt: 1000 }));
    await expect(collect(opts(fetchPage))).rejects.toThrow(/not newest first/);
  });

  it('fails a cut-short page cut on an event newer than the rows it kept', async () => {
    const fetchPage = vi.fn(async () => ({ events: [signed(2000), signed(1999)], byteBudgetReached: true as const, cutAt: 2001 }));
    await expect(collect(opts(fetchPage))).rejects.toThrow(/not newest first/);
  });

  it('keeps the evidence of a relay cap across a cut-short page of already-seen rows', async () => {
    // The relay returns 2 rows however many are asked for. Page 1 is whole and
    // short; page 2 holds only the 2000 row again and is cut on a 1999 row.
    // Rows older than page 1 then show its shortness was a cap, so a page of
    // the 1999 second that repeats is not the end: one 1999 row is out of reach.
    const corpus = [signed(2001), signed(2000), signed(1999), signed(1999), signed(1999)];
    let n = 0;
    const fetchPage = vi.fn(async (filter: Record<string, unknown>) => {
      const rows = corpus.filter(e => e.created_at <= ((filter.until as number | undefined) ?? Infinity)).slice(0, 2);
      n += 1;
      return n === 2 ? { events: rows.slice(0, 1), byteBudgetReached: true as const, cutAt: rows[1].created_at } : rows;
    });
    const { result } = await collect(opts(fetchPage, { pageSize: 5 }));
    expect(result).toMatchObject({ complete: false, truncated: true, stopReason: 'evidenced_cap' });
  });

  it('does not take a cut-short page as evidence that the relay caps limit', async () => {
    // Read as a short relay page, page 1 (two rows) followed by older rows
    // would mark a cap of two, and the final zero-new page of two rows in the
    // cursor second would then read as truncated instead of the end.
    const corpus = [signed(3000), signed(2999), signed(2998), signed(1000), signed(1000)];
    const { fetchPage } = budgetedRelayOver(corpus, 2, (n) => n === 0);
    const { got, result } = await collect(opts(fetchPage));
    expect(got).toHaveLength(5);
    expect(result).toMatchObject({ complete: true, truncated: false });
  });

  it('asks the relay with the page byte budget and walks on from a read that ran out of it', async () => {
    const corpus = series(4);
    const byAge = [...corpus].sort((a, b) => b.created_at - a.created_at);
    const query = vi.spyOn(relayProfile, 'queryRelay')
      .mockResolvedValueOnce({
        success: false, events: byAge.slice(0, 2), error: 'byte budget', byteBudgetReached: true, cutAt: byAge[2].created_at,
      })
      .mockResolvedValueOnce({ success: true, complete: true, events: byAge.slice(2) })
      .mockResolvedValueOnce({ success: true, complete: true, events: byAge.slice(3) });
    try {
      const { got, result } = await collect(opts(undefined, { pageByteBudget: 4096 }));
      expect(query).toHaveBeenCalledTimes(3);
      // Read on from where the first read was cut.
      expect((query.mock.calls[1][0] as { until?: number }).until).toBe(byAge[2].created_at);
      for (const call of query.mock.calls) expect(call[2]).toEqual({ timeoutMs: 15000, byteBudget: 4096 });
      expect(got.map((e) => e.id).sort()).toEqual(corpus.map((e) => e.id).sort());
      expect(result.complete).toBe(true);
    } finally {
      query.mockRestore();
    }
  });

  it('still fails the walk on a read that failed for any other reason', async () => {
    const query = vi.spyOn(relayProfile, 'queryRelay')
      .mockResolvedValueOnce({ success: false, events: [signed(1000)], error: 'Relay closed before EOSE (1 events received)' });
    try {
      await expect(collect(opts(undefined, { pageByteBudget: 4096 }))).rejects.toThrow(/closed before EOSE/);
    } finally {
      query.mockRestore();
    }
  });
});
