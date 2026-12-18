// ABOUTME: One report whose values sit in different priority tiers, shared by the header badge
// ABOUTME: and report-tag card tests so both are checked against the same report (#160).

// Two other-namespace labels, spam then credible_threats, on an untyped post
// report. The category is the later, higher-tier label, so both surfaces must
// read Threats, not Spam: a reader that ranked only the first label would not.
export const MIXED_TIER_TAGS: string[][] = [
  ['e', 'c'.repeat(64)],
  ['p', 'd'.repeat(64)],
  ['L', 'MOD'],
  ['l', 'spam', 'MOD'],
  ['l', 'credible_threats', 'MOD'],
];
export const MIXED_TIER_LABEL = 'Threats';
export const MIXED_TIER_LOWER_LABEL = 'Spam';
