// ABOUTME: Which target a kind-1984 report is about, for the worker and the client.
// ABOUTME: One definition, so the worker filters on the same key the queue groups by.
// ABOUTME: getGroupTarget is what reports group by; getReportTarget names one version.

import { canonicalHex64 } from './hex-id';
import { getReportedList, listAddressValue } from './list-report';

// What a report is grouped by: one event, one pubkey, or one list address.
export type ReportTarget = VersionTarget | { type: 'address'; value: string };

// What a report's own e or p tag names: one version of a thing, never an address.
export interface VersionTarget {
  type: 'event' | 'pubkey';
  value: string;
}

// An `e` tag makes it a post report, else a `p` tag an account report, else
// null. Within that type the first tag holding a valid 64-hex id wins, else
// the first tag of the type as written (#160): a malformed report stays
// visible rather than vanishing from the queue, and never changes type.
// The queue (Reports.tsx), the report pane (useReportContext.ts) and the
// worker's index and filter all read it here, so they name the same target.
//
// The tags guard is new and behaviour-neutral for the client, whose relay
// payloads are sanitized to always carry a tags array. The worker reads raw
// relay payloads.
//
// A 64-character hex value is lowercased (#315, #313): decisions, labels and
// bans are now written lowercase, so a report spelling its target in
// uppercase would otherwise never read as handled. Any other value is kept as
// written.
export function getReportTarget(event: { tags?: unknown }): VersionTarget | null {
  const written = getWrittenReportTarget(event);
  if (!written) return null;
  return { type: written.type, value: canonicalHex64(written.value) ?? written.value };
}

// The same target with its value exactly as the report's tag spells it. Only
// for asking what a relay read could have returned: relay tag filters match
// exactly, so a read never fetches a spelling it did not ask for (see
// hexTagFilterValues; a mixed-case tag is never asked for).
export function getWrittenReportTarget(event: { tags?: unknown }): VersionTarget | null {
  for (const [name, type] of [['e', 'event'], ['p', 'pubkey']] as const) {
    const tag = getReportTag(event, name);
    if (tag) return { type, value: tag[1] };
  }
  return null;
}

// A tag the browser keeps: an array of strings only. adminApi's sanitizer drops
// every other tag before the client reads a report, so the worker, which reads
// the raw report, must skip the same tags or the two key it differently.
export function isStringTag(tag: unknown): tag is string[] {
  return Array.isArray(tag) && tag.every(x => typeof x === 'string');
}

// The tag of that name a report is read by: the first holding a valid 64-hex
// id, else the first of that name. Read a tag's other fields (a relay hint)
// from this one, so they describe the same post or account as the target.
export function getReportTag(event: { tags?: unknown }, name: 'e' | 'p'): string[] | undefined {
  const tags: unknown[] = Array.isArray(event.tags) ? event.tags : [];
  const named = tags.filter((t): t is string[] => isStringTag(t) && t[0] === name);
  return named.find(t => canonicalHex64(t[1]) !== null) ?? named[0];
}

// The post (`e`) or account (`p`) a report names, by the same rule as its
// target: for the pane's reported account, its tag fallback and the Events
// list's reported sets, so none of them reads a different tag than the queue.
// Lowercased when a 64-hex id, else as written; undefined when that tag has no
// value; null with no tag of that name.
export function getReportTagId(event: { tags?: unknown }, name: 'e' | 'p'): string | null | undefined {
  const tag = getReportTag(event, name);
  if (!tag) return null;
  return canonicalHex64(tag[1]) ?? tag[1];
}

// A kind-1984 report's target ids: the first e/p tag values that are
// well-formed 64-hex ids (NIP-56). Unlike getReportTarget, which names one
// target and falls back to a malformed value, this returns each valid id: it
// feeds the crash fallback's identifier rows and each queue group's author.
// Tags are reporter-authored, so valueless or junk-valued tags (["e"],
// ["e", ""]) are skipped rather than allowed to mask a later valid tag of the
// same name. Returned ids are validated but not case-normalized: lowercase at
// display sites. A non-null canonicalHex64 is the same check as isHex64.
export function getReportTargetIds(event: { tags: string[][] }): { eventId?: string; pubkey?: string } {
  // Runtime guards despite the type, on the list and on each tag: this feeds
  // the crash fallback, which must never crash itself, and raw payload shapes
  // are normalized elsewhere.
  const tags = Array.isArray(event.tags) ? event.tags : [];
  return {
    eventId: tags.find(t => Array.isArray(t) && t[0] === 'e' && canonicalHex64(t[1]) !== null)?.[1],
    pubkey: tags.find(t => Array.isArray(t) && t[0] === 'p' && canonicalHex64(t[1]) !== null)?.[1],
  };
}

// Cross-resolution hides the whole post group. A missing or conflicting
// author on even one report keeps that group in front of a moderator.
export function agreedReportAuthor(reports: readonly { tags: string[][] }[]): string | undefined {
  let author: string | undefined;
  for (const report of reports) {
    const pubkey = getReportTargetIds(report).pubkey?.toLowerCase();
    if (!pubkey || (author && author !== pubkey)) return undefined;
    author = pubkey;
  }
  return author;
}

// No case normalization: the client's keys are built the same way, and the two
// halves must agree about which key a target has. getReportTarget has already
// lowercased a report's hex id. A stored record (a decision, label, ban or
// auto-hide row) is keyed as stored, because the pane's history and Reopen
// read it exactly: one in another spelling leaves its report in front of a
// person rather than hiding it where Reopen can't reach.
export function reportTargetKey(target: ReportTarget): string {
  return `${target.type}:${target.value}`;
}

// The target a report is grouped by. A report naming a Divine list by its `a`
// tag groups by the list's stable address, whichever version `e` it names;
// every other report groups by getReportTarget. Raw worker payloads may carry
// non-array tags, so they are dropped before getReportedList reads tag[0]; a
// malformed report falls back rather than throwing or vanishing.
export function getGroupTarget(event: { tags?: unknown }): ReportTarget | null {
  const tags: string[][] = Array.isArray(event.tags) ? event.tags.filter(isStringTag) : [];
  const list = getReportedList({ tags });
  if (list) return { type: 'address', value: listAddressValue(list) };
  return getReportTarget(event);
}

// The version a list report names: its e tag, only when the report groups by
// address. A p-only list report and a plain event report name no version.
export function getVersionKey(event: { tags?: unknown }): string | undefined {
  if (getGroupTarget(event)?.type !== 'address') return undefined;
  const version = getReportTarget(event);
  return version?.type === 'event' ? reportTargetKey(version) : undefined;
}
