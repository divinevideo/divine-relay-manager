// ABOUTME: Classifies a kind-1984 report: which category it carries and whether it signals CSAM.
// ABOUTME: Pure and tolerant of malformed tags, so the browser and worker can share one reading.

import { getReportTag } from './report-target';

// Categories where media should be hidden by default for moderator safety.
export const HIGH_PRIORITY_CATEGORIES: readonly string[] = [
  'sexual_minors', 'csam', 'NS-csam',
  'nonconsensual_sexual_content', 'terrorism_extremism', 'credible_threats',
  'NS-underageUser', 'NS-childSafety',
];

// The categories that route a report as CSAM. Deliberately narrower than
// HIGH_PRIORITY_CATEGORIES: NS-childSafety is not in it. Compared ignoring case.
export const CSAM_CATEGORIES: readonly string[] = ['sexual_minors', 'csam', 'NS-csam'];

export interface ReportClassification {
  category: string;
  csamSignal: boolean;
}

const NOS_NAMESPACE = 'social.nos.ontology';

// Older builds put the reason only in the content, as a "Reason: csam" line.
// [ \t] rather than \s: \s also matches newlines, which made the leading \s*
// backtrack quadratically on content made of many blank lines. CRLF still
// matches: with /m, $ also stops before \r, which JS counts as a line end.
const CSAM_REASON_LINE = /^[ \t]*Reason:[ \t]*(csam|sexual_minors)[ \t]*$/im;
// Free text from other apps. A match is either "csam" with no ASCII letter or
// digit on either side, or "child" with no ASCII letter or digit before it,
// then any run of whitespace, hyphens or underscores (or none), then "porn" or
// "sexual abuse". "porn" is anchored on the left only, so "child pornography"
// matches. "sexual" and "abuse" need at least one separator between them, and
// "abuse" no ASCII letter or digit after it. So "is_csam_content",
// "is_child_porn" and "child_sexual_abuse_material" match, and "csamuel",
// "grandchildporn" and "child sexual abuser" do not. The (?:^|[^a-z0-9])
// prefixes stand in for a lookbehind: Safari before 16.4 cannot parse one, and
// this module loads with the app. \s is safe here, unlike in the Reason line
// above, because each run of it follows a literal "child" or "sexual".
const CSAM_FREE_TEXT = /(?:^|[^a-z0-9])csam(?![a-z0-9])|(?:^|[^a-z0-9])child[\s_-]*(?:sexual[\s_-]+abuse(?![a-z0-9])|porn)/i;

function tagList(event: { tags?: unknown }): string[][] {
  return Array.isArray(event.tags)
    ? (event.tags as unknown[]).filter((t): t is string[] => Array.isArray(t))
    : [];
}

function hasValue(t: string[]): boolean {
  return typeof t[1] === 'string' && t[1] !== '';
}

// NIP-01 lets an e or p tag carry a relay URL third, where NIP-56 puts the
// report type. A relay URL there is a hint, not a type.
const RELAY_HINT = /^wss?:\/\//i;

function isReportType(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !RELAY_HINT.test(value);
}

function isCsamValue(value: unknown): boolean {
  return typeof value === 'string'
    && CSAM_CATEGORIES.some(c => c.toLowerCase() === value.toLowerCase());
}

function categoryOf(tags: string[][]): string {
  const report = tags.find(t => t[0] === 'report');
  if (report && hasValue(report)) return report[1];

  // Prefer a high-priority Divine label, so a spam label listed first cannot
  // hide a CSAM label listed second.
  const nos = tags.filter(t => t[0] === 'l' && t[2] === NOS_NAMESPACE && hasValue(t));
  const nosPick = nos.find(t => HIGH_PRIORITY_CATEGORIES.includes(t[1])) ?? nos[0];
  if (nosPick) return nosPick[1];

  const otherLabel = tags.find(t => t[0] === 'l' && t[2] !== NOS_NAMESPACE && hasValue(t));
  if (otherLabel) return otherLabel[1];

  // NIP-56 puts the report type on the target tag. The candidates are the
  // target's tag and the first tag of that name, e then p (#160). A
  // high-priority type on any of them wins, so reading the target's tag never
  // lowers a report below the first-tag reading; else the first type in order.
  const types = (['e', 'p'] as const)
    .flatMap(name => [getReportTag({ tags }, name), tags.find(t => t[0] === name)])
    .map(t => t?.[2])
    .filter(isReportType);
  const type = types.find(t => HIGH_PRIORITY_CATEGORIES.includes(t)) ?? types[0];
  if (type) return type;

  return 'other';
}

// The category from the tags alone, without classifyReport's content scan, for
// callers that need only the category.
export function reportCategory(event: { tags?: unknown }): string {
  return categoryOf(tagList(event));
}

export function classifyReport(event: { tags?: unknown; content?: unknown }): ReportClassification {
  const tags = tagList(event);
  const content = typeof event.content === 'string' ? event.content : '';

  const csamSignal =
    tags.some(t => (t[0] === 'report' || t[0] === 'l') && isCsamValue(t[1]))
    || CSAM_REASON_LINE.test(content)
    || CSAM_FREE_TEXT.test(content);

  return { category: categoryOf(tags), csamSignal };
}

// Precedence: report > nos label > MOD label > e type > p type, taking the
// first Divine label rather than the high-priority one. ReportWatcher gates
// age-review case creation on this function, so the UI and the worker read
// the same value. Its auto-hide category is separate and prefers a CSAM
// category found anywhere in the tags.
// It reads the first e and p tags, not the target's (#160), because
// ReportWatcher gates on it and the worker's automatic readers stay there.
// TODO(#322): move ReportWatcher onto classifyReport
export function ageReviewCategory(event: { tags?: unknown }): string {
  const tags = tagList(event);
  return tags.find(t => t[0] === 'report')?.[1]
    || tags.find(t => t[0] === 'l' && t[2] === NOS_NAMESPACE)?.[1]
    || tags.find(t => t[0] === 'l' && t[2] === 'MOD')?.[1]
    || tags.find(t => t[0] === 'e')?.[2]
    || tags.find(t => t[0] === 'p')?.[2]
    || 'unknown';
}
