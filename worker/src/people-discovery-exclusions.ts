// ABOUTME: Service-only, bounded eligibility checks for people recommendations.
// ABOUTME: Returns no case metadata or subject references to discovery callers.
import { getUserStatus } from './keycast-client';
import type { ProtectedMinorEnv } from './protected-minors';

const MAX_KEYS = 24;
const CONCURRENCY = 4;
const KEYCAST_TIMEOUT_MS = 1000;
const TOTAL_TIMEOUT_MS = 7000;
const PUBKEY_RE = /^[0-9a-f]{64}$/;

export class InvalidDiscoveryKeys extends Error {}

export async function discoveryExclusions(
  value: unknown,
  env: ProtectedMinorEnv & { DB: D1Database },
): Promise<{ excluded_pubkeys: string[] }> {
  if (!Array.isArray(value) || value.length > MAX_KEYS ||
    value.some((key) => typeof key !== 'string' || !PUBKEY_RE.test(key))) {
    throw new InvalidDiscoveryKeys('invalid discovery keys');
  }
  const pubkeys = [...new Set(value as string[])];
  if (!pubkeys.length) return { excluded_pubkeys: [] };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('discovery eligibility unavailable'));
    }, TOTAL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readExclusions(pubkeys, env, controller.signal), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}

async function readExclusions(
  pubkeys: string[],
  env: ProtectedMinorEnv & { DB: D1Database },
  signal: AbortSignal,
): Promise<{ excluded_pubkeys: string[] }> {
  const excluded = await registryExclusions(pubkeys, env.DB);
  const remaining = pubkeys.filter((key) => !excluded.has(key));
  if (!remaining.length) return { excluded_pubkeys: pubkeys.filter((key) => excluded.has(key)) };
  // Resolve a Secrets Store binding once, rather than for every candidate.
  const token = typeof env.KEYCAST_SERVICE_TOKEN === 'string'
    ? env.KEYCAST_SERVICE_TOKEN
    : await env.KEYCAST_SERVICE_TOKEN?.get();
  const keycast = { ...env, KEYCAST_SERVICE_TOKEN: token };
  let position = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, remaining.length) }, async () => {
    while (position < remaining.length) {
      signal.throwIfAborted();
      const pubkey = remaining[position++];
      const status = await getUserStatus(pubkey, keycast, {
        timeoutMs: KEYCAST_TIMEOUT_MS,
        requireMinorClassification: true,
        signal,
      });
      if (!status.success && !status.notFound) throw new Error('discovery eligibility unavailable');
      if (status.verified_minor === true) excluded.add(pubkey);
    }
  }));
  // Keycast only projects the registry, and a late clear can unflag an account
  // a newer approval already protects. Re-read the registry after Keycast so an
  // approval that committed during those reads still excludes the key.
  const unexcluded = pubkeys.filter((key) => !excluded.has(key));
  if (unexcluded.length) {
    signal.throwIfAborted();
    for (const key of await registryExclusions(unexcluded, env.DB)) excluded.add(key);
  }
  return { excluded_pubkeys: pubkeys.filter((key) => excluded.has(key)) };
}

async function registryExclusions(pubkeys: string[], db: D1Database): Promise<Set<string>> {
  const slots = pubkeys.map(() => '?').join(',');
  // Historical cases backstop accounts without retained registry history.
  // A recorded registry lifecycle must not be undone by an old case. Ambiguous
  // historical clears are excluded from recommendations, not classified as minors.
  const rows = await db.prepare(`SELECT DISTINCT b.pubkey
    FROM protected_minor_account_bindings b
    JOIN protected_minor_subjects s ON s.subject_id = b.subject_id
    WHERE b.pubkey IN (${slots}) AND b.unbound_at IS NULL AND s.classification_state = 'active'
    UNION
    SELECT DISTINCT c.pubkey FROM age_review_cases c
    WHERE c.pubkey IN (${slots}) AND c.state = 'cleared' AND c.discovery_clearance_recorded = 0
      AND (c.clear_resolution = 'approved_minor' OR c.created_via = 'minor_onboarding'
        OR (c.suspected_age_band = 'age_13_15' AND c.clear_resolution IS NULL))
      AND NOT EXISTS (SELECT 1 FROM protected_minor_account_bindings b WHERE b.pubkey = c.pubkey)`)
    .bind(...pubkeys, ...pubkeys).all<{ pubkey: string }>();
  if (!rows.success) throw new Error('discovery eligibility unavailable');
  return new Set(rows.results.map((row) => row.pubkey));
}
