// ABOUTME: Pins how the AI detection and Hive cards find a media hash in an event's tags.
// ABOUTME: x tag first, then an imeta "x " entry, then any 64-hex run in a url or imeta tag.

import { describe, expect, it } from 'vitest';
import { extractSha256FromTags } from './sha256FromTags';

const H = 'ab'.repeat(32);
const H2 = 'cd'.repeat(32);

describe('extractSha256FromTags', () => {
  it('takes a 64-hex x tag in either case, lowercased', () => {
    expect(extractSha256FromTags([['x', H]])).toBe(H);
    expect(extractSha256FromTags([['x', H.toUpperCase()]])).toBe(H);
  });

  it('skips an x tag of 63 or 65 characters, or with a non-hex character', () => {
    expect(extractSha256FromTags([['x', H.slice(1)]])).toBeNull();
    expect(extractSha256FromTags([['x', `${H}a`], ['imeta', `x ${H2}`]])).toBe(H2);
    expect(extractSha256FromTags([['x', `g${H.slice(1)}`]])).toBeNull();
  });

  it('takes a 64-hex imeta "x " entry in either case, lowercased, after the x tag', () => {
    // The url names another hash first, so only the "x " entry can give H.
    expect(extractSha256FromTags([['imeta', `url https://media.example/${H2}.mp4`, `x ${H.toUpperCase()}`]])).toBe(H);
    expect(extractSha256FromTags([['imeta', `x ${H2}`], ['x', H]])).toBe(H);
  });

  it('skips an imeta "x " entry of the wrong length or with a non-hex character', () => {
    expect(extractSha256FromTags([['imeta', `x ${H.slice(1)}`]])).toBeNull();
    expect(extractSha256FromTags([['imeta', `x g${H.slice(1)}`]])).toBeNull();
  });

  it('falls back to the first 64-hex run in a url or imeta tag', () => {
    expect(extractSha256FromTags([['url', `https://media.example/${H.toUpperCase()}.mp4`]])).toBe(H);
    expect(extractSha256FromTags([['imeta', `url https://media.example/${H2}.mp4`]])).toBe(H2);
    expect(extractSha256FromTags([['r', `https://media.example/${H}.mp4`]])).toBeNull();
  });

  it('is null when no tag names a hash', () => {
    expect(extractSha256FromTags([])).toBeNull();
  });
});
