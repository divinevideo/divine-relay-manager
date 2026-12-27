// Service-only intake. Never forward a caller's body to the moderator PATCH.
import { TERMINAL_STATES, toUtcIso, type AgeReviewCase } from '../../shared/age-review';
import { isLowerHex64 } from './hex';
import { secretsMatch } from './secret-compare';

export const AGE_AGENT_PREFIX = '/api/internal/age-review/';
const APPEAL_DAYS = 7;
const DAY = 86400000;
const FIELDS = 'id, pubkey, state, suspected_age_band, deadline_at, clock_paused, appeal_deadline_at, version';
const ACTIVE = `state NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})`;

function agentIdentity(request: Request, keys: string | null): string | null {
  const token = /^Bearer (\S+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!keys || !token) return null;
  try {
    const agents = JSON.parse(keys);
    if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return null;
    const matches = Object.entries<string>(agents).filter(([, key]) => secretsMatch(token, key));
    return matches.length === 1 ? matches[0][0] : null;
  } catch {
    return null;
  }
}

function validSource(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/\S+$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

export async function handleAgeReviewAgent(
  request: Request, tool: string, keys: string | null, db: D1Database | undefined,
  ensureSchema: (db: D1Database) => Promise<void>,
  writesEnabled: () => Promise<boolean>,
): Promise<Response> {
  const fail = (status: number, error: string) => Response.json({ success: false, error }, { status });
  const actor = agentIdentity(request, keys);
  if (!actor) return fail(401, 'Unauthorized');
  if (request.method !== 'POST' || !['list_age_cases', 'get_age_case', 'mark_appealed', 'add_case_note'].includes(tool)) {
    return fail(404, 'Unknown tool');
  }
  if (!db) return fail(503, 'Database unavailable');
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const invalid = () => fail(400, 'Invalid arguments');
  if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid();
  const only = (...fields: string[]) => Object.keys(body).every(key => fields.includes(key));
  await ensureSchema(db);

  if (tool === 'list_age_cases') {
    const { pubkey, after } = body;
    if (!only('pubkey', 'after') || (pubkey !== undefined && !isLowerHex64(pubkey))
      || (after !== undefined && typeof after !== 'string')) return invalid();
    const result = await db.prepare(`SELECT ${FIELDS} FROM age_review_cases
      WHERE ${ACTIVE} AND id > ? AND (? IS NULL OR pubkey = ?) ORDER BY id LIMIT 100`)
      .bind(...TERMINAL_STATES, after ?? '', pubkey ?? null, pubkey ?? null).all();
    return Response.json({ success: true, cases: result.results });
  }

  const { case_id: id, text, source_link: link } = body;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return invalid();
  const read = () => db.prepare(`SELECT ${FIELDS} FROM age_review_cases WHERE id = ?`).bind(id).first<AgeReviewCase>();
  const current = await read();
  if (!current) return fail(404, 'Case not found');
  if (tool === 'get_age_case') {
    return only('case_id') ? Response.json({ success: true, case: current }) : invalid();
  }
  if (TERMINAL_STATES.includes(current.state)) return fail(409, 'Case closed');

  if (!await writesEnabled()) return fail(503, 'Agent writes disabled');
  const now = new Date();
  // The insert and the case update check the same version in one D1 transaction.
  const activity = (kind: string, content: string) => db.prepare(`
    INSERT INTO age_review_activity (case_id, kind, actor, content, created_at)
    SELECT id, ?, ?, ?, ? FROM age_review_cases WHERE id = ? AND version = ? AND ${ACTIVE}
  `).bind(kind, actor, content, now.toISOString(), id, current.version, ...TERMINAL_STATES);
  const changed = () => fail(409, 'Case changed, reload before retrying');
  if (tool === 'add_case_note') {
    if (!only('case_id', 'text') || typeof text !== 'string' || !text.trim() || text.length > 2000) return invalid();
    const added = await activity('note', text).run();
    return added.meta.changes === 1 ? Response.json({ success: true }) : changed();
  }

  if (!only('case_id', 'source_link') || !validSource(link)) return invalid();
  // A different message is not a retry. Never acknowledge a link we didn't
  // record, including when two messages race to open the same appeal.
  const replay = async () => {
    const open = await db.prepare(`SELECT ${FIELDS} FROM age_review_cases
      WHERE id = ? AND appeal_deadline_at IS NOT NULL AND
        (SELECT content FROM age_review_activity WHERE case_id = ? AND kind = 'appealed'
         ORDER BY id DESC LIMIT 1) = ?`).bind(id, id, link).first();
    return open ? Response.json({ success: true, case: open }) : changed();
  };
  if (current.appeal_deadline_at) return replay();
  // Use the message permalink as the idempotency key across moderator undo.
  // The version check below still fences an undo concurrent with this read.
  const seen = await db.prepare(`SELECT 1 FROM age_review_activity
    WHERE case_id = ? AND kind = 'appealed' AND content = ? LIMIT 1`).bind(id, link).first();
  if (seen) return replay();
  const deadline = toUtcIso(current.deadline_at);
  const remaining = deadline ? Math.max(0, (Date.parse(deadline) - now.getTime()) / DAY) : null;
  const update = db.prepare(`
    UPDATE age_review_cases SET appeal_deadline_at = ?, last_alerted_at = NULL,
      alert_claimed_at = NULL, appeal_pause_from = CASE WHEN clock_paused = 0 THEN state END,
      clock_paused_at = CASE WHEN clock_paused = 1 THEN clock_paused_at ELSE ? END,
      remaining_days_when_paused = CASE WHEN clock_paused = 1 THEN remaining_days_when_paused ELSE ? END,
      clock_paused = 1, updated_at = datetime('now'), version = version + 1
    WHERE id = ? AND version = ? AND ${ACTIVE}
  `).bind(new Date(now.getTime() + APPEAL_DAYS * DAY).toISOString(), now.toISOString(), remaining,
    id, current.version, ...TERMINAL_STATES);
  await db.batch([activity('appealed', link), update]);
  return replay();
}
