import { describe, it, expect } from 'vitest';
import { getReportedList, LIST_KIND, parseListAddress, listAddressValue, firstValuedD, isVersionOf } from './list-report';

// Full-length 64-char hex pubkey, never truncated.
const AUTHOR = 'a'.repeat(64);

describe('getReportedList', () => {
  it('reads a video list coordinate from the report', () => {
    expect(getReportedList({ tags: [['e', 'e'.repeat(64)], ['a', `30005:${AUTHOR}:faves`]] }))
      .toEqual({ kind: LIST_KIND.videos, pubkey: AUTHOR, d: 'faves' });
  });

  it('reads a people list coordinate from the report', () => {
    expect(getReportedList({ tags: [['a', `30000:${AUTHOR}:crew`]] }))
      .toEqual({ kind: LIST_KIND.people, pubkey: AUTHOR, d: 'crew' });
  });

  it('keeps colons that belong to the d tag', () => {
    expect(getReportedList({ tags: [['a', `30005:${AUTHOR}:a:b:c`]] })?.d).toBe('a:b:c');
  });

  it('ignores a coordinate for a kind that is not a list', () => {
    expect(getReportedList({ tags: [['a', `34236:${AUTHOR}:clip`]] })).toBeNull();
  });

  it('ignores a coordinate whose pubkey is not 64 hex characters', () => {
    expect(getReportedList({ tags: [['a', `30005:${'a'.repeat(63)}:faves`]] })).toBeNull();
    expect(getReportedList({ tags: [['a', `30005:${'g'.repeat(64)}:faves`]] })).toBeNull();
  });

  // A false miss sends a list report to auto-hide, the outcome this module
  // exists to prevent; a false match only costs a moderator a look.
  it('recognizes a coordinate whose pubkey is uppercase hex, as lowercase', () => {
    expect(getReportedList({ tags: [['a', `30005:${'A'.repeat(64)}:faves`]] }))
      .toEqual({ kind: LIST_KIND.videos, pubkey: AUTHOR, d: 'faves' });
  });

  it.each(['3e4', ' 30005', '30005 ', '030005', '0x7535', '+30005', '30005.0', ''])(
    'ignores a kind prefix that is not a plain decimal integer: %j',
    (prefix) => {
      expect(getReportedList({ tags: [['a', `${prefix}:${AUTHOR}:faves`]] })).toBeNull();
    },
  );

  it('ignores a coordinate with no d separator', () => {
    expect(getReportedList({ tags: [['a', `30005:${AUTHOR}`]] })).toBeNull();
  });

  it('ignores a coordinate with no d separator even when its last character could be dropped', () => {
    // Without the missing-separator guard, slice(first + 1, -1) would trim this
    // 65-character pubkey field down to a valid 64-hex pubkey and parse it.
    expect(parseListAddress(`30005:${AUTHOR}a`)).toBeNull();
  });

  it('finds the list coordinate among other a tags', () => {
    expect(getReportedList({
      tags: [['a', `34236:${AUTHOR}:clip`], ['a', `30000:${AUTHOR}:crew`]],
    })?.kind).toBe(LIST_KIND.people);
  });

  it('is null when the report carries no a tag', () => {
    expect(getReportedList({ tags: [['e', 'e'.repeat(64)], ['p', AUTHOR]] })).toBeNull();
  });
});

describe('parseListAddress', () => {
  it('parses a series coordinate and lowercases the pubkey', () => {
    expect(parseListAddress(`30005:${'AB'.repeat(32)}:my:show`))
      .toEqual({ kind: 30005, pubkey: 'ab'.repeat(32), d: 'my:show' });
  });
  it.each(['30001:' + 'a'.repeat(64) + ':x', '3e4:' + 'a'.repeat(64) + ':x', '30005:zz:x', '30005'])(
    'rejects %s', c => expect(parseListAddress(c)).toBeNull());
});

it('listAddressValue round-trips a parsed coordinate', () => {
  const c = `30000:${'c'.repeat(64)}:a/b?c#d %e`;
  expect(listAddressValue(parseListAddress(c)!)).toBe(c);
});

// A relay's coordinate (funnelcake get_d_tag) reads the first d tag that has a
// value, skipping a bare ["d"].
describe('firstValuedD', () => {
  it('reads the first d tag that has a value, raw', () => {
    expect(firstValuedD([['title', 'x'], ['d', ' show '], ['d', 'other']])).toBe(' show ');
  });
  it('skips a d tag with no value', () => {
    expect(firstValuedD([['d'], ['d', 'show']])).toBe('show');
  });
  it('keeps an empty value, which is a value', () => {
    expect(firstValuedD([['d', ''], ['d', 'show']])).toBe('');
  });
  it('is undefined with no valued d tag, or no tags', () => {
    expect(firstValuedD([['d'], ['title', 'x']])).toBeUndefined();
    expect(firstValuedD(undefined)).toBeUndefined();
    expect(firstValuedD([null, 'd', ['d']])).toBeUndefined();
  });
});

describe('isVersionOf', () => {
  const LIST = { kind: LIST_KIND.videos, pubkey: AUTHOR, d: 'show' };
  const ev = (tags: unknown) => ({ kind: 30005, pubkey: AUTHOR, tags });
  it('reads a list whose first d tag has no value by its first valued d', () => {
    expect(isVersionOf(ev([['d'], ['d', 'show']]), LIST)).toBe(true);
  });
  it('rejects a different first valued d, whatever d follows', () => {
    expect(isVersionOf(ev([['d', 'other'], ['d', 'show']]), LIST)).toBe(false);
  });
  it("reads a list with no valued d as d ''", () => {
    expect(isVersionOf(ev([['d']]), { ...LIST, d: '' })).toBe(true);
    expect(isVersionOf(ev([['d']]), LIST)).toBe(false);
  });
});
