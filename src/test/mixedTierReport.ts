// ABOUTME: Reports whose values sit in different priority tiers, shared by the header badge
// ABOUTME: and report-tag card tests so both are checked against the same reports (#160).

// Each report's category is its higher-tier value, so both surfaces must show
// `label`, never `lowerLabel`.
export const MIXED_TIER_REPORTS: { name: string; tags: string[][]; label: string; lowerLabel: string }[] = [
  {
    // A high-priority type on the post, against a lower Divine label: a
    // reader that took the label first would say Spam.
    name: 'a high-priority target type and a lower Divine label',
    tags: [
      ['e', 'c'.repeat(64), 'sexual_minors'],
      ['p', 'd'.repeat(64)],
      ['L', 'social.nos.ontology'],
      ['l', 'NS-spam', 'social.nos.ontology'],
    ],
    label: 'CSAM',
    lowerLabel: 'Spam',
  },
  {
    // Two other-namespace labels, spam then credible_threats, on an untyped
    // post: a reader that ranked only the first label would say Spam.
    name: 'a higher label after a lower one',
    tags: [
      ['e', 'c'.repeat(64)],
      ['p', 'd'.repeat(64)],
      ['L', 'MOD'],
      ['l', 'spam', 'MOD'],
      ['l', 'credible_threats', 'MOD'],
    ],
    label: 'Threats',
    lowerLabel: 'Spam',
  },
];
