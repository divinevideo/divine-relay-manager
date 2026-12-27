import { describe, it, expect } from 'vitest';
import { classifyReport, ageReviewCategory, reportCategory } from './report-classification';

const P = 'b'.repeat(64);
const E = 'c'.repeat(64);

describe('classifyReport', () => {
  it('routes a current Divine profile report', () => {
    expect(classifyReport({
      tags: [
        ['p', P, 'illegal'],
        ['L', 'social.nos.ontology'],
        ['l', 'NS-csam', 'social.nos.ontology'],
        ['t', 'user-report'],
        ['client', 'Divine'],
      ],
      content: '',
    })).toEqual({ category: 'NS-csam', csamSignal: true });
  });

  it('routes an old-build report by its Reason line', () => {
    expect(classifyReport({
      tags: [['e', E, 'illegal'], ['p', P, 'illegal'], ['client', 'diVine']],
      content: 'CONTENT REPORT - NIP-56\nReason: csam\nDetails: x\n',
    })).toEqual({ category: 'illegal', csamSignal: true });
  });

  it('routes a Reason line the free-text terms would miss', () => {
    expect(classifyReport({
      tags: [['e', E, 'illegal']],
      content: 'CONTENT REPORT - NIP-56\nReason: sexual_minors\n',
    }).csamSignal).toBe(true);
  });

  it('keeps a bare illegal report from another app out', () => {
    expect(classifyReport({
      tags: [['e', E, 'illegal'], ['p', P]],
      content: 'bad stuff',
    })).toEqual({ category: 'illegal', csamSignal: false });
  });

  it('routes on free text', () => {
    const tags = [['e', E, 'illegal'], ['p', P]];
    expect(classifyReport({ tags, content: 'this account posts child pornography' }).csamSignal).toBe(true);
    expect(classifyReport({ tags, content: 'Child Sexual Abuse material' }).csamSignal).toBe(true);
  });

  it('does not match csam inside another word', () => {
    expect(classifyReport({ tags: [['e', E, 'illegal']], content: 'csamuel' }).csamSignal).toBe(false);
  });

  it.each([
    'child-porn',
    'childporn',
    'child  porn',
    'child porn',
    'child\nsexual abuse material',
    'Child_Sexual_Abuse',
    'child-sexual-abuse',
    'child_sexual_abuse_material',
    'is_child_porn',
    'x_child_sexual_abuse',
    'suspected_child_porn_ring',
    'suspected_csam',
    'csam_report',
    'is_csam_content',
    'csam-report',
    'type=csam',
  ])('routes free text %j', content => {
    expect(classifyReport({ tags: [['e', E, 'illegal']], content }).csamSignal).toBe(true);
  });

  it.each([
    'csamuel',
    'xcsam',
    '1csam',
    'csam2',
    'children playing',
    'child safety',
    'grandchildporn',
    'child sexual abuser',
    'child sexual abuse2',
    'wildchild sexual abuse',
    '1child porn',
    'child sexualabuse',
  ])('does not route free text %j', content => {
    expect(classifyReport({ tags: [['e', E, 'illegal']], content }).csamSignal).toBe(false);
  });

  // The pattern consumes the character before "child" rather than looking
  // behind, so pin each kind of prefix.
  it('routes a phrase at the start, after punctuation, and after an underscore', () => {
    const routes = (content: string) => classifyReport({ tags: [['e', E, 'illegal']], content }).csamSignal;
    expect(routes('child porn ring')).toBe(true);
    expect(routes('see (child porn)')).toBe(true);
    expect(routes('tag_child porn')).toBe(true);
  });

  it('classifies a long run of whitespace after "child" in linear time', () => {
    const start = performance.now();
    classifyReport({ tags: [['e', E, 'illegal']], content: 'child' + ' '.repeat(40_000) });
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('routes a CSAM label in another namespace', () => {
    expect(classifyReport({ tags: [['p', P], ['l', 'csam', 'MOD']] }).csamSignal).toBe(true);
  });

  it('routes a CSAM report tag value', () => {
    expect(classifyReport({ tags: [['p', P], ['report', 'sexual_minors']] }).csamSignal).toBe(true);
  });

  it('leaves child safety out of routing', () => {
    expect(classifyReport({
      tags: [['p', P], ['l', 'NS-childSafety', 'social.nos.ontology']],
    })).toEqual({ category: 'NS-childSafety', csamSignal: false });
  });

  it('prefers a high-priority Divine label over an earlier one', () => {
    expect(classifyReport({
      tags: [
        ['p', P],
        ['l', 'NS-spam', 'social.nos.ontology'],
        ['l', 'NS-csam', 'social.nos.ontology'],
      ],
    }).category).toBe('NS-csam');
  });

  it('folds case on labels and the Reason line', () => {
    expect(classifyReport({ tags: [['p', P], ['l', 'CSAM', 'MOD']] }).csamSignal).toBe(true);
    expect(classifyReport({ tags: [['p', P]], content: 'Reason: CSAM' }).csamSignal).toBe(true);
  });

  it('reads a Reason line ending in CRLF', () => {
    // sexual_minors, so the free-text terms cannot be what matched.
    expect(classifyReport({
      tags: [['e', E, 'illegal']],
      content: 'CONTENT REPORT - NIP-56\r\nReason: sexual_minors\r\nDetails: x\r\n',
    }).csamSignal).toBe(true);
  });

  it('rejects a Reason line whose value only starts with a CSAM category', () => {
    expect(classifyReport({ tags: [['e', E, 'illegal']], content: 'Reason: sexual_minorsx\n' }).csamSignal).toBe(false);
    expect(classifyReport({ tags: [['e', E, 'illegal']], content: 'Reason: childSafety\n' }).csamSignal).toBe(false);
  });

  it('classifies content made of many newlines in linear time', () => {
    const start = performance.now();
    classifyReport({ tags: [['e', E, 'illegal']], content: '\n'.repeat(100_000) });
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('tolerates malformed input', () => {
    const other = { category: 'other', csamSignal: false };
    expect(classifyReport({ tags: [['l'], ['p']] })).toEqual(other);
    expect(classifyReport({})).toEqual(other);
    expect(classifyReport({ tags: 'nope', content: 42 })).toEqual(other);
    expect(classifyReport({ tags: [null, 'x', ['l', 'NS-spam', 'social.nos.ontology']] }).category).toBe('NS-spam');
  });

  it('lets a report tag beat labels', () => {
    expect(classifyReport({
      tags: [['l', 'NS-spam', 'social.nos.ontology'], ['report', 'harassment'], ['p', P, 'spam']],
    }).category).toBe('harassment');
  });

  it('uses a non-Divine label when no Divine label exists', () => {
    expect(classifyReport({ tags: [['p', P, 'spam'], ['l', 'csam', 'MOD']] }).category).toBe('csam');
  });

  it('skips empty-valued report and label tags', () => {
    expect(classifyReport({
      tags: [['report', ''], ['l', '', 'social.nos.ontology'], ['l', 'x', 'MOD'], ['p', P, 'spam']],
    }).category).toBe('x');
    expect(classifyReport({ tags: [['report', ''], ['l', '', 'social.nos.ontology'], ['p', P, 'spam']] }).category).toBe('spam');
  });

  // Only the first report tag counts, as in age review: an empty one falls
  // back to the labels, not to a later report tag.
  it('lets an empty first report tag fall back to labels', () => {
    const tags = [
      ['report', ''],
      ['report', 'spam'],
      ['L', 'social.nos.ontology'],
      ['l', 'NS-childSafety', 'social.nos.ontology'],
      ['p', P],
    ];
    expect(classifyReport({ tags }).category).toBe('NS-childSafety');
    expect(ageReviewCategory({ tags })).toBe('NS-childSafety');
  });

  it('falls back to the NIP-56 type on a p tag', () => {
    expect(classifyReport({ tags: [['p', P, 'spam']] }).category).toBe('spam');
  });

  it('skips a malformed NIP-56 type that is not a string', () => {
    const tags = [['e', P, 42], ['p', P, 'spam']] as unknown as string[][];
    expect(classifyReport({ tags }).category).toBe('spam');
    const pTags = [['p', P, 42]] as unknown as string[][];
    expect(classifyReport({ tags: pTags }).category).toBe('other');
  });

  it('skips an empty NIP-56 type', () => {
    expect(classifyReport({ tags: [['e', P, ''], ['p', P, 'spam']] }).category).toBe('spam');
    expect(classifyReport({ tags: [['p', P, '']] }).category).toBe('other');
  });

  // NIP-01 puts a relay hint third on an e or p tag, where NIP-56 puts the type.
  it('skips a relay hint where the NIP-56 type goes', () => {
    expect(classifyReport({ tags: [['e', E, 'wss://relay.example.com'], ['p', P]] }).category).toBe('other');
    expect(classifyReport({ tags: [['p', P, 'ws://relay.example.com']] }).category).toBe('other');
    expect(classifyReport({ tags: [['e', E, 'WSS://relay.example.com'], ['p', P, 'spam']] }).category).toBe('spam');
  });
});

describe('reportCategory', () => {
  // The content carries a CSAM signal, which must not change the category.
  it.each([
    { name: 'a relay hint on e', tags: [['e', E, 'wss://relay.example.com'], ['p', P]], category: 'other' },
    { name: 'a relay hint on p', tags: [['p', P, 'ws://relay.example.com']], category: 'other' },
    { name: 'an upper-case relay hint', tags: [['e', E, 'WSS://relay.example.com'], ['p', P, 'spam']], category: 'spam' },
    { name: 'a profanity type', tags: [['e', E, 'profanity'], ['p', P, 'profanity']], category: 'profanity' },
    {
      name: 'an empty first report tag',
      tags: [
        ['report', ''],
        ['report', 'spam'],
        ['L', 'social.nos.ontology'],
        ['l', 'NS-childSafety', 'social.nos.ontology'],
        ['p', P],
      ],
      category: 'NS-childSafety',
    },
  ])('matches classifyReport for $name', ({ tags, category }) => {
    const event = { tags, content: 'CONTENT REPORT - NIP-56\nReason: csam\n' };
    expect(reportCategory(event)).toBe(category);
    expect(classifyReport(event).category).toBe(category);
  });
});

// NIP-56 puts the report type on the target tag, and the target is the first
// tag of its type holding a valid id (#160). A malformed tag before it must not
// hide a high-priority type: the pane gates media on this category.
describe('the report type on the target tag', () => {
  it.each([
    { name: 'a bare e before the target', tags: [['e'], ['e', E, 'sexual_minors'], ['p', P]], category: 'sexual_minors' },
    { name: 'an empty e before the target', tags: [['e', ''], ['e', E, 'sexual_minors'], ['p', P]], category: 'sexual_minors' },
    { name: 'a bare p before the target', tags: [['p'], ['p', P, 'NS-underageUser']], category: 'NS-underageUser' },
    // The target's type wins over a type on a malformed tag before it.
    { name: 'a typed malformed e before the target', tags: [['e', 'junk', 'spam'], ['e', E, 'sexual_minors'], ['p', P]], category: 'sexual_minors' },
    // The first tag of that name is still read when the target's tag has no type.
    { name: 'the type on a malformed first e', tags: [['e', 'junk', 'sexual_minors'], ['e', E]], category: 'sexual_minors' },
    // Reading the target's tag never lowers a report below the first-tag
    // reading: a high-priority type on any candidate tag wins.
    { name: 'a high-priority first e and a spam target', tags: [['e', 'junk', 'sexual_minors'], ['e', E, 'spam'], ['p', P]], category: 'sexual_minors' },
    { name: 'a high-priority first e and a blank target', tags: [['e', 'junk', 'sexual_minors'], ['e', E, '  '], ['p', P]], category: 'sexual_minors' },
    { name: 'a high-priority p and a spam target e', tags: [['e'], ['e', E, 'spam'], ['p', P, 'sexual_minors']], category: 'sexual_minors' },
    // With no high-priority type, the target's type comes before the first tag's.
    { name: 'two ordinary types', tags: [['e', 'junk', 'spam'], ['e', E, 'nudity']], category: 'nudity' },
    // A blank or whitespace-only value is not a type.
    { name: 'a blank target type', tags: [['e', 'junk', 'spam'], ['e', E, '  ']], category: 'spam' },
  ])('reads $category for $name', ({ tags, category }) => {
    expect(reportCategory({ tags })).toBe(category);
    expect(classifyReport({ tags, content: '' }).category).toBe(category);
  });
});

// The category is the candidate with the highest priority tier (high, medium,
// then the rest), keeping the precedence order within a tier (#160). So no
// reporter-supplied label or type outranks a higher-tier one, and no report
// reads lower than any value it carries.
describe('the highest-priority candidate', () => {
  const NOS = 'social.nos.ontology';
  it.each([
    { name: 'a Divine label over a high-priority target', tags: [['e', E, 'sexual_minors'], ['p', P], ['L', NOS], ['l', 'NS-spam', NOS]], category: 'sexual_minors' },
    { name: 'a report tag over a high-priority target', tags: [['report', 'spam'], ['e', E, 'sexual_minors'], ['p', P]], category: 'sexual_minors' },
    { name: 'another label over a high-priority target', tags: [['e', E, 'sexual_minors'], ['p', P], ['L', 'MOD'], ['l', 'spam', 'MOD']], category: 'sexual_minors' },
    { name: 'a medium first e and a spam target', tags: [['e', 'junk', 'doxxing_pii'], ['e', E, 'spam'], ['p', P]], category: 'doxxing_pii' },
    // Every label is ranked, not only the first of each kind.
    { name: 'a high-priority label after another', tags: [['L', 'MOD'], ['l', 'spam', 'MOD'], ['l', 'credible_threats', 'MOD'], ['e', E], ['p', P]], category: 'credible_threats' },
    // Position breaks a tie within a tier, Divine labels before other ones.
    { name: 'two labels in the same tier', tags: [['L', 'MOD'], ['l', 'spam', 'MOD'], ['l', 'nudity', 'MOD'], ['e', E], ['p', P]], category: 'spam' },
    { name: 'a Divine and another label in the same tier', tags: [['l', 'spam', 'MOD'], ['l', 'NS-spam', NOS], ['e', E], ['p', P]], category: 'NS-spam' },
    // Within a tier the precedence order holds: the label still wins.
    { name: 'a label and a type in the same tier', tags: [['e', E, 'nudity'], ['p', P], ['L', NOS], ['l', 'NS-spam', NOS]], category: 'NS-spam' },
  ])('reads $category for $name', ({ tags, category }) => {
    expect(reportCategory({ tags })).toBe(category);
    expect(classifyReport({ tags, content: '' }).category).toBe(category);
  });

  // A blank or whitespace-only value is not a category, in any tag.
  it.each([
    { name: 'report', tags: [['report', '  '], ['e', E, 'spam'], ['p', P]] },
    { name: 'Divine label', tags: [['L', NOS], ['l', '  ', NOS], ['e', E, 'spam'], ['p', P]] },
    { name: 'other label', tags: [['L', 'MOD'], ['l', '  ', 'MOD'], ['e', E, 'spam'], ['p', P]] },
    { name: 'other label before a typed one', tags: [['L', 'MOD'], ['l', '  ', 'MOD'], ['l', 'spam', 'MOD'], ['e', E], ['p', P]] },
  ])('skips a whitespace-only $name value', ({ tags }) => {
    expect(reportCategory({ tags })).toBe('spam');
  });

  // A relay hint in the type slot is not a type, whatever its case or spacing.
  it.each(['WSS://relay.example', ' wss://relay.example', ' WS://relay.example '])('skips the relay hint %j', hint => {
    expect(reportCategory({ tags: [['e', E, hint], ['p', P, 'spam']] })).toBe('spam');
  });
});

describe('ageReviewCategory', () => {
  it('takes the first Divine label, in the worker order', () => {
    expect(ageReviewCategory({
      tags: [
        ['l', 'NS-csam', 'social.nos.ontology'],
        ['l', 'NS-underageUser', 'social.nos.ontology'],
      ],
    })).toBe('NS-csam');
  });

  it('does not prefer a high-priority Divine label the way classifyReport does', () => {
    expect(ageReviewCategory({
      tags: [
        ['l', 'NS-spam', 'social.nos.ontology'],
        ['l', 'NS-csam', 'social.nos.ontology'],
      ],
    })).toBe('NS-spam');
  });

  it('follows the worker precedence step by step', () => {
    const rep = ['report', 'r'];
    const nos = ['l', 'n', 'social.nos.ontology'];
    const mod = ['l', 'm', 'MOD'];
    const e = ['e', E, 'et'];
    const p = ['p', P, 'pt'];
    expect(ageReviewCategory({ tags: [nos, mod, e, p, rep] })).toBe('r');
    expect(ageReviewCategory({ tags: [mod, nos, e, p] })).toBe('n');
    expect(ageReviewCategory({ tags: [e, p, mod] })).toBe('m');
    expect(ageReviewCategory({ tags: [p, e] })).toBe('et');
  });

  it('falls back to the p tag type', () => {
    expect(ageReviewCategory({ tags: [['p', P, 'other']] })).toBe('other');
  });

  it('is unknown when nothing names a category', () => {
    expect(ageReviewCategory({ tags: [] })).toBe('unknown');
  });
});
