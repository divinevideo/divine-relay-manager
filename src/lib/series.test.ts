import { describe, it, expect } from 'vitest';
import {
  isSeriesList,
  seriesEpisodeAddresses,
  listVideoRefs,
  otherItemCount,
  episodeSeriesAddress,
  episodeNumber,
} from './series';

const AUTHOR = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const own = (d: string) => `34236:${AUTHOR}:${d}`;
const E1 = 'c3'.repeat(32);

const seriesTags = [
  ['d', 'show'],
  ['series', 'true'],
  ['a', own('ep1')],
  ['a', `34236:${OTHER}:theirs`],
  ['e', E1],
  ['a', `34235:${AUTHOR}:old`],
  ['a', own('ep1')],
  ['a', `34236:${AUTHOR}:`],
  ['a', own('ep2')],
  ['a', `1:${AUTHOR}:note`],
];
const series = { kind: 30005, pubkey: AUTHOR, tags: seriesTags };
const plain = { kind: 30005, pubkey: AUTHOR, tags: seriesTags.filter((t) => t[0] !== 'series') };

describe('series rules', () => {
  it("a series keeps only the author's own 34236 addresses, in order, once", () => {
    // Fails if the author prefix check, the empty-d check or the dedupe is removed.
    expect(isSeriesList(series)).toBe(true);
    expect(seriesEpisodeAddresses(series)).toEqual([own('ep1'), own('ep2')]);
    expect(listVideoRefs(series).map((r) => (r.kind === 'address' ? r.address : r.id))).toEqual([
      own('ep1'),
      own('ep2'),
    ]);
  });

  it('counts everything a series leaves out, including other creators and non-videos', () => {
    // Pins the series count at 5: the other creator's 34236, the e ref, the 34235, the bare-prefix value and the kind-1 ref.
    expect(otherItemCount(series)).toBe(5);
  });

  it('a plain video list keeps every video ref, any author, in order, once', () => {
    // Fails if the series-only author rule is applied to plain lists.
    expect(isSeriesList(plain)).toBe(false);
    const refs = listVideoRefs(plain).map((r) => (r.kind === 'address' ? r.address : r.id));
    expect(refs).toEqual([own('ep1'), `34236:${OTHER}:theirs`, E1, `34235:${AUTHOR}:old`, own('ep2')]);
    // Only the kind-1 ref and the empty-d value are not videos.
    expect(otherItemCount(plain)).toBe(2);
  });

  it('never throws on a malformed list', () => {
    // Fails if tags are assumed to be arrays of strings.
    const bad = { kind: 30005, pubkey: AUTHOR, tags: [null, 'x', [], ['a'], ['a', 5], ['e', 'zz'], ['a', 'junk']] as never };
    expect(listVideoRefs(bad)).toEqual([]);
    expect(otherItemCount(bad)).toBe(1);
    expect(listVideoRefs({ kind: 30005, pubkey: AUTHOR, tags: 'nope' as never })).toEqual([]);
    expect(isSeriesList({ kind: 30005, tags: undefined as never })).toBe(false);
    expect(episodeSeriesAddress({ pubkey: AUTHOR, tags: undefined as never })).toBeNull();
    // Fails if a non-string pubkey reaches toLowerCase.
    expect(episodeSeriesAddress({ pubkey: undefined as never, tags: [] })).toBeNull();
    expect(seriesEpisodeAddresses({ pubkey: 5 as never, tags: [] })).toEqual([]);
    expect(listVideoRefs({ kind: 30005, pubkey: undefined as never, tags: [['series', 'true']] })).toEqual([]);
  });

  it("reads the episode marker only when it names the video author's own 30005 list", () => {
    const list = `30005:${AUTHOR}:show`;
    const video = (tag: string[], pubkey = AUTHOR) => ({ pubkey, tags: [tag] });
    expect(episodeSeriesAddress(video(['a', list, '', 'series']))).toBe(list);
    // Fails if tag[3] is not required.
    expect(episodeSeriesAddress(video(['a', list]))).toBeNull();
    // Fails if the pubkey in the marker is not compared to the video author.
    expect(episodeSeriesAddress(video(['a', `30005:${OTHER}:show`, '', 'series']))).toBeNull();
    // Fails if the regex accepts uppercase hex.
    expect(episodeSeriesAddress(video(['a', `30005:${AUTHOR.toUpperCase()}:show`, '', 'series']))).toBeNull();
    // Fails if an empty d is accepted.
    expect(episodeSeriesAddress(video(['a', `30005:${AUTHOR}:`, '', 'series']))).toBeNull();
    // Author comparison is case-insensitive on the video's pubkey.
    expect(episodeSeriesAddress(video(['a', list, '', 'series'], AUTHOR.toUpperCase()))).toBe(list);
  });

  it('numbers an episode from 1, null when absent', () => {
    // Fails if numbering is 0-based or an absent address returns a number.
    expect(episodeNumber(series, own('ep1'))).toBe(1);
    expect(episodeNumber(series, own('ep2'))).toBe(2);
    expect(episodeNumber(series, own('nope'))).toBeNull();
  });
});
