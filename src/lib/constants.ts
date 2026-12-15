import { getEnvironmentByApiUrl } from "@/lib/environments";
import { VIDEO_KINDS } from "@/lib/kindNames";
import { classifyReport, reportCategory } from "../../shared/report-classification";
export {
  AUTO_HIDE_ACTION,
  AUTO_HIDE_ACTIONS,
  AUTO_HIDE_STATE_ACTIONS,
  getLatestAutoHideState,
  type AutoHideAction,
} from "../../shared/autohide";

// ABOUTME: Shared constants for moderation categories and labels
// ABOUTME: DTSP (Digital Trust & Safety Partnership) category mappings

// Typed as a literal so every label is checked to be a string.
const LABELS: Record<string, string> = {
  'sexual_minors': 'CSAM',
  'csam': 'CSAM',
  'NS-csam': 'CSAM',
  // NIP-32 social.nos.ontology labels emitted by divine-mobile and divine-web.
  // Keep both kebab- and camel-case aliases where clients already differ on wire values.
  'NS-spam': 'Spam',
  'NS-harassment': 'Harassment',
  'NS-violence': 'Violence',
  'NS-sexualContent': 'Sexual Content',
  'NS-sexual-content': 'Sexual Content',
  'NS-copyright': 'Copyright',
  'NS-impersonation': 'Impersonation',
  'NS-falseInformation': 'Misinformation',
  'NS-false-information': 'Misinformation',
  'NS-aiGenerated': 'AI Generated',
  'NS-other': 'Other',
  'nonconsensual_sexual_content': 'Non-consensual',
  'credible_threats': 'Threats',
  'doxxing_pii': 'Doxxing/PII',
  'terrorism_extremism': 'Terrorism',
  'malware_scam': 'Malware/Scam',
  'illegal_goods': 'Illegal Goods',
  'hate_harassment': 'Hate/Harassment',
  'self_harm_suicide': 'Self-harm',
  'graphic_violence_gore': 'Violence/Gore',
  'bullying_abuse': 'Bullying',
  'adult_nudity': 'Nudity',
  'explicit_sex': 'Explicit',
  'pornography': 'Pornography',
  'spam': 'Spam',
  'Spam': 'Spam',
  'impersonation': 'Impersonation',
  'Impersonation': 'Impersonation',
  'harassment': 'Harassment',
  'nudity': 'Nudity',
  'illegal': 'Illegal',
  'malware': 'Malware',
  'profanity': 'Profanity',
  'copyright': 'Copyright',
  'aiGenerated': 'AI Generated',
  'ai-generated': 'AI Generated',
  'NS-ai-generated': 'AI Generated',
  'violence': 'Violence',
  'sexual-content': 'Sexual Content',
  'sexualContent': 'Sexual Content',
  'false-info': 'Misinformation',
  'falseInformation': 'Misinformation',
  'other': 'Other',
  'NS-underageUser': 'Under 16',
  'NS-childSafety': 'Child Safety',
};

// A null prototype, so even a raw lookup by a report's category finds only
// these labels, never an inherited object key.
export const CATEGORY_LABELS = Object.setPrototypeOf(LABELS, null) as Record<string, string>;

export const RESOLUTION_STATUSES = ['reviewed', 'dismissed', 'no-action', 'false-positive'] as const;
export type ResolutionStatus = typeof RESOLUTION_STATUSES[number];

// Categories where media should be hidden by default for moderator safety.
// Defined in shared/ so the classifier uses the same list; re-exported so
// existing imports keep working.
export { HIGH_PRIORITY_CATEGORIES } from "../../shared/report-classification";

// The exact report category that opens an age-review case (ReportWatcher gates
// on this same literal). Distinct from HIGH_PRIORITY_CATEGORIES: CSAM /
// child-safety are a separate, non-reversible path, not age review.
export const UNDERAGE_REPORT_CATEGORY = 'NS-underageUser';

// useUserStats' authored-content read is one capped page, not a walk, so a
// count at this limit is a floor and the cards print it as one ("20+ events").
// Here rather than in the hook module so the screens that print the floor do
// not depend on every factory mock of useUserStats remembering a constant.
export const RECENT_AUTHORED_LIMIT = 20;

// useUserStats' cache key, also invalidated by ReportDetail after an action.
// Built in one place: a hand-written copy without the relay URL matched
// nothing, and the card kept a stale count for the hook's staleTime. relayUrl
// is in the key because the QueryClient is a singleton and these events are
// shown as evidence, so a cached read must never cross environments.
export function userStatsQueryKey(relayUrl: string | undefined, pubkey: string | null | undefined) {
  return ['user-stats', relayUrl, pubkey] as const;
}

// Authored-content kinds surfaced on moderation review cards (report detail's
// useUserStats and BannedUserCard). Video kinds per NIP-71: 21/22/34235/34236.
// 1111 (NIP-22 comments) and 6/16 (reposts) matter for moderation because
// comment-spam accounts often have no other content (#156, #159). One shared
// list so consuming surfaces can't drift. TODO(#162): UserProfilePreview
// (Labels page) still carries its own inline list — aligning it also needs
// the shared rendering pieces, tracked there.
// Deliberately excludes kind 1064 (defunct NIP-95 draft, inline base64 file
// bytes): not a current protocol kind, zero events on the Divine relay, and
// Divine puts media on Blossom as URLs — querying it only pulled base64 noise.
export const RECENT_CONTENT_KINDS = [1, 6, 16, ...VIDEO_KINDS, 20, 1063, 1111, 30023] as const;

// Helper to get label with fallback. Only the map's own keys count, so an
// inherited object key comes back unchanged, as plain text. (Object.hasOwn is
// not in the ES2020 lib this app compiles against.)
export function getCategoryLabel(category: string): string {
  return Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, category)
    ? CATEGORY_LABELS[category]
    : category;
}

// Extract category from a report event's tags (see shared/report-classification.ts).
// Tags alone: the queue's filters and sorts call this for every report.
export function getReportCategory(event: { tags: string[][] }): string {
  return reportCategory(event);
}

// True when any report in the set signals CSAM, including old builds that
// filed it as NIP-56 'illegal' and said so only in the content. Display and
// prioritisation only: nothing is written or automated from this.
export function hasCsamSignal(reports: readonly { tags: string[][]; content?: string }[]): boolean {
  return reports.some(r => classifyReport(r).csamSignal);
}

// Divine profile URL base
export const DIVINE_PUBLIC_URL = "https://divine.video";
export const DIVINE_PROFILE_URL = "https://divine.video/profile";
export const NJUMP_PROFILE_URL = "https://njump.me";

// Build a profile URL, preferring divine.video when the user is indexed by Funnelcake
// (i.e., their profile exists on the relay). Falls back to njump.me to avoid empty pages.
export function getProfileUrl(npub: string, isFunnelcakeUser: boolean): string {
  return isFunnelcakeUser
    ? `${DIVINE_PROFILE_URL}/${npub}`
    : `${NJUMP_PROFILE_URL}/${npub}`;
}

// Wording for the badge driven by isFunnelcakeUser. It means Funnelcake returned
// a stored profile for the pubkey, nothing more: the relay is open-write and
// stores outside Nostr accounts' profiles too, so it must not read as "signed up
// with Divine" (#132). Absent is only "the REST lookup returned nothing", which
// is also what a failed or not-yet-indexed lookup looks like. useAuthor then
// falls back to a WebSocket read of our relay plus the profile indexers, so a
// name and avatar shown beside the absent badge may come from another relay.
export const RELAY_PROFILE_BADGE = {
  present: {
    label: 'Profile on relay',
    title: 'Our relay has a profile for this account. Outside Nostr accounts get this too; it does not mean they signed up with Divine.',
  },
  absent: {
    label: 'No relay profile found',
    title: "Our relay's profile lookup returned nothing: none stored, the lookup failed, or not indexed yet. A name shown here may come from another relay.",
  },
} as const;

// What a Keycast account lookup can say about an account (#132). Keycast holds
// accounts that sign in through Divine login; a Divine user who holds their own
// key is not in it, so "no account" must never read as "not a Divine user".
export const ACCOUNT_TYPE_BADGE = {
  divine: {
    label: 'Divine login account',
    // Divine also creates Keycast accounts before anyone has claimed them: archived
    // Vine creators are imported that way, and age review's create-minor-account
    // makes one with a claim link. Keycast's status read doesn't return claim
    // state, so this can't say which kind an account is.
    title: "Keycast has an account for this pubkey, which signs in through Divine login. Divine also creates accounts before anyone claims them (archived Vine creators, and minor accounts set up in age review). This lookup can't tell those apart, so a person may not control this account yet.",
  },
  self_custody: {
    label: 'No Divine login account',
    title: "Keycast has no account for this pubkey. It may be an outside Nostr account, or a Divine user who holds their own key; this can't tell which.",
  },
  unknown: {
    label: 'Account type unavailable',
    title: 'The Keycast account lookup failed, timed out, or could not be made for this pubkey, so the account type is unknown.',
  },
} as const;

// Build a public event URL. Only production routes to divine.video; staging/local
// fall back to njump so moderators never get kicked to production unexpectedly.
export function getPublicEventUrl(encodedRef: string, apiUrl?: string): string {
  const environment = apiUrl ? getEnvironmentByApiUrl(apiUrl) : undefined;
  return environment?.id === 'production'
    ? `${DIVINE_PUBLIC_URL}/${encodedRef}`
    : `${NJUMP_PROFILE_URL}/${encodedRef}`;
}

// Build a reason string for moderation decisions from a category key + optional note
export function buildReasonString(categoryKey: string, note?: string): string {
  const label = getCategoryLabel(categoryKey);
  return note?.trim() ? `${label}: ${note.trim()}` : label;
}

// Nostr event ids, pubkeys, and sha256 hashes are 64 hex chars. NIP-01
// canonical form is lowercase, but user-authored tag values may arrive
// uppercase — accept either and let display sites lowercase for consistency.
// Case-insensitive to match the existing inline checks in UserManagement/
// EventsList; TODO(#160): migrate those inline regexes to this helper.
export function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

// A kind-1984 report's target ids: the first e/p tag values that are
// well-formed 64-hex ids (NIP-56). Tags are reporter-authored, so valueless
// or junk-valued tags (["e"], ["e", ""]) are skipped rather than allowed to
// mask a later valid tag of the same name. Returned ids are validated but
// not case-normalized — lowercase at display sites.
export function getReportTargetIds(event: { tags: string[][] }): { eventId?: string; pubkey?: string } {
  // Runtime guard despite the type: this feeds the crash fallback, which must
  // never crash itself, and raw payload shapes are normalized elsewhere.
  const tags = Array.isArray(event.tags) ? event.tags : [];
  return {
    eventId: tags.find(t => t[0] === 'e' && isHex64(t[1]))?.[1],
    pubkey: tags.find(t => t[0] === 'p' && isHex64(t[1]))?.[1],
  };
}

// Timeout for the D1 resolution state and relay lists that build the reports
// queue's resolution, replacing adminApi's 30s API_TIMEOUT_MS for these reads.
// On a COLD load there is no error to latch onto yet, so every escape hatch the
// queue offers sits behind the loading skeleton: a source that times out at 30s
// and then retries strands the moderator on a bare skeleton for a minute with
// nothing to click. A 30s bound is twice resolution-state's 15s poll interval
// (a D1 read), which would have recovered that read on its own (#221). The two
// relay ban lists poll every minute and recover on that, or on Retry. One-shot
// moderation actions still want the generous default.
//
// Every read of the relay lists through useRelayBanLists uses it too, and
// must: those reads share cache entries with the queue (`banned-pubkeys`,
// `banned-events`), and the timeout applied is whichever observer happens to
// trigger the fetch. Two values here would make the queue's cold-load bound
// depend on which screen fetched last.
export const RESOLUTION_READ_TIMEOUT_MS = 8_000;

// The resolution-label read needs a larger budget because it can make the
// worker walk every page of labels on the relay, whenever the worker does not
// read its own label copy. The relay answers nothing until a page's whole
// query finishes and keeps running it for up to 30s after the worker hangs up,
// so an 8s abort both fails a read that was about to succeed and leaves that
// query running.
//
// 28s sits above the worker's 25s walk deadline (RELAY_WALK_DEADLINE_MS) by a
// 3s margin, so the worker answers first, with data or a clean 502; the margin
// is pinned by relay-read-bounds.test.ts. The read is NOT retried (see
// Reports.tsx): a retry would re-run the whole walk, so the relay is asked once.
// Worst case on a cold load is about 28s of skeleton, then the blocked pane and
// its escape hatches, which key on the settled failure (errorUpdateCount), not
// on this value.
export const RESOLUTION_LABEL_READ_TIMEOUT_MS = 28_000;
