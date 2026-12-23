// ABOUTME: What fetch returns for a redirect it was told not to follow: on the admin UI's
// ABOUTME: own origin, that is an expired Access session sending the browser to sign in.
export const opaqueRedirect = (): Response =>
  ({ type: 'opaqueredirect', ok: false, status: 0, statusText: '', headers: new Headers() }) as Response;
