// ABOUTME: Records each account message sent to a person (suspended, changed, restored, banned)
// ABOUTME: with whether it was sent, failed or is unconfirmed, and when

import { canonicalHex64 } from '../../shared/hex-id';
import { errorNameOnly } from './error-name';
import type { AccountNoticeAction, NoticeOutcome } from './timed-suspensions';

export type AccountNoticeState = 'sent' | 'failed' | 'unconfirmed';
export type AccountNoticeSource = 'moderator' | 'timer';

/** 'not_sent' is a definite failure; 'unknown' and 'timed_out' may have reached the person. */
export function noticeStateOf(outcome: NoticeOutcome): AccountNoticeState {
  if (outcome === 'sent') return 'sent';
  if (outcome === 'not_sent') return 'failed';
  return 'unconfirmed';
}

/**
 * Log one account message. A non-critical side effect: never throws, and a failed insert logs
 * the error name only (never a message body or note). No-op without a database.
 */
export async function recordAccountNotice(
  db: D1Database | undefined,
  n: {
    pubkey: string;
    kind: AccountNoticeAction;
    source: AccountNoticeSource;
    state: AccountNoticeState;
    startedAt: string;
    decisionId?: number | null;
  },
): Promise<void> {
  if (!db) return;
  try {
    await db.prepare(
      `INSERT INTO account_notices (pubkey, kind, source, decision_id, state, created_at, state_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      canonicalHex64(n.pubkey) ?? n.pubkey,
      n.kind,
      n.source,
      n.decisionId ?? null,
      n.state,
      n.startedAt,
      new Date().toISOString(),
    ).run();
  } catch (err) {
    console.error('[recordAccountNotice] insert failed:', errorNameOnly(err));
  }
}

export type AccountNoticeView = {
  id: number;
  kind: AccountNoticeAction;
  source: AccountNoticeSource;
  state: AccountNoticeState;
  createdAt: string;
  stateAt: string;
};

/**
 * The messages sent to one account, newest first. The pubkey is matched exactly: every write
 * stores it lowercase, so the caller canonicalizes the id it was given.
 */
export async function readAccountNotices(db: D1Database, pubkey: string, limit = 200): Promise<AccountNoticeView[]> {
  const { results } = await db.prepare(
    `SELECT id, kind, source, state, created_at, state_at FROM account_notices
     WHERE pubkey = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).bind(pubkey, limit).all<{
    id: number; kind: AccountNoticeAction; source: AccountNoticeSource; state: AccountNoticeState;
    created_at: string; state_at: string;
  }>();
  return results.map(r => ({
    id: r.id, kind: r.kind, source: r.source, state: r.state, createdAt: r.created_at, stateAt: r.state_at,
  }));
}
