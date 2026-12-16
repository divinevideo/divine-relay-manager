// ABOUTME: Divine Greenlight intake is retired (16+ accounts only, 2026-12-15).
// ABOUTME: The app's start, parent-contact and parent-consent routes answer 410,
// ABOUTME: except parent-contact on a case marked as a claimed 16+ account.

export const GREENLIGHT_RETIRED_CODE = 'greenlight_retired';
export const GREENLIGHT_RETIRED_MESSAGE =
  'Divine no longer accepts Greenlight applications. Accounts are for people 16 and older.';

const CASES_PREFIX = '/v1/minor-review-cases/';

/**
 * The mobile routes that started a Greenlight application or submitted a
 * parent's contact address or consent video. Matched as the live routes were
 * matched, so every request the app could send to them is covered, whatever
 * case id it names.
 */
export function isRetiredGreenlightIntakePath(path: string): boolean {
  if (path === `${CASES_PREFIX}greenlight`) return true;
  return path.startsWith(CASES_PREFIX)
    && (path.endsWith('/parent-contact') || path.endsWith('/parent-consent'));
}

export function greenlightRetiredResponse(corsHeaders: Record<string, string>): Response {
  return new Response(
    JSON.stringify({ success: false, error: GREENLIGHT_RETIRED_MESSAGE, code: GREENLIGHT_RETIRED_CODE }),
    { status: 410, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
  );
}

/** The case id of a parent-contact path, or null for any other path. */
export function parentContactCaseId(path: string): string | null {
  if (!path.startsWith(CASES_PREFIX) || !path.endsWith('/parent-contact')) return null;
  const caseId = path.slice(CASES_PREFIX.length, -'/parent-contact'.length);
  return caseId && !caseId.includes('/') ? caseId : null;
}

/**
 * Whether this account's own open case is marked as a claimed 16+ account.
 * Parent-contact on such a case gives a contact email for the 16+ claim and
 * asks for no consent, so it still runs. Every other case gets 410.
 */
export async function isClaimed16PlusCase(db: D1Database, caseId: string, pubkey: string): Promise<boolean> {
  const row = await db.prepare('SELECT suspected_age_band FROM age_review_cases WHERE id = ? AND pubkey = ?')
    .bind(caseId, pubkey).first<{ suspected_age_band: string }>();
  return row?.suspected_age_band === 'age_16_plus_claimed';
}
