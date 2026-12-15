// ABOUTME: Records each resolution label (kind 1985, moderation/resolution) in D1's resolution_labels.
// ABOUTME: Later reads take resolution state from this table instead of walking every label on the relay.

import { canonicalHex64 } from '../../shared/hex-id';
import { errorNameOnly } from './error-name';
import type { Nip86Env } from './nip86';
import { walkRelayEvents, type WalkOptions, type WalkRefusals } from './relay-walk';
import { readMeta, runStatements } from './report-index';
import type { PagingOptions } from './reports-needing-attention';
import {
  LABEL_MAX_PAGES,
  LABEL_PAGE_SIZE,
  readResolutionLabelTargets,
  reduceLabelsToTargets,
  resolveLabelSigner,
  SIGNER_UNAVAILABLE,
  type PagedLabelTargets,
  type ResolutionLabelEvent,
} from './resolution-labels';

export interface SignedLabel {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export type ResolutionLabelSource = 'publish' | 'backfill' | 'reconcile';

const NAMESPACE = 'moderation/resolution';
// D1 allows at most 100 bound parameters per statement. 9 columns x 11 rows = 99. Do not raise it.
const ROWS_PER_STATEMENT = 11;

const lower = (value: string): string => canonicalHex64(value) ?? value;

export function isResolutionLabel(event: { kind: number; tags: string[][] }): boolean {
  return event.kind === 1985 && event.tags.some(t => t[0] === 'L' && t[1] === NAMESPACE);
}

// The reconcile walk's filter (authors: [signer], '#L': [NAMESPACE]) applied to
// a raw relay frame, which may be any shape.
function isFromSignerInNamespace(frame: unknown, signer: string): boolean {
  if (!frame || typeof frame !== 'object') return false;
  const { pubkey, tags } = frame as { pubkey?: unknown; tags?: unknown };
  return pubkey === signer && Array.isArray(tags)
    && tags.some(t => Array.isArray(t) && t[0] === 'L' && t[1] === NAMESPACE);
}

// A stored row readLabelTargetsFromIndex cannot use (see isReadableStoredLabel):
// event_json that does not parse, whose tags are not arrays of strings, whose
// created_at is not an integer, or that is not the label the row names (its id,
// its signer's pubkey, kind 1985, a moderation/resolution namespace tag). The
// row's signer_pubkey is the key the read selects by, so comparing against it is
// comparing against the signer.
// CASE, not OR, so no JSON function sees invalid JSON, and none reads a tag
// that is not an array.
const UNREADABLE_STORED_ROW = `CASE WHEN json_valid(resolution_labels.event_json)
  THEN json_type(resolution_labels.event_json, '$.tags') IS NOT 'array'
    OR EXISTS (SELECT 1 FROM json_each(resolution_labels.event_json, '$.tags') WHERE json_each.type <> 'array')
    OR EXISTS (SELECT 1 FROM json_tree(resolution_labels.event_json, '$.tags')
      WHERE json_tree.path LIKE '$.tags[%' AND json_tree.type <> 'text')
    OR json_type(resolution_labels.event_json, '$.created_at') IS NOT 'integer'
    OR json_extract(resolution_labels.event_json, '$.id') IS NOT resolution_labels.label_id
    OR json_extract(resolution_labels.event_json, '$.pubkey') IS NOT resolution_labels.signer_pubkey
    OR json_extract(resolution_labels.event_json, '$.kind') IS NOT 1985
    OR NOT EXISTS (SELECT 1 FROM json_each(resolution_labels.event_json, '$.tags')
      WHERE CASE WHEN json_each.type = 'array'
        THEN json_extract(json_each.value, '$[0]') = 'L' AND json_extract(json_each.value, '$[1]') = '${NAMESPACE}'
        ELSE 0 END)
  ELSE 1 END`;

/**
 * The stored row's label, or null when the reader cannot use it (see
 * isReadableStoredLabel). The one check of a stored row: the index read and
 * the reconcile's check before certifying both use it, so the walk never
 * certifies a copy the read would refuse.
 */
function readStoredLabel(row: { label_id: string; event_json: string }, signerHex: string): ResolutionLabelEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.event_json);
  } catch {
    return null;
  }
  return isReadableStoredLabel(parsed, row.label_id, signerHex) ? parsed as ResolutionLabelEvent : null;
}

/**
 * Whether a parsed stored event is the signer's resolution label its row names,
 * in a shape reduceLabelsToTargets reads. Kept in step with
 * UNREADABLE_STORED_ROW, the reconcile's repair condition. A label failing any
 * check would be dropped by the reducer, so the read counts it as unreadable,
 * never as a quiet gap. Signatures are not verified at read time (cost): each
 * row was verified, or signed by the worker, when it was written.
 */
function isReadableStoredLabel(parsed: unknown, labelId: string, signer: string): boolean {
  // No separate top-level check: null, a number or an array has no tags array,
  // so it fails here like any other malformed event.
  const event = parsed as Record<string, unknown> | null;
  return Array.isArray(event?.tags)
    && event.tags.every(tag => Array.isArray(tag) && tag.every(value => typeof value === 'string'))
    && Number.isInteger(event.created_at)
    && event.id === labelId
    && event.pubkey === signer
    && isResolutionLabel(event as { kind: number; tags: string[][] });
}

/**
 * A label is immutable, so the first write keeps its row (and its source and
 * recorded_at): a later write of the same label changes nothing. The one
 * exception is a stored row the read cannot use, which is replaced by this
 * write's copy, so the reconcile (whose copies are verified relay events)
 * repairs it. One statement per 11 labels. Labels outside moderation/resolution
 * are skipped. target_event and target_pubkey come from the first e and p tag.
 */
export function resolutionLabelStatements(
  db: D1Database,
  labels: readonly SignedLabel[],
  source: ResolutionLabelSource,
  nowSec: number,
): D1PreparedStatement[] {
  return resolutionChunks(labels).map(chunk => upsertStatement(db, chunk, source, nowSec));
}

// The resolution labels among `labels`, in groups of ROWS_PER_STATEMENT.
function resolutionChunks(labels: readonly SignedLabel[]): SignedLabel[][] {
  const resolutions = labels.filter(isResolutionLabel);
  const chunks: SignedLabel[][] = [];
  for (let i = 0; i < resolutions.length; i += ROWS_PER_STATEMENT) {
    chunks.push(resolutions.slice(i, i + ROWS_PER_STATEMENT));
  }
  return chunks;
}

function upsertStatement(
  db: D1Database,
  chunk: readonly SignedLabel[],
  source: ResolutionLabelSource,
  nowSec: number,
): D1PreparedStatement {
  const params: unknown[] = [];
  for (const l of chunk) {
    const targetEvent = l.tags.find(t => t[0] === 'e')?.[1];
    const targetPubkey = l.tags.find(t => t[0] === 'p')?.[1];
    const status = l.tags.find(t => t[0] === 'l' && t[2] === NAMESPACE)?.[1];
    const eventJson = JSON.stringify({
      id: l.id, pubkey: l.pubkey, created_at: l.created_at, kind: l.kind,
      tags: l.tags, content: l.content, sig: l.sig,
    });
    params.push(
      lower(l.id), l.created_at, lower(l.pubkey),
      targetEvent ? lower(targetEvent) : null,
      targetPubkey ? lower(targetPubkey) : null,
      status ?? null, eventJson, source, nowSec,
    );
  }
  const rows = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
  return db.prepare(
    `INSERT INTO resolution_labels
       (label_id, created_at, signer_pubkey, target_event, target_pubkey, status, event_json, source, recorded_at)
     VALUES ${rows}
     ON CONFLICT(label_id) DO UPDATE SET
       created_at = excluded.created_at, signer_pubkey = excluded.signer_pubkey,
       target_event = excluded.target_event, target_pubkey = excluded.target_pubkey,
       status = excluded.status, event_json = excluded.event_json
     WHERE ${UNREADABLE_STORED_ROW}`,
  ).bind(...params);
}

// Statements per D1 batch in writeReconcilePage. Even, so a chunk's count and
// its upsert are never split across two batches.
const RECONCILE_STATEMENTS_PER_BATCH = 50;

/**
 * The reconcile's write of one walk page: the same upserts as
 * resolutionLabelStatements, each preceded by a count of how many of its labels
 * the copy already held. The pair runs in one D1 batch (a transaction), so a
 * concurrent publish-time write cannot land between them, and the walk can tell
 * a label the copy lacked (inserted) from a stored row it replaced (repaired).
 */
async function writeReconcilePage(
  db: D1Database,
  labels: readonly SignedLabel[],
  source: ResolutionLabelSource,
  nowSec: number,
): Promise<{ inserted: number; repaired: number }> {
  const statements: D1PreparedStatement[] = [];
  const distinct: number[] = [];
  for (const chunk of resolutionChunks(labels)) {
    const ids = [...new Set(chunk.map(l => lower(l.id)))];
    distinct.push(ids.length);
    statements.push(
      db.prepare(`SELECT COUNT(*) AS held FROM resolution_labels WHERE label_id IN (${ids.map(() => '?').join(', ')})`)
        .bind(...ids),
      upsertStatement(db, chunk, source, nowSec),
    );
  }
  let inserted = 0;
  let repaired = 0;
  for (let i = 0; i < statements.length; i += RECONCILE_STATEMENTS_PER_BATCH) {
    const results = await db.batch(statements.slice(i, i + RECONCILE_STATEMENTS_PER_BATCH));
    for (let j = 0; j < results.length; j += 2) {
      const held = (results[j].results as Array<{ held: number }>)[0]?.held ?? 0;
      const fresh = distinct[(i + j) / 2] - held;
      inserted += fresh;
      // The upsert changes one row per label inserted or stored row replaced.
      repaired += (results[j + 1].meta?.changes ?? 0) - fresh;
    }
  }
  return { inserted, repaired };
}

// D1 binds at most 100 parameters to a statement.
const IDS_PER_LOOKUP = 100;

/** How many of `labels` (distinct ids) the copy does not hold. One batch. */
async function countMissingLabels(db: D1Database, labels: readonly SignedLabel[]): Promise<number> {
  const ids = [...new Set(labels.filter(isResolutionLabel).map(l => lower(l.id)))];
  if (ids.length === 0) return 0;
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_LOOKUP) {
    const chunk = ids.slice(i, i + IDS_PER_LOOKUP);
    statements.push(
      db.prepare(`SELECT COUNT(*) AS held FROM resolution_labels WHERE label_id IN (${chunk.map(() => '?').join(', ')})`)
        .bind(...chunk),
    );
  }
  const results = await db.batch(statements);
  const held = results.reduce((sum, r) => sum + ((r.results as Array<{ held: number }>)[0]?.held ?? 0), 0);
  return ids.length - held;
}

export async function recordResolutionLabel(db: D1Database, event: SignedLabel, nowSec: number): Promise<void> {
  await runStatements(db, resolutionLabelStatements(db, [event], 'publish', nowSec));
}

export const LABEL_COPY_SHORT =
  'Resolution label copy holds fewer labels than its last complete walk; reads use the relay until the next reconcile';
export const LABEL_COPY_UNREADABLE =
  'Resolution label copy has a row that cannot be read; reads use the relay until the next reconcile';
export const LABEL_COPY_READ_FAILED = 'Resolution label copy could not be read';
export const LABEL_COPY_OTHER_SIGNER =
  'Resolution label copy is now certified for another signing key; reads use the relay';
export const LABEL_COPY_DECERTIFIED =
  'Resolution label copy was decertified during the read; reads use the relay until the next reconcile';

/**
 * Reads the signer's resolution-label targets from this table instead of walking
 * the relay. It reduces the stored event_json with the same reduceLabelsToTargets
 * the relay path uses; it does not reduce the target_event/target_pubkey columns,
 * which are lowercased and first-tag only and would drift from the relay path.
 * Older labels may carry NIP-40 expiration tags. They remain in the copy for
 * the certified count and stop contributing to targets or coverage when the
 * relay stops returning them (labelExpired).
 *
 * Throws SIGNER_UNAVAILABLE for a null signer before any query. A D1 error
 * fails the read as LABEL_COPY_READ_FAILED, logging the error's name only, so
 * no D1 text reaches a response: a label source that cannot be read must fail
 * the request, never read as empty (#221). It does not decertify: a failed read
 * says nothing about what the copy holds.
 *
 * A resolved set read from the copy must never be short: each missing label puts
 * a handled report back in front of moderators. So any doubt about the copy fails
 * the read (the route answers 502) and decertifies the copy, so the next request
 * reads the relay and the next complete reconcile walk repairs and recertifies it:
 *  - fewer rows for this signer than labels_certified_count, the signer's row
 *    count at the last complete walk (rows are never deleted, so it only grows).
 *    Catches a table emptied or recreated. A missing count is a doubt too,
 *    while the certificate is still set (with it gone, see below).
 *  - a row whose event_json does not parse, or is not the label the row names
 *    (isReadableStoredLabel): the row's label would be dropped from the set.
 *
 * It also checks, in the same batch, that the certificate still names this
 * signer. resolveLabelSource checked that earlier in the request, but a walk by
 * a rotated key can land between the two, and the count then describes the
 * other key's rows. That fails the read without decertifying: the copy is whole
 * for the key it names. Likewise a decertify can land between the two (another
 * request's failed copy write, say): it clears the certificate and its count
 * together, so the read fails as decertified, without decertifying again or
 * logging a short copy it did not see.
 *
 * The log lines carry counts only (no ids: relay-manager is public).
 */
export async function readLabelTargetsFromIndex(
  db: D1Database,
  signer: string | null,
): Promise<PagedLabelTargets> {
  if (!signer) throw new Error(SIGNER_UNAVAILABLE);

  // One batch, so the certificate's signer, its count and the rows are read
  // from the same state.
  const signerHex = lower(signer);
  let metaResult: D1Result;
  let rowsResult: D1Result;
  try {
    [metaResult, rowsResult] = await db.batch([
      db.prepare(
        `SELECT key, value FROM report_index_meta WHERE key IN ('labels_certified_at', 'labels_certified_count', 'labels_certified_signer')`,
      ),
      db.prepare('SELECT label_id, event_json FROM resolution_labels WHERE signer_pubkey = ?').bind(signerHex),
    ]);
  } catch (error) {
    console.error('[label-index] reading the copy failed:', errorNameOnly(error));
    throw new Error(LABEL_COPY_READ_FAILED);
  }
  const meta = new Map((metaResult.results as Array<{ key: string; value: number }>).map(r => [r.key, r.value]));
  const results = rowsResult.results as Array<{ label_id: string; event_json: string }>;

  if (meta.get('labels_certified_signer') !== signerFingerprint(signer)) {
    console.error('[label-index] the copy is now certified for another signing key; failing the read');
    throw new Error(LABEL_COPY_OTHER_SIGNER);
  }
  if (typeof meta.get('labels_certified_at') !== 'number') {
    console.error('[label-index] the copy was decertified during the read; failing the read');
    throw new Error(LABEL_COPY_DECERTIFIED);
  }

  const certifiedCount = meta.get('labels_certified_count');

  if (typeof certifiedCount !== 'number' || results.length < certifiedCount) {
    console.error(
      `[label-index] copy holds ${results.length} row(s) for the signer, below its certified count`
      + ` ${typeof certifiedCount === 'number' ? certifiedCount : 'unknown'}; decertifying`,
    );
    await decertifyLabelIndex(db);
    throw new Error(LABEL_COPY_SHORT);
  }

  const events: ResolutionLabelEvent[] = [];
  let unreadable = 0;
  let oldestCovered: number | null = null;
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  for (const row of results) {
    const event = readStoredLabel(row, signerHex);
    if (!event) {
      unreadable++;
      continue;
    }
    if (labelExpired(event, nowSec)) continue;
    if (oldestCovered === null || event.created_at < oldestCovered) oldestCovered = event.created_at;
    events.push(event);
  }
  if (unreadable > 0) {
    console.error(`[label-index] ${unreadable} unreadable row(s) in the copy; decertifying`);
    await decertifyLabelIndex(db);
    throw new Error(LABEL_COPY_UNREADABLE);
  }

  return { targets: reduceLabelsToTargets(events, signerHex), truncated: false, oldestCovered };
}

// Expires a label when the relay stops returning it. Funnelcake's REQ reads
// drop an event by the expiration_at column ClickHouse materializes (migration
// 000022, copied into the relay read models): the value of the FIRST tag named
// expiration, with a value or not, read as an unsigned integer
// (toUInt64OrNull). So a valueless first expiration tag, or a first value that
// is not digits (an optional leading +), never expires there, and never
// expires here. Funnelcake's ingest check reads the first expiration tag that
// has a value instead, but it only refuses a label already expired on arrival.
// This holds for the one-tag filter both label reads send, which funnelcake
// serves from its tag-target read model; a filter with a second tag would read
// events_deduped, which parses the value differently (`+N` never expires there).
// JavaScript's Number parser would also accept spaces and exponents.
function labelExpired(event: ResolutionLabelEvent, nowSec: bigint): boolean {
  const value = event.tags.find(tag => tag[0] === 'expiration')?.[1];
  if (value === undefined || !/^\+?\d+$/.test(value)) return false;
  return BigInt(value) <= nowSec;
}

/**
 * Marks the copy uncertified, so later requests read the relay (resolveLabelSource)
 * until the next complete reconcile walk proves the copy whole and certifies it
 * again. Called when the copy can no longer be trusted to hold every label: a
 * label set read from it would be short, and a short set puts handled reports
 * back in front of moderators.
 *
 * Also stamps labels_doubt_at, in the same batch. A walk already running may be
 * past the label behind the doubt, so runLabelReconcile does not certify when a
 * doubt is stamped at or after its start (see LABEL_DOUBT_MARGIN_SECONDS).
 *
 * Best effort and never throws: its callers are already answering (or failing)
 * for their own reason. A failure is logged with the error name only. Returns
 * whether it took effect, for runLabelReconcile, which must not go on writing
 * to a copy that still reads as whole.
 */
export async function decertifyLabelIndex(db: D1Database): Promise<boolean> {
  try {
    // The count goes with it: it describes the certified copy, and is written
    // again by the walk that recertifies.
    await db.batch([
      db.prepare(`DELETE FROM report_index_meta WHERE key IN ('labels_certified_at', 'labels_certified_count')`),
      // Never moves backwards: a delayed, older stamp must not reopen a window
      // a newer doubt closed (runLabelReconcile compares against the latest).
      db.prepare(
        `INSERT INTO report_index_meta (key, value) VALUES ('labels_doubt_at', ?)
         ON CONFLICT(key) DO UPDATE SET value = MAX(report_index_meta.value, excluded.value)`,
      ).bind(Math.floor(Date.now() / 1000)),
    ]);
    return true;
  } catch (error) {
    console.error('[label-index] decertify failed:', errorNameOnly(error));
    return false;
  }
}

export type LabelSource = 'relay' | 'index';

/**
 * The signer a certificate names, as an integer (report_index_meta values are
 * integers): the first 12 hex digits of the key, 48 bits, which a JS number
 * holds exactly. Case does not matter (parseInt reads either). A fingerprint,
 * not an identity: it only has to tell the worker's own keys apart across a
 * rotation.
 */
export function signerFingerprint(signer: string): number {
  return parseInt(lower(signer).slice(0, 12), 16);
}

/** The read flag (LABEL_INDEX_READS): only the exact string 'true' switches it on. */
export function labelIndexReadsEnabled(flag: string | undefined): boolean {
  return flag === 'true';
}

/**
 * The one place the switches are combined: reads may come from the copy only
 * with BOTH the read flag and the sync switch on. With sync off nothing keeps the
 * copy current (no hourly walk repairs a missed publish-time write), so it cannot
 * stay trusted, whatever the read flag says.
 */
export function labelIndexReadsActive(readsFlag: string | undefined, syncFlag: string | undefined): boolean {
  return labelIndexReadsEnabled(readsFlag) && labelIndexSyncEnabled(syncFlag);
}

/**
 * Picks the label source for one request, once. The index is chosen only with
 * both switches exactly 'true' (labelIndexReadsActive) AND labels_certified_at
 * set (the backfill finished): until then the copy may be missing labels, and a
 * missing label un-hides handled work. With either switch off, D1 is not touched.
 *
 * The certificate must also be fresh: labels_last_ok_at, the last complete
 * walk, within LABEL_FRESHNESS_SECONDS of now. A doubt the worker failed to
 * record (a publish whose copy write and decertify both failed) is repaired by
 * the next complete walk; walks that keep failing, or sync turned off, would
 * otherwise leave an old certificate in use indefinitely. Read in the same
 * statement as the certificate and its signer (readMeta reads every key at once).
 * A meta read error propagates so the route answers 502: a source that cannot be
 * read must not quietly become the other one.
 *
 * The certificate is for one signer: labels_certified_signer holds the
 * fingerprint (signerFingerprint) of the key whose labels the certifying walk
 * copied. A missing or different fingerprint means the copy is not certified for
 * this signer (after a NOSTR_NSEC rotation, until the next complete walk copies
 * the new key's labels), so the request reads the relay. Nothing is decertified:
 * the copy may still be whole for the key it names. That is on top of the
 * existing rule (see resolveLabelSigner) that a rotation needs a re-label: the
 * old key's labels stop counting on either source.
 */
export async function resolveLabelSource(
  db: D1Database | undefined,
  readsFlag: string | undefined,
  syncFlag: string | undefined,
  signer: string | null,
): Promise<LabelSource> {
  if (!labelIndexReadsActive(readsFlag, syncFlag) || !db || !signer) return 'relay';
  const meta = await readMeta(db);
  const nowSec = Math.floor(Date.now() / 1000);
  return typeof meta.labels_certified_at === 'number'
    && meta.labels_certified_signer === signerFingerprint(signer)
    && typeof meta.labels_last_ok_at === 'number'
    && nowSec - meta.labels_last_ok_at <= LABEL_FRESHNESS_SECONDS
    ? 'index'
    : 'relay';
}

/**
 * Reads the resolution-label targets from the chosen source. There is deliberately
 * no fallback between them: a failure of the selected source fails the request,
 * so one request never mixes two sources (and never reads a failed one as empty, #221).
 */
export async function readLabelTargets(
  source: LabelSource,
  db: D1Database | undefined,
  relayUrl: string,
  signer: string | null,
  paging?: PagingOptions,
): Promise<PagedLabelTargets> {
  if (source === 'index') {
    if (!db) throw new Error('Database not configured');
    return readLabelTargetsFromIndex(db, signer);
  }
  return readResolutionLabelTargets(relayUrl, signer, paging);
}

// -- Backfill and hourly reconcile --------------------------------------------

// The reconcile runs off the request path, so a page may take longer than a
// request-path walk allows; a slow page then fails the run (walkRelayEvents never
// retries) and the next hour tries again.
export const LABEL_RECONCILE_PAGE_TIMEOUT_MS = 60000;
export const LABEL_RECONCILE_INTERVAL_SECONDS = 3600;
// How old the last complete walk may be for the copy to be read: two hourly
// runs, so a short copy is used for about two hours at most. One failed run
// still sends reads to the relay for a while: labels_last_ok_at is a run's
// scheduled time, so two runs on, the copy is stale until that run's walk,
// which follows the cron's other jobs, completes. A doubt sends reads to the
// relay at once (decertifyLabelIndex), until a later complete walk certifies
// the copy again.
export const LABEL_FRESHNESS_SECONDS = 2 * LABEL_RECONCILE_INTERVAL_SECONDS;
// A doubt stamped this long before a walk started still stops that walk
// certifying. It covers two lags: doubts and walks run in different isolates,
// whose clocks can differ a little; and the relay may not yet return a label it
// accepted moments before the walk read it (read-after-write lag), so a walk
// starting just after a doubt may still miss the label behind it. Erring early
// only delays certification to the next hour.
export const LABEL_DOUBT_MARGIN_SECONDS = 60;

// True when no doubt (labels_doubt_at) is stamped at or after the bound passed.
const NO_DOUBT_SINCE = `NOT EXISTS (
  SELECT 1 FROM report_index_meta WHERE key = 'labels_doubt_at' AND value >= ?)`;

/**
 * The sync switch (LABEL_INDEX_SYNC): only the exact string 'true' turns the
 * backfill and reconcile on. Separate from the read flag so the copy can fill
 * and certify before any request reads it. The one place the switch is checked.
 */
export function labelIndexSyncEnabled(flag: string | undefined): boolean {
  return flag === 'true';
}

/** The walk the backfill and reconcile make: every resolution label the signer published. */
export function labelReconcileWalkOptions(relayUrl: string, signer: string): WalkOptions {
  return {
    relayUrl,
    filter: { authors: [signer], '#L': [NAMESPACE] },
    kind: 1985,
    pageSize: LABEL_PAGE_SIZE,
    maxPages: LABEL_MAX_PAGES,
    pageTimeoutMs: LABEL_RECONCILE_PAGE_TIMEOUT_MS,
    // No pageByteBudget, deliberately: queryRelay cuts a page at the frame that
    // crosses the budget before any check sees it, and the walk takes that
    // frame's created_at as its next cursor, so a frame outside the filter
    // could skip labels unrefused. A page is bounded by rows (LABEL_PAGE_SIZE),
    // not bytes; see the plan's accepted gaps.
    // The filter's author and namespace, checked again on every frame, so a
    // relay that does not apply them can neither put another key's label in
    // the copy nor steer the walk with one. A matcher also makes each page a
    // strict read: a frame the walk cannot decode fails the page, so an EOSE
    // after it cannot certify a copy that lacks the label it held.
    matches: frame => isFromSignerInNamespace(frame, signer),
  };
}

/**
 * One atomic upsert on labels_last_attempt_at, true only for the run that wins
 * the hour (the claimCleanupRun pattern). Claimed before the run, so a failed
 * run waits for the next hour rather than retrying every five minutes.
 */
export async function claimLabelReconcile(db: D1Database, nowSec: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO report_index_meta (key, value) VALUES ('labels_last_attempt_at', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE report_index_meta.value <= ?`,
    )
    .bind(nowSec, nowSec - LABEL_RECONCILE_INTERVAL_SECONDS)
    .run();
  return result.meta?.changes === 1;
}

export interface LabelReconcileResult {
  complete: boolean;
  seen: number;
  added: number;
  certifiedNow: boolean;
}

export interface LabelReconcileEnv {
  DB: D1Database;
  RELAY_URL: string;
  NOSTR_NSEC: Nip86Env['NOSTR_NSEC'];
}

/**
 * Walks every resolution label the worker's key published and inserts the ones
 * the copy lacks (labels are immutable, so a stored row is kept), and replaces any
 * stored row the read cannot use with the verified relay copy. Before certification
 * this is the backfill (source 'backfill'); after it, the reconcile that repairs
 * labels whose publish-time write failed (source 'reconcile').
 *
 * Only a complete walk proves the copy holds every label, so only a complete walk
 * writes labels_last_ok_at, labels_certified_count and labels_certified_signer,
 * and certifies the copy (labels_certified_at) if it is not yet certified. Even
 * a complete walk writes none of them when the copy was doubted after the walk
 * began (decertifyLabelIndex stamps labels_doubt_at): the walk may have passed
 * the label behind the doubt. It logs doubtedDuringWalk=true, and the next
 * hour's walk certifies. Nor does a walk that rejected any frame (one matching
 * the filter that failed verification, or a duplicate within one page): it logs
 * certifyBlocked=rejected. Nor does one that received any frame outside its
 * filter (another key, or not moderation/resolution): the walker ignores those
 * (WalkOptions.matches), so they cannot steer it, but a relay that does not
 * apply the filter cannot prove the copy whole (certifyBlocked=off_filter).
 * Either kind of frame also decertifies a copy certified for the walking key
 * (decertified=rejected or off_filter), on the page it arrives. Nor, last, does
 * a walk that finds a stored row for its key the reader would refuse
 * (readStoredLabel): it logs unreadableRows and certifyBlocked=unreadable, and
 * decertifies a copy certified for the walking key (decertified=unreadable).
 *
 * A failed or truncated walk keeps the rows its finished pages inserted
 * (harmless: each is a real, signed label) and writes none of them.
 *
 * The walk itself decertifies the copy (stamping a doubt, so it cannot certify
 * either) when the copy was certified for the walking key as it began and a
 * page holds a label the copy lacks: the copy was short while certified
 * (decertified=inserted). It finds those labels before writing the page and
 * decertifies first, so no read sees the copy whole while the insert is in
 * flight. If that decertify fails, the walk stops there, writing nothing more
 * and certifying nothing (decertifyFailed=true): the certificate then goes
 * stale on its own. Replacing an unreadable stored row is a repair, not a
 * missing label, and does not count. It also decertifies when a page's D1 write
 * fails, since that page may have held labels the copy lacks
 * (decertified=write_failed).
 *
 * Rows the relay no longer returns are counted, never deleted: a label the relay
 * lost still records a moderator's decision. The one log line carries counts only,
 * no ids or pubkeys (relay-manager is public).
 */
export async function runLabelReconcile(
  env: LabelReconcileEnv,
  nowSec: number,
  walkOpts?: Partial<WalkOptions>,
): Promise<LabelReconcileResult> {
  const signer = await resolveLabelSigner(env);
  if (!signer) {
    console.error('[label-reconcile] skipped: no worker signing key');
    return { complete: false, seen: 0, added: 0, certifiedNow: false };
  }

  // Before anything is read: a doubt stamped from here on (less the margin)
  // means this walk cannot prove the copy whole.
  const walkStartSec = Math.floor(Date.now() / 1000);
  const doubtBound = walkStartSec - LABEL_DOUBT_MARGIN_SECONDS;
  // Certified for this walk's key, as resolveLabelSource decides it: after a
  // rotation the copy is not certified for the new key, so the walk is its backfill.
  const meta = await readMeta(env.DB);
  const certified = typeof meta.labels_certified_at === 'number'
    && meta.labels_certified_signer === signerFingerprint(signer);
  const source: ResolutionLabelSource = certified ? 'reconcile' : 'backfill';
  let seen = 0;
  let stored = 0;
  let added = 0;
  let repaired = 0;
  let decertified: 'inserted' | 'write_failed' | 'rejected' | 'off_filter' | 'unreadable' | undefined;
  let decertifyFailed = false;
  let rejected = 0;
  let offFilter = 0;
  let complete = false;
  let stopReason: string | undefined;
  let failure: string | undefined;

  // Decertifies, or throws: a copy that still reads as whole must not go on
  // taking writes, so inside the walk a failure stops it.
  const doubt = async (reason: NonNullable<typeof decertified>) => {
    if (await decertifyLabelIndex(env.DB)) {
      decertified = reason;
      return;
    }
    decertifyFailed = true;
    throw new Error('Label copy could not be decertified');
  };
  // A refused frame may stand for a label the copy lacks.
  const doubtRefused = async (refused: WalkRefusals) => {
    if (!certified || decertified) return;
    if (refused.rejected > 0) await doubt('rejected');
    else if (refused.offFilter > 0) await doubt('off_filter');
  };

  try {
    const result = await walkRelayEvents<SignedLabel>(
      { ...labelReconcileWalkOptions(env.RELAY_URL, signer), ...walkOpts },
      async (events, _nextUntil, refused) => {
        seen += events.length;
        const mine = events.filter(e => e.pubkey === signer && isResolutionLabel(e));
        stored += mine.length;
        await doubtRefused(refused);
        let missing = 0;
        let written: { inserted: number; repaired: number };
        try {
          if (certified && !decertified) missing = await countMissingLabels(env.DB, mine);
        } catch (error) {
          if (!decertified) await doubt('write_failed');
          throw error;
        }
        if (missing > 0) await doubt('inserted');
        try {
          written = await writeReconcilePage(env.DB, mine, source, nowSec);
        } catch (error) {
          if (!decertified) await doubt('write_failed');
          throw error;
        }
        added += written.inserted;
        repaired += written.repaired;
        // A backstop: the check above found every label the page lacked, unless
        // a row vanished between the two (no code deletes label rows).
        if (certified && written.inserted > 0 && !decertified) await doubt('inserted');
      },
    );
    complete = result.complete;
    rejected = result.rejected;
    offFilter = result.offFilter ?? 0;
    stopReason = result.stopReason;
    // A last page of refused frames alone reaches no onPage.
    await doubtRefused({ rejected, offFilter });
  } catch (error) {
    failure = errorNameOnly(error);
  }

  let certifiedNow = false;
  let doubtedDuringWalk = false;
  let absent: number | 'unknown' = 'unknown';
  let absentCountFailure: string | undefined;
  const certifyBlocked: 'rejected' | 'off_filter' | undefined = !complete ? undefined
    : rejected > 0 ? 'rejected'
    : offFilter > 0 ? 'off_filter'
    : undefined;
  // Every stored row for this key, through the reader's own check: a row the
  // reader would refuse (one the relay no longer returns, so the walk could not
  // repair it, or one SQLite and JSON.parse read differently, such as two `tags`
  // keys) means the next read fails with 502. Not certifying, or refreshing the
  // count or labels_last_ok_at, ends that 502-then-recertify cycle: the copy
  // stays on the relay path until someone fixes the row.
  let unreadableRows: number | undefined;
  let rowCheck: 'unreadable' | 'row_check_failed' | undefined;
  if (complete && !certifyBlocked) {
    try {
      const { results } = await env.DB
        .prepare('SELECT label_id, event_json FROM resolution_labels WHERE signer_pubkey = ?')
        .bind(lower(signer))
        .all<{ label_id: string; event_json: string }>();
      unreadableRows = (results ?? []).filter(row => !readStoredLabel(row, lower(signer))).length;
      if (unreadableRows > 0) rowCheck = 'unreadable';
    } catch (error) {
      console.error('[label-reconcile] checking the stored rows failed:', errorNameOnly(error));
      rowCheck = 'row_check_failed';
    }
    // A certificate for this key over a row the reader refuses only sends the
    // next indexed read to a 502: clear it now. A failed check proves nothing
    // either way, so it leaves the certificate to go stale.
    if (rowCheck === 'unreadable' && certified && !decertified) {
      if (await decertifyLabelIndex(env.DB)) decertified = 'unreadable';
      else decertifyFailed = true;
    }
  }

  if (complete && !certifyBlocked && !rowCheck) {
    // Every write below holds only if no doubt was stamped since the walk began
    // (NO_DOUBT_SINCE, checked inside the same batch, so a doubt cannot land
    // between the check and the write).
    const [, certify, , , doubt] = await env.DB.batch([
      env.DB
        .prepare(
          `INSERT INTO report_index_meta (key, value) SELECT 'labels_last_ok_at', ? WHERE ${NO_DOUBT_SINCE}
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .bind(nowSec, doubtBound),
      // Set only if unset: certification records when the copy was first proven whole.
      env.DB
        .prepare(
          `INSERT INTO report_index_meta (key, value) SELECT 'labels_certified_at', ? WHERE ${NO_DOUBT_SINCE}
           ON CONFLICT(key) DO NOTHING`,
        )
        .bind(nowSec, doubtBound),
      // The signer's row count now that the copy is proven whole. Every complete
      // walk rewrites it; readLabelTargetsFromIndex fails any read that finds
      // fewer rows. In the same batch, so the count is never newer or older than
      // the certification it goes with. A subquery, not an aggregate over the
      // WHERE, so a doubted walk writes no row at all (not a count of 0).
      env.DB
        .prepare(
          `INSERT INTO report_index_meta (key, value)
             SELECT 'labels_certified_count', (SELECT COUNT(*) FROM resolution_labels WHERE signer_pubkey = ?)
             WHERE ${NO_DOUBT_SINCE}
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .bind(lower(signer), doubtBound),
      // The key whose labels this walk copied: the certificate is for it alone
      // (resolveLabelSource). Rewritten by every complete walk, like the count,
      // so after a rotation the first complete walk moves it to the new key.
      env.DB
        .prepare(
          `INSERT INTO report_index_meta (key, value) SELECT 'labels_certified_signer', ? WHERE ${NO_DOUBT_SINCE}
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .bind(signerFingerprint(signer), doubtBound),
      env.DB
        .prepare(`SELECT 1 AS doubted FROM report_index_meta WHERE key = 'labels_doubt_at' AND value >= ?`)
        .bind(doubtBound),
    ]);
    certifiedNow = certify.meta?.changes === 1;
    doubtedDuringWalk = (doubt.results?.length ?? 0) > 0;
  }
  if (complete) {
    // Every label this walk stored is now in the table, so the signer's rows
    // beyond those are the ones the relay did not return. Only a diagnostic, read
    // after certification is committed: a failed count leaves it unknown and must
    // not turn a certified run into a "Label reconcile failed" log.
    try {
      const row = await env.DB
        .prepare('SELECT COUNT(*) AS n FROM resolution_labels WHERE signer_pubkey = ?')
        .bind(lower(signer))
        .first<{ n: number }>();
      absent = (row?.n ?? 0) - stored;
    } catch (error) {
      absentCountFailure = errorNameOnly(error);
    }
  }

  console.log(
    `[label-reconcile] source=${source} seen=${seen} added=${added} repaired=${repaired} rejected=${rejected} offFilter=${offFilter}`
    + ` complete=${complete} certifiedNow=${certifiedNow} absentFromRelay=${absent}`
    + (stopReason ? ` stopReason=${stopReason}` : '')
    + (failure ? ` failed=${failure}` : '')
    + (absentCountFailure ? ` absentCountFailed=${absentCountFailure}` : '')
    + (unreadableRows ? ` unreadableRows=${unreadableRows}` : '')
    + (doubtedDuringWalk ? ' doubtedDuringWalk=true' : '')
    + (certifyBlocked || rowCheck ? ` certifyBlocked=${certifyBlocked ?? rowCheck}` : '')
    + (decertified ? ` decertified=${decertified}` : '')
    + (decertifyFailed ? ' decertifyFailed=true' : ''),
  );
  return { complete, seen, added, certifiedNow };
}

/**
 * The hourly entry point from scheduled(). Returns null, touching nothing, unless
 * the sync switch is on; then null unless this run wins the hour's claim.
 */
export async function maybeRunLabelReconcile(
  env: LabelReconcileEnv & { LABEL_INDEX_SYNC?: string },
  nowSec: number,
): Promise<LabelReconcileResult | null> {
  if (!labelIndexSyncEnabled(env.LABEL_INDEX_SYNC)) return null;
  if (!(await claimLabelReconcile(env.DB, nowSec))) return null;
  return runLabelReconcile(env, nowSec);
}
