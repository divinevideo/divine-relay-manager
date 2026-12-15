import { describe, expect, it } from 'vitest';
import {
  checkSuspensionMessage, cleanSuspensionNote, describeSuspensionMessage, SUSPENSION_NOTE_MAX,
  SUSPENSION_QUALIFIERS, SUSPENSION_REASONS, suspensionNoteLength,
} from './suspension-message';

const SECRET = 'private words';
const ok = { reason: 'harassment_dms', note: SECRET };
const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
const ENGLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
const PERSIAN = '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645';

// The same table as moderation-service's src/nostr/suspension-message.test.mjs. Change both together.
const NOTE_VECTORS: [name: string, raw: string, cleaned: string | null][] = [
  ['Windows and old Mac line breaks', 'a\r\nb\rc', 'a\nb\nc'],
  ['five blank lines', 'a\n\n\n\n\n\nb', 'a\n\nb'],
  ['blank lines hidden by invisible characters', 'a\n\u200B\n\u200B\nb', 'a\n\nb'],
  ['blank lines holding only joiners', 'a\n\u200C\n\u200D\nb', 'a\n\nb'],
  ['blank lines holding only spaces or tabs', 'a\n \n\t\n  \nb', 'a\n\nb'],
  ['blank lines holding only non-breaking spaces', 'a\n\u00A0\n\u00A0\nb', 'a\n\nb'],
  ['blank lines holding only blank-looking letters', 'a\n\u2800\n\u3164\n\u00AD\nb', 'a\n\nb'],
  ['blank-looking lines around it', '\u2800\n\u3164 \na\n\u2800\n', 'a'],
  ['an indent after blank lines, kept', 'a\n \n \n  b', 'a\n\n  b'],
  ['other line breaks, as pasted from slides', 'a\vb\fc\u0085d\u2028e\u2029f', 'a\nb\nc\nd\ne\nf'],
  ['spaces and line breaks around it', ' \n a \n ', 'a'],
  ['tabs', 'a\tb', 'a b'],
  ['control characters', 'a\u0000\u0007\u001B\u007F\u0080\u009Fb', 'ab'],
  ['every invisible and direction character',
    'a\u061C\u200B\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2060\u2066\u2067\u2068\u2069\uFEFFb', 'ab'],
  ['invisible operators and other formatting characters', 'a\u2061\u2062\u2063\u2064\u206A\u206B\u206C\u206D\u206E\u206F\uFFF9\uFFFA\uFFFBb', 'ab'],
  ['tag characters outside a flag, keeping the flag', `a\u{E0069}\u{E0067}\u{E007F}b ${ENGLAND} \u{E0001}c\u{1F3F4}`, `ab ${ENGLAND} c\u{1F3F4}`],
  ['two flags back to back, then stray tags', `${ENGLAND}${ENGLAND}\u{E0067}\u{E007F}`, `${ENGLAND}${ENGLAND}`],
  ['a flag with no cancel tag', 'a\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}', 'a\u{1F3F4}'],
  ['a flag-shaped run too long for a subdivision code', 'a\u{1F3F4}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E006D}\u{E0065}\u{E007F}', 'a\u{1F3F4}'],
  ['a flag-shaped run holding a space or capital', 'a\u{1F3F4}\u{E0067}\u{E0020}\u{E0042}\u{E007F}', 'a\u{1F3F4}'],
  ['emoji presentation, a flag and the Mongolian vowel separator, kept', `\u2764\uFE0F ${ENGLAND} \u1828\u180E\u1820`, `\u2764\uFE0F ${ENGLAND} \u1828\u180E\u1820`],
  ['half an emoji', 'a\uD83Db', 'a\uFFFDb'],
  ['joined emoji, a non-joiner and one blank line, kept', `${FAMILY} ${PERSIAN}\n\nb`, `${FAMILY} ${PERSIAN}\n\nb`],
  ['nothing', '', null],
  ['nothing visible', ' \u200B\u200D\n', null],
  ['joiners only', '\u200C\u200D', null],
  ['blank-looking letters only', '\u3164\u2800\u00AD\uFE0F', null],
];

describe('cleanSuspensionNote', () => {
  it.each(NOTE_VECTORS)('%s', (_name, raw, cleaned) => {
    expect(cleanSuspensionNote(raw)).toBe(cleaned);
  });

  // moderation-service cleans what we already cleaned.
  it.each(NOTE_VECTORS)('cleaning twice changes nothing: %s', (_name, _raw, cleaned) => {
    if (cleaned !== null) expect(cleanSuspensionNote(cleaned)).toBe(cleaned);
  });

  it('counts an emoji once, and only what is left after cleaning', () => {
    expect(suspensionNoteLength(' \u{1F600}ab\u200B\r\n')).toBe(3);
    expect(suspensionNoteLength(' \u200B ')).toBe(0);
  });
});

describe('checkSuspensionMessage', () => {
  it('lists exactly the codes moderation-service accepts', () => {
    expect(Object.keys(SUSPENSION_REASONS)).toEqual(['harassment_comments', 'harassment_dms', 'content_guidelines', 'other']);
    expect(Object.keys(SUSPENSION_QUALIFIERS)).toEqual(['more_serious', 'follows_earlier']);
  });

  it('keeps every valid field, with the note cleaned, and nothing else', () => {
    expect(checkSuspensionMessage({ reason: 'other', qualifier: 'more_serious', banWarning: true, note: ' Hello ', extra: 'y' }))
      .toEqual({ ok: true, message: { reason: 'other', qualifier: 'more_serious', banWarning: true, note: 'Hello' } });
  });

  it('leaves out what is absent, null, false or blank', () => {
    const bare = { ok: true, message: { reason: 'harassment_dms' } };
    expect(checkSuspensionMessage({ reason: 'harassment_dms' })).toStrictEqual(bare);
    expect(checkSuspensionMessage({ reason: 'harassment_dms', qualifier: null, banWarning: false, note: null })).toStrictEqual(bare);
    expect(checkSuspensionMessage({ reason: 'harassment_dms', note: ' \n' })).toStrictEqual(bare);
  });

  it('allows 500 characters after cleaning, and not 501', () => {
    expect(SUSPENSION_NOTE_MAX).toBe(500);
    const full = `\u{1F600}${'a'.repeat(499)}`;
    expect(checkSuspensionMessage({ reason: 'other', note: ` ${full}\u200B\r\n` })).toEqual({ ok: true, message: { reason: 'other', note: full } });
    expect(checkSuspensionMessage({ reason: 'other', note: `${full}a` }))
      .toEqual({ ok: false, error: 'suspension.message.note must be at most 500 characters' });
  });

  it('counts lines with nothing visible as blank before applying the limit', () => {
    const start = 'a'.repeat(497);
    const raw = `${start}\n\u200C\n\u200D\nb`;
    expect(checkSuspensionMessage({ reason: 'other', note: raw })).toEqual({ ok: true, message: { reason: 'other', note: `${start}\n\nb` } });
    expect(checkSuspensionMessage({ reason: 'other', note: `${raw}b` }).ok).toBe(false);
  });

  it('refuses a note over four times the limit before cleaning it', () => {
    const padded = (units: number) => `${' '.repeat(units - 1)}a`;
    expect(checkSuspensionMessage({ reason: 'other', note: padded(2000) })).toEqual({ ok: true, message: { reason: 'other', note: 'a' } });
    expect(suspensionNoteLength(padded(2000))).toBe(1);
    const tooLong = { ok: false, error: 'suspension.message.note must be at most 500 characters' };
    expect(checkSuspensionMessage({ reason: 'other', note: padded(2001) })).toEqual(tooLong);
    expect(checkSuspensionMessage({ reason: 'harassment_dms', note: ' '.repeat(2001) })).toEqual(tooLong);
    // The dialog's counter must not show an allowed length for it.
    expect(suspensionNoteLength(padded(2001))).toBeGreaterThan(SUSPENSION_NOTE_MAX);
  });

  it.each([
    ['null', null, 'suspension.message must'],
    ['text', SECRET, 'suspension.message must'],
    ['an array', [ok], 'suspension.message must'],
    ['no reason', { note: SECRET }, 'message.reason'],
    ['an unknown reason', { ...ok, reason: SECRET }, 'message.reason'],
    ['a reason in an array', { ...ok, reason: ['other'] }, 'message.reason'],
    ['reason constructor', { ...ok, reason: 'constructor' }, 'message.reason'],
    ['a reason under __proto__', JSON.parse(`{"__proto__":{"reason":"other"},"note":"${SECRET}"}`), 'message.reason'],
    ['an unknown qualifier', { ...ok, qualifier: SECRET }, 'message.qualifier'],
    ['an empty qualifier', { ...ok, qualifier: '' }, 'message.qualifier'],
    ['a qualifier in an array', { ...ok, qualifier: ['more_serious'] }, 'message.qualifier'],
    ['qualifier constructor', { ...ok, qualifier: 'constructor' }, 'message.qualifier'],
    ['banWarning as text', { ...ok, banWarning: 'true' }, 'message.banWarning'],
    ['banWarning null', { ...ok, banWarning: null }, 'message.banWarning'],
    ['a note that is not text', { ...ok, note: [SECRET] }, 'message.note'],
    ['a note that is too long', { ...ok, note: SECRET.repeat(100) }, 'message.note'],
    ['other with no note', { reason: 'other' }, 'message.note'],
    ['other with a blank note', { reason: 'other', note: ' \n\t\u200B' }, 'message.note'],
  ])('refuses %s, naming the field and never repeating the note', (_name, value, field) => {
    const result = checkSuspensionMessage(value);
    expect(Object.keys(result)).toEqual(['ok', 'error']);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(field) });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

describe('describeSuspensionMessage', () => {
  it('puts the choices in plain words, without the note', () => {
    expect(describeSuspensionMessage({ reason: 'harassment_comments', qualifier: 'follows_earlier', banWarning: true, note: SECRET }))
      .toBe('reason: harassment in comments; follows an earlier suspension; with a ban warning');
    expect(describeSuspensionMessage({ reason: 'other', note: SECRET })).toBe('reason: other');
  });
});
