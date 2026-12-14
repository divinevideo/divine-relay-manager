// ABOUTME: Records each resolution label (kind 1985, moderation/resolution) in D1's resolution_labels.
// ABOUTME: Later reads take resolution state from this table instead of walking every label on the relay.

import { canonicalHex64 } from '../../shared/hex-id';
import { readMeta, runStatements } from './report-index';
import type { PagingOptions } from './reports-needing-attention';
import {
  readResolutionLabelTargets,
  reduceLabelsToTargets,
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
