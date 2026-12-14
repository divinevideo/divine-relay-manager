// ABOUTME: Records each resolution label (kind 1985, moderation/resolution) in D1's resolution_labels.
// ABOUTME: Later reads take resolution state from this table instead of walking every label on the relay.

import { canonicalHex64 } from '../../shared/hex-id';
import { errorNameOnly } from './error-name';
import type { Nip86Env } from './nip86';
import { walkRelayEvents, type WalkOptions } from './relay-walk';
import { metaStatement, readMeta, runStatements, runStatementsCountingChanges } from './report-index';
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

/**
 * INSERT OR IGNORE: a label is immutable, so the first write keeps its source and
 * recorded_at. One statement per 11 labels. Labels outside moderation/resolution are
 * skipped. target_event and target_pubkey come from the first e and p tag.
 */
export function resolutionLabelStatements(
  db: D1Database,
  labels: readonly SignedLabel[],
  source: ResolutionLabelSource,
  nowSec: number,
): D1PreparedStatement[] {
  const resolutions = labels.filter(isResolutionLabel);
  const statements: D1PreparedStatement[] = [];

  for (let i = 0; i < resolutions.length; i += ROWS_PER_STATEMENT) {
    const chunk = resolutions.slice(i, i + ROWS_PER_STATEMENT);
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
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO resolution_labels
         (label_id, created_at, signer_pubkey, target_event, target_pubkey, status, event_json, source, recorded_at)
       VALUES ${rows}`,
    ).bind(...params));
  }
  return statements;
}

export async function recordResolutionLabel(db: D1Database, event: SignedLabel, nowSec: number): Promise<void> {
  await runStatements(db, resolutionLabelStatements(db, [event], 'publish', nowSec));
}

/**
 * Reads the signer's resolution-label targets from this table instead of walking
 * the relay. It reduces the stored event_json with the same reduceLabelsToTargets
 * the relay path uses; it does not reduce the target_event/target_pubkey columns,
 * which are lowercased and first-tag only and would drift from the relay path.
 *
 * Throws SIGNER_UNAVAILABLE for a null signer before any query, and lets a D1
 * error propagate: a label source that cannot be read must fail the request, never
 * read as empty (#221). A row whose event_json does not parse is skipped and
 * counted in one log line (no ids: relay-manager is public). One corrupt row must
 * not block the whole queue, and a skipped label fails toward review (its target
 * reappears) rather than toward hiding.
 */
export async function readLabelTargetsFromIndex(
  db: D1Database,
  signer: string | null,
): Promise<PagedLabelTargets> {
  if (!signer) throw new Error(SIGNER_UNAVAILABLE);

  const { results } = await db
    .prepare('SELECT event_json, created_at FROM resolution_labels WHERE signer_pubkey = ?')
    .bind(lower(signer))
    .all<{ event_json: string; created_at: number }>();

  const events: ResolutionLabelEvent[] = [];
  let skipped = 0;
  // Minimum created_at over every row read, whether or not it parsed.
  let oldestCovered: number | null = null;
  for (const row of results) {
    if (oldestCovered === null || row.created_at < oldestCovered) oldestCovered = row.created_at;
    try {
      const parsed = JSON.parse(row.event_json);
      // reduceLabelsToTargets reads t[0] of every tag and would throw on a malformed
      // one, failing the whole queue; treat such a row as unparseable instead.
      if (parsed === null || typeof parsed !== 'object') throw new Error('not an object');
      if (!Array.isArray(parsed.tags) || !parsed.tags.every(Array.isArray)) throw new Error('malformed tags');
      events.push(parsed as ResolutionLabelEvent);
    } catch {
      skipped++;
    }
  }
  if (skipped > 0) {
    console.error(`resolution_labels: skipped ${skipped} row(s) with unparseable event_json`);
  }

  return { targets: reduceLabelsToTargets(events, signer), truncated: false, oldestCovered };
}

/**
 * Marks the copy uncertified, so later requests read the relay (resolveLabelSource)
 * until the next complete reconcile walk proves the copy whole and certifies it
 * again. Called when the copy can no longer be trusted to hold every label: a
 * label set read from it would be short, and a short set puts handled reports
 * back in front of moderators.
 *
 * Best effort and never throws: its callers are already answering (or failing)
 * for their own reason. A failure is logged with the error name only.
 */
export async function decertifyLabelIndex(db: D1Database): Promise<void> {
  try {
    await db.prepare(`DELETE FROM report_index_meta WHERE key = 'labels_certified_at'`).run();
  } catch (error) {
    console.error('[label-index] decertify failed:', errorNameOnly(error));
  }
}

export type LabelSource = 'relay' | 'index';

/** The one flag predicate: only the exact string 'true' switches the index on. */
export function labelIndexReadsEnabled(flag: string | undefined): boolean {
  return flag === 'true';
}

/**
 * Picks the label source for one request, once. The index is chosen only with the
 * flag exactly 'true' AND labels_certified_at set (the backfill finished): until
 * then the copy may be missing labels, and a missing label un-hides handled work.
 * With the flag off, D1 is not touched. A meta read error propagates so the route
 * answers 502: a source that cannot be read must not quietly become the other one.
 *
 * Signer rotation: labels_certified_at is not tied to a signer (report_index_meta
 * values are integers, so a pubkey cannot be stored beside it). After a NOSTR_NSEC
 * rotation the copy still counts as certified for the new key, though no walk has
 * yet proven it holds that key's labels, until the next hourly reconcile walks
 * them. That is on top of the existing rule (see resolveLabelSigner) that a
 * rotation needs a re-label: the old key's labels stop counting on either source.
 */
export async function resolveLabelSource(
  db: D1Database | undefined,
  flag: string | undefined,
): Promise<LabelSource> {
  if (!labelIndexReadsEnabled(flag) || !db) return 'relay';
  const meta = await readMeta(db);
  return typeof meta.labels_certified_at === 'number' ? 'index' : 'relay';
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
 * the copy lacks (INSERT OR IGNORE: labels are immutable). Before certification
 * this is the backfill (source 'backfill'); after it, the reconcile that repairs
 * labels whose publish-time write failed (source 'reconcile').
 *
 * Only a complete walk proves the copy holds every label, so only a complete walk
 * writes labels_last_ok_at, and certifies the copy (labels_certified_at) if it is
 * not yet certified. A failed or truncated walk keeps the rows its finished pages
 * inserted (harmless: each is a real, signed label) and writes neither.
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

  const certified = typeof (await readMeta(env.DB)).labels_certified_at === 'number';
  const source: ResolutionLabelSource = certified ? 'reconcile' : 'backfill';
  let seen = 0;
  let stored = 0;
  let added = 0;
  let rejected = 0;
  let complete = false;
  let stopReason: string | undefined;
  let failure: string | undefined;

  try {
    const result = await walkRelayEvents<SignedLabel>(
      { ...labelReconcileWalkOptions(env.RELAY_URL, signer), ...walkOpts },
      async (events) => {
        seen += events.length;
        // The relay filter already asks for this author; check it again here, so a
        // relay that ignores `authors` cannot put another key's label in the copy.
        const mine = events.filter(e => e.pubkey === signer && isResolutionLabel(e));
        stored += mine.length;
        added += await runStatementsCountingChanges(env.DB, resolutionLabelStatements(env.DB, mine, source, nowSec));
      },
    );
    complete = result.complete;
    rejected = result.rejected;
    stopReason = result.stopReason;
  } catch (error) {
    failure = errorNameOnly(error);
  }

  let certifiedNow = false;
  let absent: number | 'unknown' = 'unknown';
  let absentCountFailure: string | undefined;
  if (complete) {
    const [, certify] = await env.DB.batch([
      metaStatement(env.DB, 'labels_last_ok_at', nowSec),
      // Set only if unset: certification records when the copy was first proven whole.
      env.DB
        .prepare(`INSERT INTO report_index_meta (key, value) VALUES ('labels_certified_at', ?) ON CONFLICT(key) DO NOTHING`)
        .bind(nowSec),
    ]);
    certifiedNow = certify.meta?.changes === 1;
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
    `[label-reconcile] source=${source} seen=${seen} added=${added} rejected=${rejected} complete=${complete}`
    + ` certifiedNow=${certifiedNow} absentFromRelay=${absent}`
    + (stopReason ? ` stopReason=${stopReason}` : '')
    + (failure ? ` failed=${failure}` : '')
    + (absentCountFailure ? ` absentCountFailed=${absentCountFailure}` : ''),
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
