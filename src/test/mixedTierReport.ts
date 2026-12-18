// ABOUTME: One report whose values sit in different priority tiers, shared by the header badge
// ABOUTME: and report-tag card tests so both are checked against the same report (#160).

// A Divine label naming spam, on a post report typed sexual_minors. The
// category is the higher tier, so both surfaces must read CSAM, not Spam.
export const MIXED_TIER_TAGS: string[][] = [
  ['e', 'c'.repeat(64), 'sexual_minors'],
  ['p', 'd'.repeat(64)],
  ['L', 'social.nos.ontology'],
  ['l', 'NS-spam', 'social.nos.ontology'],
];
export const MIXED_TIER_LABEL = 'CSAM';
export const MIXED_TIER_LOWER_LABEL = 'Spam';
