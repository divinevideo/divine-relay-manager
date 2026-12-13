// ABOUTME: The rules for what a Divine list or series contains, shared by the
// ABOUTME: series panel and the episode banner. Mirrors the app's rule that a
// ABOUTME: series' episodes are only the list author's own 34236 videos.

export const MAX_ITEMS = 100;

const SERIES_VIDEO_KIND = 34236;
const HEX64 = /^[0-9a-f]{64}$/i;
// Lowercase hex only: the app does not accept an uppercase author here either.
const EPISODE_MARKER = /^30005:([0-9a-f]{64}):.+$/s;

export type ListVideoRef =
  | { kind: 'address'; address: string; videoKind: 34235 | 34236; pubkey: string; d: string }
  | { kind: 'id'; id: string };

/** Tags are untrusted relay data: skip anything that is not an array of strings at [0] and [1]. */
function validTags(event: { tags: unknown }): string[][] {
  if (!Array.isArray(event.tags)) return [];
  return event.tags.filter(
    (t): t is string[] => Array.isArray(t) && typeof t[0] === 'string' && typeof t[1] === 'string',
  );
}

/** Whether a list is a series: a video list carrying `['series', 'true']`. */
export function isSeriesList(event: { kind: number; tags: string[][] }): boolean {
  return event.kind === 30005 && validTags(event).some((t) => t[0] === 'series' && t[1] === 'true');
}

/** The list author's own kind-34236 addresses, in tag order, first occurrence kept. */
export function seriesEpisodeAddresses(list: { pubkey: string; tags: string[][] }): string[] {
  if (typeof list.pubkey !== 'string') return [];
  const prefix = `${SERIES_VIDEO_KIND}:${list.pubkey.toLowerCase()}:`;
  const seen = new Set<string>();
  for (const t of validTags(list)) {
    if (t[0] === 'a' && t[1].startsWith(prefix) && t[1].length > prefix.length) seen.add(t[1]);
  }
  return [...seen];
}

/** The video a plain list's `a` value names, or null when it is not a video address. */
function parseVideoAddress(value: string): Extract<ListVideoRef, { kind: 'address' }> | null {
  const first = value.indexOf(':');
  const second = first < 0 ? -1 : value.indexOf(':', first + 1);
  if (second < 0) return null;
  const kindText = value.slice(0, first);
  const pubkey = value.slice(first + 1, second);
  const d = value.slice(second + 1);
  if (kindText !== '34235' && kindText !== '34236') return null;
  if (!HEX64.test(pubkey) || d.length === 0) return null;
  const videoKind = Number(kindText) as 34235 | 34236;
  const lower = pubkey.toLowerCase();
  return { kind: 'address', address: `${videoKind}:${lower}:${d}`, videoKind, pubkey: lower, d };
}

/**
 * The videos a list shows, in tag order, first occurrence kept. A series shows
 * only its author's own episodes. A plain video list shows every `e` ref and
 * every `a` ref naming a video, by any author.
 */
export function listVideoRefs(list: { pubkey: string; kind: number; tags: string[][] }): ListVideoRef[] {
  const refs: ListVideoRef[] = [];
  const seen = new Set<string>();
  const add = (key: string, ref: ListVideoRef) => {
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  if (isSeriesList(list)) {
    for (const value of seriesEpisodeAddresses(list)) {
      const ref = parseVideoAddress(value);
      if (ref) add(ref.address, ref);
    }
    return refs;
  }
  for (const t of validTags(list)) {
    if (t[0] === 'e' && HEX64.test(t[1])) {
      const id = t[1].toLowerCase();
      add(`e:${id}`, { kind: 'id', id });
    } else if (t[0] === 'a') {
      const ref = parseVideoAddress(t[1]);
      if (ref) add(ref.address, ref);
    }
  }
  return refs;
}

/**
 * Whether a post is one of a video list's own entries (listVideoRefs): a
 * series' own episode, or a plain list's `e` ref (by id) or video `a` ref (by
 * kind, author and first d). An address ref needs the post itself; without it
 * only an id ref can match. Nothing is an entry of a list that is not a video
 * list. Used to decide whether a single post's delete acts on the list.
 */
export function isListEntry(
  list: { pubkey: string; kind: number; tags: string[][] },
  postId: string,
  post: { id?: string; kind: number; pubkey: string; tags: unknown } | undefined,
): boolean {
  if (list.kind !== 30005) return false;
  const id = postId.toLowerCase();
  // The first d tag, as a coordinate reads it, not the first well-formed one.
  const first = post && Array.isArray(post.tags)
    ? post.tags.find((t): t is unknown[] => Array.isArray(t) && t[0] === 'd')
    : undefined;
  const d = first ? first[1] : undefined;
  return listVideoRefs(list).some((ref) => ref.kind === 'id'
    ? ref.id === id
    : !!post && post.kind === ref.videoKind && typeof post.pubkey === 'string'
      && post.pubkey.toLowerCase() === ref.pubkey && d === ref.d);
}

/**
 * How many distinct refs the list holds that are left out of `listVideoRefs`,
 * which the panel words as "other items not shown".
 *  - Plain list: `a` refs that do not name a video (other kinds, malformed values).
 *    `e` refs are videos, so none are counted.
 *  - Series: every `e` or `a` ref that is not one of the author's own episodes,
 *    including other creators' videos and non-video kinds.
 */
export function otherItemCount(list: { pubkey: string; kind: number; tags: string[][] }): number {
  const shown = new Set<string>();
  for (const ref of listVideoRefs(list)) shown.add(ref.kind === 'id' ? `e:${ref.id}` : `a:${ref.address}`);
  const series = isSeriesList(list);
  const left = new Set<string>();
  for (const t of validTags(list)) {
    if (t[0] === 'a') {
      const video = parseVideoAddress(t[1]);
      if (!video || !shown.has(`a:${video.address}`)) left.add(`a:${t[1]}`);
    } else if (t[0] === 'e' && series) {
      left.add(`e:${t[1].toLowerCase()}`);
    }
  }
  return left.size;
}

/** The series list a video says it belongs to, when the marker names its own author's 30005 list. */
export function episodeSeriesAddress(video: { pubkey: string; tags: string[][] }): string | null {
  if (typeof video.pubkey !== 'string') return null;
  const author = video.pubkey.toLowerCase();
  for (const t of Array.isArray(video.tags) ? video.tags : []) {
    if (!Array.isArray(t) || t[0] !== 'a' || t[3] !== 'series' || typeof t[1] !== 'string') continue;
    const m = EPISODE_MARKER.exec(t[1]);
    if (m && m[1] === author) return t[1];
  }
  return null;
}

/** The 1-based place of a video in a series, or null when it is not an episode. */
export function episodeNumber(list: { pubkey: string; tags: string[][] }, videoAddress: string): number | null {
  const index = seriesEpisodeAddresses(list).indexOf(videoAddress);
  return index < 0 ? null : index + 1;
}

