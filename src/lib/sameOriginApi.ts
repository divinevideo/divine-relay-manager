// ABOUTME: Maps the admin API onto the admin UI's own origin when the page is served there,
// ABOUTME: so each moderator's Cloudflare Access session authenticates the call.

/**
 * Where the admin UI is served, and the cross-origin API addresses it maps.
 * Read from the build's VITE_* values; any of them may be unset.
 */
export interface SameOriginApiConfig {
  /** Hostname of the admin UI, whose Access application gates its own /api routes. */
  uiHost?: string;
  prodApiUrl?: string;
  stagingApiUrl?: string;
}

/** The staging Worker's path prefix on the admin UI hostname. */
export const STAGING_API_PATH_PREFIX = '/staging-api';

const buildConfig: SameOriginApiConfig = {
  uiHost: import.meta.env.VITE_ADMIN_UI_HOST,
  prodApiUrl: import.meta.env.VITE_PROD_API_URL,
  stagingApiUrl: import.meta.env.VITE_STAGING_API_URL,
};

const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, '');

/**
 * On the admin UI's own hostname, the production and staging Workers are routed
 * under the page's origin (staging at /staging-api), so return that address.
 * Same-origin, the browser sends the moderator's Access cookie and no shared
 * credential is needed. Anywhere else, and for any other address, the address
 * is returned as is.
 */
export function resolveApiUrl(
  apiUrl: string,
  location: Pick<Location, 'hostname' | 'origin'> = window.location,
  config: SameOriginApiConfig = buildConfig,
): string {
  if (!config.uiHost || location.hostname !== config.uiHost) return apiUrl;
  const target = withoutTrailingSlash(apiUrl);
  if (config.prodApiUrl && target === withoutTrailingSlash(config.prodApiUrl)) return location.origin;
  if (config.stagingApiUrl && target === withoutTrailingSlash(config.stagingApiUrl)) {
    return `${location.origin}${STAGING_API_PATH_PREFIX}`;
  }
  return apiUrl;
}

/** Whether an absolute API address is on the page's own origin. */
export function isSameOriginApi(
  apiUrl: string,
  location: Pick<Location, 'origin'> = window.location,
): boolean {
  try {
    return new URL(apiUrl).origin === location.origin;
  } catch {
    return false;
  }
}
