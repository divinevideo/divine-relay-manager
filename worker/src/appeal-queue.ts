// Appeals are visible in Buzz. All decisions remain in Relay Manager.
import type { SecretStoreSecret } from './nip86';

export interface AppealQueueEnv {
  DB?: D1Database;
  OPS_AGENT_WRITES_ENABLED?: string;
  OPS_DECISION_QUEUE_URL?: string;
  OPS_APPEALS_QUEUE_TOKEN?: string | SecretStoreSecret;
  OPS_APPEALS_CF_CLIENT_ID?: string | SecretStoreSecret;
  OPS_APPEALS_CF_CLIENT_SECRET?: string | SecretStoreSecret;
}

const endpoint = 'https://brain.admin.divine.video/webhooks/ops/decisions';

async function secret(binding?: string | SecretStoreSecret) {
  return typeof binding === 'string' ? binding : binding?.get();
}

async function confirmed(res: Response, field: 'enabled' | 'changed'): Promise<boolean> {
  if (res.redirected || res.status !== (field === 'enabled' ? 200 : 202)
    || res.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return false;
  const body = await res.json<Record<string, unknown>>();
  // changed=false acknowledges a duplicate or stale observation.
  return !!body && Object.keys(body).length === 1
    && (field === 'enabled' ? body.enabled === true : typeof body.changed === 'boolean');
}

async function enabledHeaders(env: AppealQueueEnv): Promise<Record<string, string> | null> {
  if (env.OPS_AGENT_WRITES_ENABLED !== 'true' || env.OPS_DECISION_QUEUE_URL !== endpoint) return null;
  try {
    const token = await secret(env.OPS_APPEALS_QUEUE_TOKEN);
    if (!token?.trim()) return null;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (env.OPS_APPEALS_CF_CLIENT_ID !== undefined || env.OPS_APPEALS_CF_CLIENT_SECRET !== undefined) {
      const id = await secret(env.OPS_APPEALS_CF_CLIENT_ID);
      const key = await secret(env.OPS_APPEALS_CF_CLIENT_SECRET);
      if (!id?.trim() || !key?.trim()) return null;
      headers['CF-Access-Client-Id'] = id;
      headers['CF-Access-Client-Secret'] = key;
    }
    const res = await fetch(endpoint, {
      method: 'GET', headers: { ...headers, 'Cache-Control': 'no-store' },
      redirect: 'manual', signal: AbortSignal.timeout(3000),
    });
    return await confirmed(res, 'enabled') ? headers : null;
  } catch {
    return null;
  }
}

export async function appealWritesEnabled(env: AppealQueueEnv): Promise<boolean> {
  return !!await enabledHeaders(env);
}

type Observation = { key: string; deadline: string | null; tier: string; observed_at: string };

// The D1 trigger commits an observation with the case change. Each five-minute
// tick escalates missed deadlines, then leases a bounded batch. A late ack must
// never clear a newer observation. Brain also rejects stale observations.
export async function publishAppealDecisions(env: AppealQueueEnv): Promise<void> {
  const db = env.DB;
  if (!db) return;
  const headers = await enabledHeaders(env);
  if (!headers) return;
  await db.prepare(`UPDATE age_review_appeal_queue SET tier = 'interrupt_now', retry_at = CURRENT_TIMESTAMP,
    observed_at = max(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', observed_at, '+0.001 seconds'))
    WHERE tier = 'today' AND julianday(deadline) <= julianday('now')`).run();
  const batch = await db.prepare(`UPDATE age_review_appeal_queue SET retry_at = datetime('now', '+5 minutes')
    WHERE key IN (SELECT key FROM age_review_appeal_queue WHERE retry_at <= CURRENT_TIMESTAMP ORDER BY retry_at LIMIT 20)
    RETURNING key, deadline, tier, observed_at`).all<Observation>();
  for (const item of batch.results) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(3000),
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: item.key, deadline: item.deadline, observed_at: item.observed_at, tier: item.tier,
          decision: 'Review an appeal in Relay Manager.',
          consequence: 'Only a moderator can act in Relay Manager.',
          source_url: 'https://relay.admin.divine.video/age-review',
          kind: 'prohibited', status: item.deadline ? 'open' : 'resolved',
        }),
      });
      if (res.status === 400 || res.status === 413) {
        console.error('[age-review] Appeal queue item rejected');
        continue;
      }
      if (!await confirmed(res, 'changed')) throw new Error('Queue unavailable');
      await db.prepare(item.deadline
        ? 'UPDATE age_review_appeal_queue SET retry_at = NULL WHERE key = ? AND observed_at = ?'
        : 'DELETE FROM age_review_appeal_queue WHERE key = ? AND observed_at = ?')
        .bind(item.key, item.observed_at).run();
      console.log('[age-review] Appeal queue observation accepted');
    } catch {
      console.error('[age-review] Appeal queue delivery deferred');
      return; // The lease keeps this and later items retryable.
    }
  }
}
