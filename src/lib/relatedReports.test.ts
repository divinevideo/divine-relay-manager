import { describe, expect, it } from 'vitest';
import type { NostrEvent } from '@nostrify/nostrify';
import { splitRelatedReports } from './relatedReports';
import { getGroupTarget, reportTargetKey } from '../../shared/report-target';

const OWNER = '1'.repeat(64);
const OTHER = '2'.repeat(64);
const V1 = 'a1'.repeat(32);
const V2 = 'a2'.repeat(32);
const V3 = 'a3'.repeat(32);

let n = 0;
const report = (tags: string[][]): NostrEvent => ({
  id: String(++n).padStart(64, 'f'),
  pubkey: OTHER,
  created_at: 100,
  kind: 1984,
  tags,
  content: '',
  sig: '',
});

describe('splitRelatedReports', () => {
  const addressA = `30005:${OWNER}:series-a`;
  const addressB = `30005:${OWNER}:series-b`;

  it("leaves out the open series item's own reports on every version", () => {
    const open = report([['e', V1], ['a', addressA], ['p', OWNER]]);
    const otherVersion = report([['e', V2], ['a', addressA], ['p', OWNER]]);
    const currentKey = reportTargetKey(getGroupTarget(open)!);

    const { eventReports, userReports } = splitRelatedReports([open, otherVersion], OWNER, currentKey);

    expect(eventReports).toEqual([]);
    expect(userReports).toEqual([]);
  });

  it("lists another list's reports under the account's events", () => {
    const own = report([['e', V1], ['a', addressA], ['p', OWNER]]);
    const another = report([['e', V3], ['a', addressB], ['p', OWNER]]);
    const currentKey = reportTargetKey(getGroupTarget(own)!);

    const { eventReports } = splitRelatedReports([own, another], OWNER, currentKey);

    expect(eventReports).toEqual([another]);
  });
});
