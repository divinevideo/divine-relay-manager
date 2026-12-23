import { describe, it, expect, expectTypeOf } from 'vitest';
import { getGroupTarget, getReportTagId, getReportTarget, getReportTargetIds, getVersionKey, getWrittenReportTarget, reportTargetKey } from './report-target';

const E = 'e'.repeat(64);
const P = 'p'.repeat(64);

describe('getReportTarget', () => {
  it('prefers the first e tag over any p tag', () => {
    expect(getReportTarget({ tags: [['p', P], ['e', E]] })).toEqual({ type: 'event', value: E });
  });

  it('falls back to the first p tag when there is no e tag', () => {
    expect(getReportTarget({ tags: [['p', P], ['p', 'x'.repeat(64)]] })).toEqual({ type: 'pubkey', value: P });
  });

  it('is null when the report names neither', () => {
    expect(getReportTarget({ tags: [['x', 'abc']] })).toBeNull();
  });

  it('keeps a valueless e tag as an event target', () => {
    // An e tag with no valid id still makes a post report, so it stays queued.
    expect(getReportTarget({ tags: [['e'], ['p', P]] })).toEqual({ type: 'event', value: undefined });
  });

  it('lowercases a 64-character hex value, so a report written in uppercase names the same target', () => {
    const id = 'ab'.repeat(32);
    expect(getReportTarget({ tags: [['e', id.toUpperCase()]] })).toEqual({ type: 'event', value: id });
    expect(getReportTarget({ tags: [['p', id.toUpperCase()]] })).toEqual({ type: 'pubkey', value: id });
  });

  it('leaves any other value as written', () => {
    // With no valid id of its type, a report stays visible under its own value.
    expect(getReportTarget({ tags: [['e', 'NOT-HEX']] })).toEqual({ type: 'event', value: 'NOT-HEX' });
    expect(getReportTarget({ tags: [['p', 'AB'.repeat(31)]] })).toEqual({ type: 'pubkey', value: 'AB'.repeat(31) });
  });

  it('treats a relay payload with no tags array as naming nothing', () => {
    expect(getReportTarget({})).toBeNull();
    expect(getReportTarget({ tags: 'nope' })).toBeNull();
  });
});

describe('getReportTarget prefers a valid id within the tag type (#160)', () => {
  const ID = 'ab'.repeat(32);
  const PK = 'cd'.repeat(32);

  it.each([
    ['an empty e tag', [['e'], ['e', ID]]],
    ['an e tag with an empty value', [['e', ''], ['e', ID]]],
    ['an e tag with a non-hex value', [['e', 'NOT-HEX'], ['e', ID]]],
    ['an e tag one character short', [['e', ID.slice(1)], ['e', ID]]],
  ])('names the real post when %s comes before a valid one', (_shape, tags) => {
    expect(getReportTarget({ tags })).toEqual({ type: 'event', value: ID });
  });

  it('lowercases the valid id it picks', () => {
    expect(getReportTarget({ tags: [['e', 'junk'], ['e', ID.toUpperCase()]] }))
      .toEqual({ type: 'event', value: ID });
  });

  it('names the real account when a junk p tag comes before a valid one', () => {
    expect(getReportTarget({ tags: [['p', 'junk'], ['p', PK]] })).toEqual({ type: 'pubkey', value: PK });
  });

  it('keeps a post report a post report when no e tag is valid, even with a valid p tag', () => {
    expect(getReportTarget({ tags: [['e', 'junk'], ['p', PK]] })).toEqual({ type: 'event', value: 'junk' });
  });

  it('falls back to the first tag of the type, as written, when none is valid', () => {
    expect(getReportTarget({ tags: [['e'], ['e', 'junk']] })).toEqual({ type: 'event', value: undefined });
    expect(getReportTarget({ tags: [['e', 'junk'], ['e']] })).toEqual({ type: 'event', value: 'junk' });
    expect(getReportTarget({ tags: [['p', 'junk'], ['p', 'x'.repeat(64)]] })).toEqual({ type: 'pubkey', value: 'junk' });
  });

  it('agrees with getReportTargetIds on the hostile shapes from #158', () => {
    const shapes: string[][][] = [
      [['e'], ['e', ID]],
      [['e', ''], ['e', ID]],
      [['e'], ['p', PK]],
      [['e'], ['p']],
    ];
    for (const tags of shapes) {
      const target = getReportTarget({ tags });
      const ids = getReportTargetIds({ tags });
      expect(target?.type).toBe('event');
      expect(target?.value).toBe(ids.eventId?.toLowerCase());
    }
  });
});

describe('getReportTagId', () => {
  const ID = 'ab'.repeat(32);

  it('takes the first valid id among the tags of that name, lowercased', () => {
    expect(getReportTagId({ tags: [['e', ID], ['p'], ['p', ID.toUpperCase()]] }, 'p')).toBe(ID);
    expect(getReportTagId({ tags: [['p', ID], ['e', 'junk'], ['e', ID]] }, 'e')).toBe(ID);
  });

  it('falls back to the first tag of that name as written when none is valid', () => {
    expect(getReportTagId({ tags: [['p', 'junk'], ['p']] }, 'p')).toBe('junk');
    expect(getReportTagId({ tags: [['p'], ['p', 'junk']] }, 'p')).toBeUndefined();
  });

  it('declares the undefined a valueless tag gives', () => {
    // Checked by the type-checker (tsconfig.shared.test.json), not at runtime.
    expectTypeOf(getReportTagId).returns.toEqualTypeOf<string | null | undefined>();
  });

  it('is null when the report has no tag of that name', () => {
    expect(getReportTagId({ tags: [['e', ID]] }, 'p')).toBeNull();
    expect(getReportTagId({}, 'e')).toBeNull();
  });
});

describe('getWrittenReportTarget', () => {
  it('picks the same valid tag as getReportTarget, spelled as written', () => {
    const upper = 'AB'.repeat(32);
    expect(getWrittenReportTarget({ tags: [['e'], ['e', upper]] })).toEqual({ type: 'event', value: upper });
  });

  it('keeps the value exactly as the tag spells it, picking the same tag as getReportTarget', () => {
    const upper = 'AB'.repeat(32);
    expect(getWrittenReportTarget({ tags: [['p', P], ['e', upper]] })).toEqual({ type: 'event', value: upper });
    expect(getWrittenReportTarget({ tags: [['p', upper]] })).toEqual({ type: 'pubkey', value: upper });
    expect(getWrittenReportTarget({ tags: [['x', 'abc']] })).toBeNull();
  });
});

describe('reportTargetKey', () => {
  it('joins type and value without normalizing case', () => {
    expect(reportTargetKey({ type: 'pubkey', value: 'AbC' })).toBe('pubkey:AbC');
  });
});

const PK = 'ab'.repeat(32), V1 = 'e1'.repeat(32);
const A = ['a', `30005:${PK.toUpperCase()}:show`];
describe('getGroupTarget', () => {
  it('groups a list report by its canonical address, whatever version e it names', () => {
    expect(getGroupTarget({ tags: [['e', V1], ['p', PK], A] }))
      .toEqual({ type: 'address', value: `30005:${PK}:show` });
  });
  it('groups an address-only report (no e or p) by the address', () => {
    expect(getGroupTarget({ tags: [A] })).toEqual({ type: 'address', value: `30005:${PK}:show` });
  });
  it('falls back to getReportTarget when the a tag names no list', () => {
    expect(getGroupTarget({ tags: [['e', V1], ['a', `34236:${PK}:vid`]] })).toEqual({ type: 'event', value: V1 });
  });
  it('does not throw on non-array tags and still falls back', () => {
    expect(getGroupTarget({ tags: [null, 'x', ['e', V1], A.slice(0, 1)] as unknown })).toEqual({ type: 'event', value: V1 });
  });
  it('is null for a report with no tags array', () => expect(getGroupTarget({})).toBeNull());
});
describe('getVersionKey', () => {
  it('names the version for an address group with an e tag', () => {
    expect(getVersionKey({ tags: [['e', V1.toUpperCase()], A] })).toBe(`event:${V1}`);
  });
  it('is undefined for an address group with only p, and for a plain event report', () => {
    expect(getVersionKey({ tags: [['p', PK], A] })).toBeUndefined();
    expect(getVersionKey({ tags: [['e', V1]] })).toBeUndefined();
  });
});

describe('getReportTargetIds', () => {
  const C = 'c'.repeat(64);
  const D = 'd'.repeat(64);

  it('extracts the first e and p tag values', () => {
    expect(getReportTargetIds({
      tags: [['e', C, 'spam'], ['e', 'f'.repeat(64)], ['p', D, 'spam']],
    })).toEqual({ eventId: C, pubkey: D });
  });

  it('returns undefined fields for missing or valueless tags', () => {
    expect(getReportTargetIds({ tags: [] })).toEqual({ eventId: undefined, pubkey: undefined });
    expect(getReportTargetIds({ tags: [['e'], ['p']] })).toEqual({ eventId: undefined, pubkey: undefined });
  });

  it('skips valueless or junk-valued tags so they do not mask later valid ones', () => {
    expect(getReportTargetIds({ tags: [['e'], ['e', C], ['p'], ['p', D]] }))
      .toEqual({ eventId: C, pubkey: D });
    expect(getReportTargetIds({ tags: [['e', ''], ['e', C], ['p', 'junk'], ['p', D]] }))
      .toEqual({ eventId: C, pubkey: D });
  });

  it('skips a value of 63 or 65 characters, or one with a non-hex character', () => {
    expect(getReportTargetIds({ tags: [['e', C.slice(1)], ['p', D + 'd']] }))
      .toEqual({ eventId: undefined, pubkey: undefined });
    expect(getReportTargetIds({ tags: [['e', 'g' + C.slice(1)], ['p', 'x' + D.slice(1)]] }))
      .toEqual({ eventId: undefined, pubkey: undefined });
  });

  it('accepts an uppercase id and returns it as written, for the display site to lowercase', () => {
    const upper = 'AB'.repeat(32);
    expect(getReportTargetIds({ tags: [['e', upper], ['p', upper]] }))
      .toEqual({ eventId: upper, pubkey: upper });
  });

  it('skips a tag entry that is not an array, rather than throwing', () => {
    // The crash fallback reads this, so it must not crash on the hostile
    // report it is there to show (getWrittenReportTarget has the same guard).
    const tags = [null, 'e', 42, ['e', C], {}, ['p', D]] as unknown as string[][];
    expect(getReportTargetIds({ tags })).toEqual({ eventId: C, pubkey: D });
  });

  it('tolerates non-array tags: the crash fallback must never crash itself', () => {
    expect(getReportTargetIds({ tags: null as unknown as string[][] }))
      .toEqual({ eventId: undefined, pubkey: undefined });
    expect(getReportTargetIds({} as { tags: string[][] }))
      .toEqual({ eventId: undefined, pubkey: undefined });
  });
});
