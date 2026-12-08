// ABOUTME: What a moderator can tell someone they suspend: the reasons, qualifiers and note rules.
// ABOUTME: Must match moderation-service's src/nostr/suspension-message.mjs, which words the message.

// The words are for moderators and the account's history; moderation-service has its own.
export const SUSPENSION_REASONS = {
  harassment_comments: 'harassment in comments',
  harassment_dms: 'harassment in DMs',
  content_guidelines: 'videos that go against our community guidelines',
  other: 'other',
} as const;
export type SuspensionReason = keyof typeof SUSPENSION_REASONS;

export const SUSPENSION_QUALIFIERS = {
  more_serious: 'a more serious violation',
  follows_earlier: 'follows an earlier suspension',
} as const;
export type SuspensionQualifier = keyof typeof SUSPENSION_QUALIFIERS;

/** An absent field means none: no field is ever null, and `note` is never blank. A saved one loses its `note` after a year. */
export interface SuspensionMessage {
  reason: SuspensionReason;
  qualifier?: SuspensionQualifier;
  banWarning?: true;
  /**
   * Sent to the person, and kept in their account history here for a year. moderation-service also
   * keeps the sent message in its conversation history. Never log it or put it in an error.
   */
  note?: string;
}

/** Longest note allowed, in Unicode code points, after cleaning. */
export const SUSPENSION_NOTE_MAX = 500;

// A note longer than this, in UTF-16 units, is refused before it is cleaned, so its size never
// decides how much work cleaning and counting do.
const RAW_NOTE_MAX = SUSPENSION_NOTE_MAX * 4;

// Control characters other than a line break, and characters that are invisible or
// change text direction. U+200C and U+200D stay: Persian spelling and joined emoji need them.
// So do variation selectors (emoji presentation) and U+180E (Mongolian spelling).
const UNSAFE = /(?!\n)\p{Cc}|[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/gu;
// Tag characters are invisible too, except inside a subdivision flag such as England's:
// a black flag, a subdivision code (3 to 7 tag letters or digits), then a cancel tag.
// Those flags are kept and every other tag goes, so no tag run can carry longer hidden text.
const STRAY_TAGS = /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{3,7}\u{E007F})|[\u{E0000}-\u{E007F}]/gu;

// Anything a reader can see. U+2800 is a blank braille cell.
const VISIBLE = /[^\s\p{Default_Ignorable_Code_Point}\u2800]/u;

/** The note as the person will receive it, or null when nothing in it can be seen. */
export function cleanSuspensionNote(raw: string): string | null {
  const note = raw
    // Half an emoji. moderation-service's toWellFormed(), which shared code's ES2020 lacks.
    .replace(/\p{Surrogate}/gu, '\uFFFD')
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(UNSAFE, '')
    .replace(STRAY_TAGS, (_tag, flag?: string) => flag ?? '')
    .split('\n')
    // A line with nothing to see is blank. Joiners stay in lines that show something.
    .map(line => VISIBLE.test(line) ? line : '')
    .join('\n')
    // At most one blank line in a row.
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return note || null;
}

/** How much of SUSPENSION_NOTE_MAX this text uses. Over the limit exactly when the note is refused as too long. */
export function suspensionNoteLength(raw: string): number {
  if (raw.length > RAW_NOTE_MAX) return raw.length;
  return [...(cleanSuspensionNote(raw) ?? '')].length;
}

// typeof first: a lookup would turn ['other'] into 'other'.
function isKeyOf<T extends object>(table: T, value: unknown): value is keyof T & string {
  return typeof value === 'string' && Object.keys(table).includes(value);
}

/** Errors name the field and never repeat what was sent, which may be the note. */
export function checkSuspensionMessage(input: unknown):
  { ok: true; message: SuspensionMessage } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false, error: `suspension.message${error}` } as const);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(' must be an object');
  const { reason, qualifier, banWarning = false, note: rawNote } = input as Record<string, unknown>;

  if (!isKeyOf(SUSPENSION_REASONS, reason)) {
    return fail(`.reason must be one of: ${Object.keys(SUSPENSION_REASONS).join(', ')}`);
  }
  const message: SuspensionMessage = { reason };

  if (qualifier !== undefined && qualifier !== null) {
    if (!isKeyOf(SUSPENSION_QUALIFIERS, qualifier)) {
      return fail(`.qualifier must be one of: ${Object.keys(SUSPENSION_QUALIFIERS).join(', ')}`);
    }
    message.qualifier = qualifier;
  }

  if (typeof banWarning !== 'boolean') return fail('.banWarning must be true or false');
  if (banWarning) message.banWarning = true;

  if (rawNote !== undefined && rawNote !== null) {
    if (typeof rawNote !== 'string') return fail('.note must be text');
    if (suspensionNoteLength(rawNote) > SUSPENSION_NOTE_MAX) return fail(`.note must be at most ${SUSPENSION_NOTE_MAX} characters`);
    const note = cleanSuspensionNote(rawNote);
    if (note !== null) message.note = note;
  }
  if (reason === 'other' && message.note === undefined) return fail('.note is required when the reason is other');

  return { ok: true, message };
}

/** The moderator's choices in plain words for the account's history. Never the note. */
export function describeSuspensionMessage({ reason, qualifier, banWarning }: SuspensionMessage): string {
  return [
    `reason: ${SUSPENSION_REASONS[reason]}`,
    qualifier && SUSPENSION_QUALIFIERS[qualifier],
    banWarning && 'with a ban warning',
  ].filter(Boolean).join('; ');
}
