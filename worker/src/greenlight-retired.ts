// ABOUTME: Divine Greenlight intake is retired (16+ accounts only, 2026-12-15).
// ABOUTME: The app's start, parent-contact and parent-consent routes answer 410.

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
