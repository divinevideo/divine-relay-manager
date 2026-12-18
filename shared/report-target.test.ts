import { describe, it, expect } from 'vitest';
import { getReportTarget, getWrittenReportTarget, reportTargetKey, getGroupTarget, getVersionKey } from './report-target';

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

  it('keeps a valueless e tag as an event target, exactly as the client copies do', () => {
    // Presence-based on purpose: returning null would drop malformed reports
    // from the queue entirely. Changing that is TODO(#160), not this change.
    expect(getReportTarget({ tags: [['e'], ['p', P]] })).toEqual({ type: 'event', value: undefined });
  });

  it('lowercases a 64-character hex value, so a report written in uppercase names the same target', () => {
    const id = 'ab'.repeat(32);
    expect(getReportTarget({ tags: [['e', id.toUpperCase()]] })).toEqual({ type: 'event', value: id });
    expect(getReportTarget({ tags: [['p', id.toUpperCase()]] })).toEqual({ type: 'pubkey', value: id });
  });

  it('leaves any other value as written', () => {
    // A malformed report stays visible under its own value (TODO(#160)).
    expect(getReportTarget({ tags: [['e', 'NOT-HEX']] })).toEqual({ type: 'event', value: 'NOT-HEX' });
    expect(getReportTarget({ tags: [['p', 'AB'.repeat(31)]] })).toEqual({ type: 'pubkey', value: 'AB'.repeat(31) });
  });

  it('treats a relay payload with no tags array as naming nothing', () => {
    expect(getReportTarget({})).toBeNull();
    expect(getReportTarget({ tags: 'nope' })).toBeNull();
  });
});

describe('getWrittenReportTarget', () => {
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
