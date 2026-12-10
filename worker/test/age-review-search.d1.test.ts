// Real-D1 (Miniflare SQLite) validation for the age-review case search behind
// the queue's search box (#446). It runs on the server because the case list
// is capped (#254), so a filter over the loaded page would miss cases. The
// substring matching and its case-insensitivity are SQLite behaviour,
// which a mock database would not exercise.
import { Miniflare } from 'miniflare';
import { nip19 } from 'nostr-tools';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { ensureSchema } from '../src/db';
import { handleSearchAgeReviewCases } from '../src/age-review';
import { partialEnv } from '../src/test-helpers/partial-env';

let mf: Miniflare;
let DB: D1Database;
let env: Parameters<typeof handleSearchAgeReviewCases>[1];
const cors: Record<string, string> = {};

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
  });
  DB = (await mf.getD1Database('DB')) as unknown as D1Database;
  env = partialEnv<typeof env>({ DB });
});
afterAll(async () => { await mf?.dispose(); });

const PK_A = 'a'.repeat(64);
const PK_B = 'b'.repeat(64);
const PK_C = 'c'.repeat(64);

let seq = 0;
async function insertCase(fields: {
  pubkey?: string;
  state?: string;
  band?: string;
  name?: string | null;
  nip05?: string | null;
  vine?: string | null;
  createdAt?: string;
}) {
  seq += 1;
  await DB.prepare(
    `INSERT INTO age_review_cases (id, pubkey, state, suspected_age_band, deadline_at, clock_paused, version,
       account_name, account_nip05, account_vine_username, created_at)
     VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
  ).bind(
    `c${seq}`,
    fields.pubkey ?? `${seq}`.padStart(64, 'd'),
    fields.state ?? 'open_reported',
    fields.band ?? 'age_13_15',
    new Date(Date.now() + 9 * 864e5).toISOString(),
    fields.name ?? null,
    fields.nip05 ?? null,
    fields.vine ?? null,
    fields.createdAt ?? new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
  ).run();
  return `c${seq}`;
}

beforeEach(async () => {
  await ensureSchema(DB);
  await DB.prepare('DELETE FROM age_review_cases').run();
  seq = 0;
});

type SearchBody = {
  success: boolean;
  cases?: Array<{ id: string }>;
  truncated?: boolean;
  match?: string;
  username_lookup?: string;
  username?: { name: string; pubkey: string; exact: boolean } | null;
  error?: string;
};

const searchUrl = 'https://api.example.com/api/age-review/search';

async function search(q: unknown, searchEnv = env) {
  const res = await handleSearchAgeReviewCases(new Request(searchUrl, {
    method: 'POST',
    body: JSON.stringify({ q }),
  }), searchEnv, cors);
  return { status: res.status, headers: res.headers, body: await res.json() as SearchBody };
}

const ids = (body: SearchBody) => (body.cases ?? []).map(c => c.id).sort();

describe('handleSearchAgeReviewCases: by pubkey', () => {
  it('finds every case for a hex pubkey, closed and denied included', async () => {
    const open = await insertCase({ pubkey: PK_A, state: 'open_reported' });
    const cleared = await insertCase({ pubkey: PK_A, state: 'cleared' });
    const denied = await insertCase({ pubkey: PK_A, state: 'denied_closed' });
    await insertCase({ pubkey: PK_B });

    const { status, body } = await search(PK_A);
    expect(status).toBe(200);
    expect(ids(body)).toEqual([open, cleared, denied].sort());
  });

  it('lowercases an uppercase hex pubkey, since cases are stored lowercase', async () => {
    const id = await insertCase({ pubkey: PK_A });
    expect(ids((await search(PK_A.toUpperCase())).body)).toEqual([id]);
  });

  it('decodes an npub', async () => {
    const id = await insertCase({ pubkey: PK_B });
    await insertCase({ pubkey: PK_A });
    expect(ids((await search(nip19.npubEncode(PK_B))).body)).toEqual([id]);
  });

  it('decodes an uppercase npub link', async () => {
    const id = await insertCase({ pubkey: PK_B });
    expect(ids((await search(`NOSTR:${nip19.npubEncode(PK_B).toUpperCase()}`)).body)).toEqual([id]);
  });

  it('decodes an nprofile', async () => {
    const id = await insertCase({ pubkey: PK_C });
    await insertCase({ pubkey: PK_A });
    expect(ids((await search(nip19.nprofileEncode({ pubkey: PK_C }))).body)).toEqual([id]);
  });

  it('decodes a NIP-21 nostr: npub link', async () => {
    const id = await insertCase({ pubkey: PK_B });
    await insertCase({ pubkey: PK_A });
    expect(ids((await search(`nostr:${nip19.npubEncode(PK_B)}`)).body)).toEqual([id]);
  });

  it('says a pubkey query matched by pubkey, so an empty result is definitive', async () => {
    expect((await search(PK_A)).body.match).toBe('pubkey');
    expect((await search(nip19.npubEncode(PK_A))).body.match).toBe('pubkey');
  });

  it('matches a pubkey exactly, not as a name, so a pubkey query never returns name hits', async () => {
    // A stored name that happens to contain the queried hex must not match:
    // a pubkey query is an exact lookup.
    await insertCase({ pubkey: PK_B, name: `copy of ${PK_A}` });
    expect(ids((await search(PK_A)).body)).toEqual([]);
  });

  it('treats a checksummed npub with a short payload as text', async () => {
    const shortNpub = nip19.npubEncode('ab');
    const id = await insertCase({ name: shortNpub });

    const { body } = await search(shortNpub);

    expect(body.match).toBe('name');
    expect(ids(body)).toEqual([id]);
  });

  it('treats a malformed npub as text, not an error', async () => {
    await insertCase({ pubkey: PK_A, name: 'someone' });
    const { status, body } = await search('npub1notvalid');
    expect(status).toBe(200);
    expect(ids(body)).toEqual([]);
  });
});

describe('handleSearchAgeReviewCases: by stored identity', () => {
  // D1 refuses a LIKE pattern over 50 bytes, but only once it compares one with
  // a saved value, so these need a case that has a saved name.
  it.each([
    ['a mistyped full-length npub', `${nip19.npubEncode(PK_B).slice(0, -1)}!`],
    ['a 63-character hex pubkey', 'a'.repeat(63)],
    ['a long run of characters LIKE treats as wildcards', '_'.repeat(30)],
    ['long non-Latin text', '\u6f22'.repeat(17)],
  ])('searches names for %s instead of failing', async (_label, query) => {
    await insertCase({ name: 'Someone else' });
    const id = await insertCase({ name: `before ${query} after` });
    const { status, body } = await search(query);
    expect(status).toBe(200);
    expect(ids(body)).toEqual([id]);
  });

  it('matches the stored account name, ignoring case', async () => {
    const id = await insertCase({ name: 'Skater Kid' });
    await insertCase({ name: 'someone else' });
    expect(ids((await search('skater')).body)).toEqual([id]);
  });

  it('matches the username inside a stored NIP-05', async () => {
    const id = await insertCase({ nip05: '_@kidskater.example.test' });
    await insertCase({ nip05: '_@other.example.test' });
    expect(ids((await search('kidskater')).body)).toEqual([id]);
  });

  it('matches the stored vine username', async () => {
    const id = await insertCase({ vine: 'oldvineuser' });
    await insertCase({ vine: 'different' });
    expect(ids((await search('OLDVINE')).body)).toEqual([id]);
  });

  it('matches a name saved with composed or decomposed accents, typed either way', async () => {
    // "é" is one code point when composed (NFC, what keyboards type) or "e"
    // plus a combining accent when decomposed (NFD). The match compares code
    // points, so a name saved in one form was missed when typed in the other.
    const decomposed = await insertCase({ name: 'Jose\u0301 Ramirez' });
    const composed = await insertCase({ name: 'Jos\u00e9 Lopez' });
    await insertCase({ name: 'Jose Plain' });
    expect(ids((await search('Jos\u00e9')).body)).toEqual([decomposed, composed].sort());
    expect(ids((await search('Jose\u0301')).body)).toEqual([decomposed, composed].sort());
  });

  it('still matches a saved name exactly as pasted when normalizing would change it', async () => {
    // Some characters are in neither normal form as saved: NFC and NFD both
    // rewrite the Kelvin sign as a plain K. Searching only the two normal forms
    // missed a name that holds one, even when pasted exactly.
    const kelvin = await insertCase({ name: '\u212Aate Smith' });
    await insertCase({ name: 'Someone Else' });
    expect(ids((await search('\u212Aate')).body)).toEqual([kelvin]);
  });

  it('says a text query matched by saved name, which can miss cases', async () => {
    expect((await search('skater')).body.match).toBe('name');
    expect((await search('npub1notvalid')).body.match).toBe('name');
  });

  it('finds closed and denied cases by name', async () => {
    const cleared = await insertCase({ name: 'Findme', state: 'cleared' });
    const denied = await insertCase({ name: 'findme too', state: 'denied_closed' });
    expect(ids((await search('findme')).body)).toEqual([cleared, denied].sort());
  });

  it('treats % in the query as a literal character, not a wildcard', async () => {
    // Unescaped, 'n%e' would match 'plain name' (n...e) as well.
    await insertCase({ name: 'plain name' });
    const id = await insertCase({ name: 'brand n%e' });
    expect(ids((await search('n%e')).body)).toEqual([id]);
  });

  it('treats _ in the query as a literal character, not a wildcard', async () => {
    await insertCase({ name: 'abc' });
    const id = await insertCase({ name: 'a_c' });
    expect(ids((await search('a_c')).body)).toEqual([id]);
  });

  it('treats a backslash in the query as a literal character', async () => {
    await insertCase({ name: 'ab' });
    const id = await insertCase({ name: 'a\\b' });
    expect(ids((await search('a\\b')).body)).toEqual([id]);
  });
});

describe('handleSearchAgeReviewCases: ordering and cap', () => {
  it('lists open cases before closed ones, newest first within each', async () => {
    const oldClosed = await insertCase({ name: 'sam', state: 'cleared', createdAt: '2026-01-01T00:00:00Z' });
    const newClosed = await insertCase({ name: 'sam', state: 'denied_closed', createdAt: '2026-03-01T00:00:00Z' });
    const oldOpen = await insertCase({ name: 'sam', state: 'open_reported', createdAt: '2026-01-02T00:00:00Z' });
    const newOpen = await insertCase({ name: 'sam', state: 'under_moderator_review', createdAt: '2026-02-01T00:00:00Z' });

    const { body } = await search('sam');
    expect(body.cases?.map(c => c.id)).toEqual([newOpen, oldOpen, newClosed, oldClosed]);
  });

  it('returns at most 50 matches and says the list was cut short', async () => {
    for (let i = 0; i < 51; i++) await insertCase({ name: 'common' });
    const { body } = await search('common');
    expect(body.cases).toHaveLength(50);
    expect(body.truncated).toBe(true);
  });

  it('does not report a cut-short list at exactly 50 matches', async () => {
    for (let i = 0; i < 50; i++) await insertCase({ name: 'common' });
    const { body } = await search('common');
    expect(body.cases).toHaveLength(50);
    expect(body.truncated).toBe(false);
  });
});

describe('handleSearchAgeReviewCases: input checks', () => {
  it('refuses a missing query', async () => {
    expect((await search(undefined)).status).toBe(400);
  });

  it('refuses a blank query', async () => {
    expect((await search('   ')).status).toBe(400);
  });

  it('refuses a one-character name query, which would match nearly every case', async () => {
    await insertCase({ name: 'anyone' });
    expect((await search('a')).status).toBe(400);
  });

  it('accepts a two-character name query', async () => {
    const id = await insertCase({ name: 'anyone' });
    const { status, body } = await search('an');
    expect(status).toBe(200);
    expect(ids(body)).toEqual([id]);
  });

  it('trims surrounding whitespace before matching', async () => {
    const id = await insertCase({ pubkey: PK_A, name: 'trimmed' });
    expect(ids((await search(`  ${PK_A}  `)).body)).toEqual([id]);
    expect(ids((await search('  trimmed  ')).body)).toEqual([id]);
  });

  it('rejects malformed JSON and non-string queries', async () => {
    const request = new Request(searchUrl, { method: 'POST', body: 'not JSON' });
    expect((await handleSearchAgeReviewCases(request, env, cors)).status).toBe(400);
    expect((await search(42)).status).toBe(400);
  });

  it('prevents caching the search response', async () => {
    expect((await search('skater')).headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('answers 500 without a database binding', async () => {
    expect((await search('abc', partialEnv<typeof env>({}))).status).toBe(500);
  });
});

// Username lookup (#446, option A): a typed Divine username is resolved through
// the NIP-05 endpoint, reached over the NAME_SERVER service binding, and that
// account's cases are added. The binding is a stub; nothing here leaves the
// machine. The global fetch is a spy that must never be called: a plain fetch
// to the worker's own zone would reach the zone origin, not the name server.
describe('handleSearchAgeReviewCases: username lookup', () => {
  const DOMAIN = 'names.example.test';
  let lookupEnv: typeof env;
  let globalFetch: ReturnType<typeof vi.fn>;
  let bindingFetch: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    globalFetch = vi.fn(() => Promise.reject(new Error('global fetch must not be used')));
    vi.stubGlobal('fetch', globalFetch);
    bindingFetch = vi.fn(() => nostrJson({ names: {} }));
    lookupEnv = partialEnv<typeof env>({ DB, NIP05_DOMAIN: DOMAIN, NAME_SERVER: { fetch: bindingFetch } as unknown as Fetcher });
  });
  afterEach(() => {
    expect(globalFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
    bindingFetch.mockImplementation(impl);
    return bindingFetch;
  }
  const nostrJson = (body: unknown, status = 200) =>
    Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

  function lookup(q: string, searchEnv = lookupEnv) {
    return search(q, searchEnv);
  }

  it('adds the cases of the account that currently holds the username', async () => {
    // No saved name mentions the username: only the lookup can find this case.
    const owned = await insertCase({ pubkey: PK_C, name: 'Unrelated Name', state: 'denied_closed' });
    await insertCase({ pubkey: PK_A, name: 'someone else' });
    const fetchFn = stubFetch(() => nostrJson({ names: { kidskater: PK_C } }));

    const { status, body } = await lookup('kidskater');

    expect(status).toBe(200);
    expect(fetchFn).toHaveBeenCalledWith(
      `https://${DOMAIN}/.well-known/nostr.json?name=kidskater`,
      expect.objectContaining({ signal: expect.any(AbortSignal), redirect: 'manual' }),
    );
    expect(ids(body)).toEqual([owned]);
    expect(body.username_lookup).toBe('found');
    expect(body.username).toEqual({ name: 'kidskater', pubkey: PK_C, exact: true });
  });

  it('merges username and saved-name matches without duplicates, open first', async () => {
    const byName = await insertCase({ pubkey: PK_A, name: 'kidskater fan', state: 'cleared', createdAt: '2026-03-01T00:00:00Z' });
    const byBoth = await insertCase({ pubkey: PK_C, name: 'kidskater', state: 'open_reported', createdAt: '2026-01-01T00:00:00Z' });
    const byUsernameOnly = await insertCase({ pubkey: PK_C, name: 'Unrelated Name', state: 'denied_closed', createdAt: '2026-04-01T00:00:00Z' });
    stubFetch(() => nostrJson({ names: { kidskater: PK_C } }));

    const { body } = await lookup('kidskater');

    expect(body.cases?.map(c => c.id)).toEqual([byBoth, byUsernameOnly, byName]);
  });

  it('keeps the username holder\'s cases when more than 50 other names match', async () => {
    // Merged into the name matches in plain open-first, newest-first order and
    // then cut at 50, the holder's older closed case was pushed out by newer
    // open name matches: the one account the moderator named went missing.
    const owned = await insertCase({ pubkey: PK_C, name: 'Unrelated Name', state: 'denied_closed', createdAt: '2025-01-01T00:00:00Z' });
    // Each inserted later than the one before, so the last is the newest.
    const fans: string[] = [];
    for (let i = 0; i < 51; i++) fans.push(await insertCase({ name: `leo fan ${i}` }));
    stubFetch(() => nostrJson({ names: { leo: PK_C } }));

    const { body } = await lookup('leo');

    expect(body.cases).toHaveLength(50);
    expect(body.truncated).toBe(true);
    // Still listed in the usual order: open first, so the closed case is last.
    expect(body.cases?.at(-1)?.id).toBe(owned);
    // The 49 places left go to the newest name matches; the two oldest drop.
    expect(body.cases?.slice(0, 49).map(c => c.id)).toEqual(fans.slice(2).reverse());
  });

  it('says the merged list was cut short only once its matches pass 50', async () => {
    await insertCase({ pubkey: PK_C, name: 'Unrelated Name', state: 'denied_closed' });
    for (let i = 0; i < 49; i++) await insertCase({ name: `leo fan ${i}` });
    stubFetch(() => nostrJson({ names: { leo: PK_C } }));

    const full = await lookup('leo');
    expect(full.body.cases).toHaveLength(50);
    expect(full.body.truncated).toBe(false);

    await insertCase({ name: 'leo fan 49' });
    const over = await lookup('leo');
    expect(over.body.cases).toHaveLength(50);
    expect(over.body.truncated).toBe(true);
  });

  it('lowercases the query and URL-encodes it', async () => {
    const fetchFn = stubFetch(() => nostrJson({ names: {} }));
    await lookup('Kid.Skater_1');
    expect(fetchFn.mock.calls[0][0]).toBe(`https://${DOMAIN}/.well-known/nostr.json?name=kid.skater_1`);
  });

  it('looks up an internationalized username even without a matching saved name', async () => {
    const owned = await insertCase({ pubkey: PK_C, name: 'Unrelated Name', state: 'denied_closed' });
    const fetchFn = stubFetch(() => nostrJson({ names: { 'café': PK_C } }));

    const { body } = await lookup('Café');

    expect(fetchFn.mock.calls[0][0]).toBe(`https://${DOMAIN}/.well-known/nostr.json?name=caf%C3%A9`);
    expect(ids(body)).toEqual([owned]);
    expect(body.username).toEqual({ name: 'café', pubkey: PK_C, exact: true });
  });

  it('reports a miss and keeps the saved-name results', async () => {
    const id = await insertCase({ name: 'kidskater' });
    stubFetch(() => nostrJson({ names: {} }));

    const { body } = await lookup('kidskater');

    expect(ids(body)).toEqual([id]);
    expect(body.username_lookup).toBe('not_found');
    expect(body.username).toBeNull();
  });

  it('reports a missing username that is also an inherited object property', async () => {
    const id = await insertCase({ name: 'constructor' });

    const { body } = await lookup('constructor');

    expect(ids(body)).toEqual([id]);
    expect(body.username_lookup).toBe('not_found');
  });

  it('falls back to saved names when the lookup is slower than 2 seconds', async () => {
    const id = await insertCase({ name: 'kidskater' });
    // Never answers; only the timeout's abort ends it.
    stubFetch((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    }));

    const started = Date.now();
    const { status, body } = await lookup('kidskater');

    expect(status).toBe(200);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(ids(body)).toEqual([id]);
    expect(body.username_lookup).toBe('unavailable');
  }, 8000);

  it('falls back to saved names when the request throws', async () => {
    const id = await insertCase({ name: 'kidskater' });
    stubFetch(() => Promise.reject(new TypeError('network down')));
    const { status, body } = await lookup('kidskater');
    expect(status).toBe(200);
    expect(ids(body)).toEqual([id]);
    expect(body.username_lookup).toBe('unavailable');
  });

  it.each([
    // A body that would otherwise read as a hit: only the status says no.
    ['a server error', () => nostrJson({ names: { kidskater: PK_C } }, 500)],
    ['a body that is not JSON', () => nostrJson('<html>oops</html>')],
    ['a body without a names object', () => nostrJson({ nope: true })],
    ['names that is not an object', () => nostrJson({ names: 'kidskater' })],
    ['an uppercase pubkey', () => nostrJson({ names: { kidskater: PK_C.toUpperCase() } })],
    ['a pubkey of the wrong length', () => nostrJson({ names: { kidskater: 'c'.repeat(63) } })],
    ['a pubkey that is not a string', () => nostrJson({ names: { kidskater: 42 } })],
    // Redirects are not followed; a 3xx is not an answer.
    ['a redirect', () => Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example.test/' } }))],
  ])('treats %s as unavailable, never as a match', async (_label, respond) => {
    const id = await insertCase({ name: 'kidskater' });
    await insertCase({ pubkey: PK_C, name: 'Unrelated Name' });
    stubFetch(respond);

    const { status, body } = await lookup('kidskater');

    expect(status).toBe(200);
    expect(ids(body)).toEqual([id]);
    expect(body.username_lookup).toBe('unavailable');
    expect(body.username).toBeNull();
  });

  it('skips the lookup when NIP05_DOMAIN is unset', async () => {
    const id = await insertCase({ name: 'kidskater' });
    const fetchFn = stubFetch(() => nostrJson({ names: { kidskater: PK_C } }));

    const { body } = await lookup('kidskater', partialEnv<typeof env>({ DB, NAME_SERVER: { fetch: fetchFn } as unknown as Fetcher }));

    expect(fetchFn).not.toHaveBeenCalled();
    expect(ids(body)).toEqual([id]);
    expect(body.username_lookup).toBe('skipped');
  });

  it('skips the lookup when the name-server binding is absent, and never falls back to a plain fetch', async () => {
    const id = await insertCase({ name: 'kidskater' });

    const { body } = await lookup('kidskater', partialEnv<typeof env>({ DB, NIP05_DOMAIN: DOMAIN }));

    expect(ids(body)).toEqual([id]);
    expect(body.username_lookup).toBe('skipped');
    // afterEach asserts the global fetch was not called.
  });

  it('marks a dotted query as not an exact username match', async () => {
    // The name server keys its answer by the name as queried. Today it refuses
    // dotted names outright, but its dotless fallback would answer for
    // "kid.skater" with the account that holds "kidskater".
    stubFetch(() => nostrJson({ names: { 'kid.skater': PK_C } }));
    const { body } = await lookup('kid.skater');
    expect(body.username).toEqual({ name: 'kid.skater', pubkey: PK_C, exact: false });
  });

  it('does not call a styled or fullwidth spelling the exact username', async () => {
    // The name server folds compatibility letters (styled, fullwidth, ligature)
    // to the plain username through IDNA and keys its answer by the name as
    // queried, so a styled display name pasted from a report comes back held
    // by whoever holds the plain username: another spelling, not that name.
    stubFetch(url => nostrJson({ names: { [new URL(url).searchParams.get('name')!]: PK_C } }));
    for (const spelling of ['𝓴𝓲𝓭𝓼𝓴𝓪𝓽𝓮𝓻', 'ｋｉｄｓｋａｔｅｒ', 'ﬁsh']) {
      const { body } = await lookup(spelling);
      expect(body.username).toEqual({ name: spelling, pubkey: PK_C, exact: false });
    }
  });

  it('does not call a spelling with an invisible character the exact username', async () => {
    // IDNA also drops default-ignorable characters, which NFKC keeps, so a
    // zero-width space or soft hyphen inside the name comes back held by
    // whoever holds the plain username.
    stubFetch(url => nostrJson({ names: { [new URL(url).searchParams.get('name')!]: PK_C } }));
    for (const spelling of ['kid\u200Bskater', 'kid\u00ADskater']) {
      const { body } = await lookup(spelling);
      expect(body.username).toEqual({ name: spelling, pubkey: PK_C, exact: false });
    }
  });

  it('keeps a decomposed accent an exact username match', async () => {
    // "é" typed as "e" plus a combining accent is the same letter, which IDNA
    // composes, not another spelling.
    stubFetch(url => nostrJson({ names: { [new URL(url).searchParams.get('name')!]: PK_C } }));
    const { body } = await lookup('Cafe\u0301');
    expect(body.username).toEqual({ name: 'cafe\u0301', pubkey: PK_C, exact: true });
  });

  it('skips the lookup for a query that is not a valid NIP-05 local part', async () => {
    const fetchFn = stubFetch(() => nostrJson({ names: {} }));
    const { body } = await lookup('kid skater');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(body.username_lookup).toBe('skipped');
  });

  // The lookup puts the query in a URL, which request logs can keep, and a
  // pasted nsec is a private key. Each is 63 characters or fewer, so the
  // username length limit alone would let it through.
  it.each([
    // Not a real key: the bech32 alphabet's first letter, at an nsec's length.
    ['an nsec', `nsec1${'q'.repeat(58)}`],
    ['an uppercase nsec', `NSEC1${'Q'.repeat(58)}`],
    ['a cut-short nsec', 'nsec1qqqq'],
    ['an nsec pasted after other text', `key-nsec1${'q'.repeat(50)}`],
    ['a mistyped npub', `npub1${'q'.repeat(58)}`],
    ['an uppercase cut-short npub', `NPUB1${'Q'.repeat(35)}`],
    ['a cut-short nprofile', `nprofile1${'q'.repeat(50)}`],
    ['63 hex digits', 'a'.repeat(63)],
    ['40 uppercase hex digits', 'A1'.repeat(20)],
  ])('never sends %s to the name server, and still searches saved names', async (_label, query) => {
    const id = await insertCase({ name: `saved ${query}` });
    const { body } = await lookup(query);
    expect(bindingFetch).not.toHaveBeenCalled();
    expect(body.username_lookup).toBe('skipped');
    expect(ids(body)).toEqual([id]);
  });

  it.each([
    ['39 hex digits', 'a'.repeat(39)],
    ['a name that starts like an nsec', 'nsecfan'],
    ['a name with npub1 inside it', 'my-npub1'],
    ['a long name that is not all hex', `${'a'.repeat(40)}z`],
  ])('still looks up %s', async (_label, query) => {
    await lookup(query);
    expect(bindingFetch).toHaveBeenCalledTimes(1);
  });

  it('skips the lookup for a pubkey query', async () => {
    const fetchFn = stubFetch(() => nostrJson({ names: {} }));
    const { body } = await lookup(PK_A);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(body.username_lookup).toBe('skipped');
  });
});
