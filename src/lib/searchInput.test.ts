// ABOUTME: Pins parseSearchInput's raw-hex branch: which typed values look up an event id.
// ABOUTME: The encoded forms (note, nevent, npub, naddr) are covered in EventsList.test.tsx.

import { describe, expect, it } from 'vitest';
import { parseSearchInput } from './searchInput';

const HEX = 'c'.repeat(60) + 'abcd';

describe('parseSearchInput raw hex', () => {
  it('reads a 64-hex value in either case as an event id, lowercased', () => {
    expect(parseSearchInput(HEX)).toEqual({ type: 'event_id', hex: HEX });
    expect(parseSearchInput(HEX.toUpperCase())).toEqual({ type: 'event_id', hex: HEX });
  });

  it('trims surrounding spaces before checking', () => {
    expect(parseSearchInput(`  ${HEX}  `)).toEqual({ type: 'event_id', hex: HEX });
  });

  it.each([
    ['63 characters', HEX.slice(1)],
    ['65 characters', HEX + 'a'],
    ['a non-hex character', 'g' + HEX.slice(1)],
  ])('treats a value of %s as text', (_shape, value) => {
    expect(parseSearchInput(value)).toEqual({ type: 'text', query: value });
  });
});
