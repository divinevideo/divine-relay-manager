// ABOUTME: Reads a reported list's newest version and the videos it names, from
// ABOUTME: the relay, for the series panel. Failure is an explicit state so the
// ABOUTME: panel never shows "empty series" for a list it could not read.
import { useQuery } from '@tanstack/react-query';
import type { NostrEvent, NostrFilter } from '@nostrify/nostrify';
import { useNostr } from '@/hooks/useNostr';
import { useAppContext } from '@/hooks/useAppContext';
import { queryStrict } from '@/lib/relayRead';
import { isVersionOf, listAddressValue, type ReportedList } from '../../shared/list-report';
import { listVideoRefs, MAX_ITEMS, type ListVideoRef } from '@/lib/series';
import { VIDEO_KINDS, isVideoKind } from '@/lib/kindNames';

const READ_TIMEOUT_MS = 5000;

export type SeriesItem = { ref: ListVideoRef; event: NostrEvent | null };

/** Read 1 found no version. Thrown, not returned, so the query is not cached as a success and is retried. */
class NoVersionError extends Error {}

/**
 * `loading` while reading (and while there is no list). `error` when a read
 * fails and also when the relay holds no version of the list: the caller shows
 * the reported version with a "couldn't be read" line, never an empty series.
 * `ready.version` is therefore always the list event.
 */
export type SeriesState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; version: NostrEvent; items: SeriesItem[]; moreCount: number };

/** Newest by created_at; on a tie the lowest id (NIP-01). */
function isNewer(a: NostrEvent, b: NostrEvent): boolean {
  return a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);
}

function dTag(event: NostrEvent): string | null {
  const t = (Array.isArray(event.tags) ? event.tags : []).find((x) => Array.isArray(x) && x[0] === 'd');
  return t && typeof t[1] === 'string' ? t[1] : null;
}

function filtersFor(refs: ListVideoRef[]): NostrFilter[] {
  // A series' refs are all its author's 34236 addresses, so grouping yields the one
  // filter `{ kinds: [34236], authors: [author], '#d': [...] }` without a special case.
  const groups = new Map<string, { kind: number; author: string; ds: string[] }>();
  const ids: string[] = [];
  for (const r of refs) {
    if (r.kind === 'id') {
      ids.push(r.id);
      continue;
    }
    const key = `${r.videoKind}:${r.pubkey}`;
    const g = groups.get(key) ?? { kind: r.videoKind, author: r.pubkey, ds: [] };
    g.ds.push(r.d);
    groups.set(key, g);
  }
  const filters: NostrFilter[] = [...groups.values()].map((g) => ({
    kinds: [g.kind],
    authors: [g.author],
    '#d': g.ds,
  }));
  // A plain list's `e` refs name any event by id. Only videos get a row (and its
  // delete controls), so the read asks for video kinds alone.
  if (ids.length > 0) filters.push({ ids, kinds: [...VIDEO_KINDS] });
  return filters;
}

type Loaded = { version: NostrEvent; items: SeriesItem[]; moreCount: number };

export function useSeries(list: ReportedList | null): SeriesState {
  const { nostr } = useNostr();
  const { config } = useAppContext();
  const relayUrl = config.relayUrl;

  const query = useQuery<Loaded>({
    queryKey: ['series', relayUrl, list ? listAddressValue(list) : null],
    queryFn: async ({ signal }) => {
      const found = await queryStrict(
        nostr,
        [{ kinds: [list!.kind], authors: [list!.pubkey], '#d': [list!.d] }],
        { signal, timeoutMs: READ_TIMEOUT_MS },
      );
      let version: NostrEvent | null = null;
      for (const e of found) {
        // The `#d` filter matches any d tag, and the relay is not trusted to have
        // honoured kind or author: only the exact coordinate is this list.
        if (!isVersionOf(e, list!)) continue;
        if (!version || isNewer(e, version)) version = e;
      }
      if (!version) throw new NoVersionError('The relay holds no version of this list');
      if (list!.kind !== 30005) return { version, items: [], moreCount: 0 };

      const all = listVideoRefs(version);
      const refs = all.slice(0, MAX_ITEMS);
      const moreCount = all.length - refs.length;
      if (refs.length === 0) return { version, items: [], moreCount };

      const videos = await queryStrict(nostr, filtersFor(refs), { signal, timeoutMs: READ_TIMEOUT_MS });
      const byAddress = new Map<string, NostrEvent>();
      const byId = new Map<string, NostrEvent>();
      for (const v of videos) {
        // The relay is not trusted to have honoured the kinds filter.
        if (!isVideoKind(v.kind)) continue;
        byId.set(v.id.toLowerCase(), v);
        const d = dTag(v);
        if (d === null) continue;
        const key = `${v.kind}:${v.pubkey.toLowerCase()}:${d}`;
        const prior = byAddress.get(key);
        if (!prior || isNewer(v, prior)) byAddress.set(key, v);
      }
      const items = refs.map((ref) => ({
        ref,
        event: (ref.kind === 'id' ? byId.get(ref.id) : byAddress.get(ref.address)) ?? null,
      }));
      return { version, items, moreCount };
    },
    enabled: !!list,
    staleTime: 60_000,
  });

  if (query.isError) return { status: 'error' };
  if (!query.isSuccess) return { status: 'loading' };
  return { status: 'ready', ...query.data };
}
