# Divine Relay Manager - Deployment Guide

This application consists of two deployable components:

1. **Frontend** - React/Vite app deployed to Cloudflare Pages
2. **Worker** - Cloudflare Worker API for NIP-86 signing and relay management

## Prerequisites

- Cloudflare account with Pages and Workers access
- `wrangler` CLI installed (`npm install -g wrangler`)
- Authenticated to Cloudflare (`wrangler login`)

---

## Frontend Deployment (Cloudflare Pages)

### Automatic deploys

The [Deploy workflow](.github/workflows/deploy.yml) runs the PR test suite on
every push to `main` (including docs-only merges), then deploys the staging
Worker, the production Worker, and Pages in that order. `main` is the source of
truth for what staging and production run:

- Manual Worker deploys and Cloudflare Dashboard variable overrides only last
  until the next push to `main`. Put persistent Worker `[vars]` in
  `worker/wrangler.{staging,prod}.toml` instead of the dashboard.
- A manual deploy from an older checkout skips the workflow queue and can
  overwrite a newer release (and will itself be overwritten by the next push to
  `main`).
- Run attempts share a queue. When a newer push to `main` supersedes an earlier
  push before staging deploys, the superseded run skips deployment with a
  notice. Manual reruns of an older commit fail loudly; rerun the latest Deploy
  run for `main` instead.
- **Rolling back a change whose frontend depends on the Worker:** merging a
  revert to `main` triggers the normal deploy order (Workers first, then Pages),
  which briefly serves the reverted Workers to the newer frontend. When reverse
  order is required (see "Deploy order (worker BEFORE frontend)" below), roll
  Pages back first (via the Cloudflare Pages dashboard or a clean manual Pages
  deploy from the target commit), then merge the revert to `main`.

Before enabling the workflow, Platform must confirm the following.

- Create the GitHub `production` environment with a deployment branch policy
  restricted to `main` only (custom branch policy, not "protected branches").
  Store `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in that `production`
  environment and remove broader repository- or organization-scoped copies of
  those deploy credentials from this repository so same-repository pull
  requests cannot read them.
- Confirm `CLOUDFLARE_API_TOKEN` can manage both Workers, their bound
  resources, and their routes on `divine.video`
  (`relay.admin.divine.video/api/*`, `/media/*`, `/staging-api/*`), and read
  and deploy the Pages project.
- Confirm `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set to the
  Access service token accepted by both Worker APIs for CI health and deploy
  probes. The workflow verifies that this token can complete an authenticated
  read against the staging Worker API before promoting to production, against
  the production Worker API right after it deploys, and against both Worker
  APIs before uploading Pages. Production frontend builds receive no Access
  service token: on `relay.admin.divine.video`, each moderator's own Cloudflare
  Access session authenticates same-origin API calls, and both `preflight` and
  `deploy-pages` run `node scripts/check-bundle-for-shared-auth.ts dist` (also
  checking `RELAY_ADMIN_UI_ACCESS_CLIENT_*` while those retired secrets still
  exist in GitHub) to fail if any shared credential appears in `dist/`.
- The Cloudflare Pages production branch is `main`. Direct Upload is enabled
  and no Git integration automatically deploys pushes or PRs.
- Cloudflare Access protects the frontend's custom hostname
  (`relay.admin.divine.video`), the Pages production hostname
  (`divine-relay-admin.pages.dev`), and per-deployment hostnames
  (`*.divine-relay-admin.pages.dev`). The workflow checks that unauthenticated
  requests to all three redirect to Cloudflare Access before uploading. Also
  complete the `relay.admin.divine.video` Access policy and cookie checks in
  [Same-origin API on the admin UI hostname](#same-origin-api-on-the-admin-ui-hostname)
  below before the first automatic deploy.
- Confirm that live staging, production, and Pages match `main` (or that any
  undeployed commits on `main` are intended to ship). The merge itself pushes
  to `main` and triggers the first deployment.

### Manual Pages deploy

Endpoints and `VITE_ADMIN_UI_HOST` come from the tracked `.env.production` (no
Cloudflare Access service token is built into the frontend). Local overrides in
`.env.local` still take precedence over `.env.production` (`src/App.tsx`,
`src/lib/environments.ts`), so blank those overrides and chain the upload to a
successful build (`npm run build` also runs
`node scripts/check-bundle-for-shared-auth.ts dist`):

```bash
(cd worker && npm ci --legacy-peer-deps) && \
  VITE_RELAY_URL= VITE_WORKER_URL= VITE_LOCAL_RELAY_URL= VITE_LOCAL_API_URL= VITE_ADMIN_API_KEY= npm run build && \
  (cd worker && npx --no-install wrangler pages deploy ../dist --project-name divine-relay-admin --branch main)
```

The Worker lockfile supplies Wrangler. Install it before building the Pages
bundle.

### Frontend artifact path

Root `public/` contains Vite static source files such as `_redirects` and
`manifest.json`. `npm run build` emits the deployable frontend artifact to
`dist/`, and the build script copies `dist/index.html` to `dist/404.html` for
SPA fallback routing. Cloudflare Pages deploys `dist/` per the root
`wrangler.toml`; the API Worker serves no static assets and has no asset
binding.

### Same-origin API on the admin UI hostname

The admin UI is moving off the shared Access service token compiled into its bundle. On `relay.admin.divine.video`, the app calls the API at its own origin, where each moderator's own Access session authenticates the call:

| Page path | Worker |
|-----------|--------|
| `relay.admin.divine.video/api/*`, `/media/*` | production (`wrangler.prod.toml` routes) |
| `relay.admin.divine.video/staging-api/*` | staging (`wrangler.staging.toml` routes), which drops the `/staging-api` prefix on that hostname only (`UI_API_PATH_PREFIX`) |

- **Worker.** Both Workers accept a token for the admin UI's Access application (`UI_ACCESS_AUD`) alongside the API application's (`API_ACCESS_AUD`). The tag comes from the login redirect for `relay.admin.divine.video` and identifies the application, not a person.
- **Writes authenticated by the UI session must come from the UI origin.** That session is a browser cookie, so a request admitted by the UI audience with any method other than GET, HEAD or OPTIONS must carry `Origin: https://` + `UI_HOSTNAME` exactly, and, when the browser sends `Sec-Fetch-Site`, `same-origin`. Otherwise it gets 403. Without `UI_HOSTNAME`, no such write is accepted. Requests admitted by the API audience (the service token), `X-Admin-Key`, the moderation-service binding, NIP-98 routes and server callers are unaffected; they send no `Origin`.
- **Frontend.** With `VITE_ADMIN_UI_HOST=relay.admin.divine.video` (`.env.production`), the app maps the configured production and staging addresses to its own origin (`src/lib/sameOriginApi.ts`). Same-origin calls send no service token and no admin key. If the Access session has expired, a request fails with "Your sign-in has expired. Reload the page to sign in again." instead of a network error.
- **Other hosts.** Local dev (`import.meta.env.DEV`) calls the local worker cross-origin with `VITE_ADMIN_API_KEY`; production builds strip that branch and compile no shared Access service token into the bundle. A Worker route cannot be added on `*.pages.dev`, which is not our zone.

**Unverified until the first staging deploy:** that a Worker route on `relay.admin.divine.video/...` takes precedence over the Pages custom domain on the same hostname. Check it before deploying the production Worker or the new Pages bundle: after deploying the staging Worker, open `https://relay.admin.divine.video/staging-api/api/info` while signed in and confirm it answers JSON from the staging Worker rather than the Pages site's `404.html`.

#### Order of operations

Steps marked **(human)** need someone with Cloudflare dashboard access.

1. **(human)** In Zero Trust → Access → Applications, on the `relay.admin.divine.video` application:
   - Confirm its policy admits exactly the people who should use the admin API, and is no broader than the "Relay Admin API (Production)" application's. It becomes the gate for `/api/*` on that hostname. Both Workers also accept its tokens on the `api-relay-*` hostnames, so it grants admin API access there too.
   - Confirm the `SameSite` setting of its `CF_Authorization` cookie. The Worker's Origin check does not depend on it, but it decides when browsers send the session at all.
2. Deploy the staging Worker (`cd worker && npx wrangler deploy --config wrangler.staging.toml`). It adds the `relay.admin.divine.video/staging-api/*` route. **(human)** If the deploy token cannot add routes on that hostname, add the route in the dashboard instead.
3. **(human)** Verify route precedence and real Access auth on staging before cutting over production (the old Pages bundle still calls `api-relay-staging` cross-origin at this point):
   - Signed in on `relay.admin.divine.video`, fetch `https://relay.admin.divine.video/staging-api/api/info` and confirm JSON from the staging Worker (not Pages `404.html`).
   - From the browser console on `relay.admin.divine.video`, send one same-origin write (for example `fetch('/staging-api/api/relay-rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })`) and confirm it passes Access and the UI-origin guard (400 validation error from the Worker, not 401/403 or `404.html`).
4. Deploy the production Worker, which adds the `/api/*` and `/media/*` routes, then deploy Pages with this frontend.
5. **(human)** Do a UI click-through on `relay.admin.divine.video` with Staging selected (and then Production): load reports, take an action, then sign out of Access in another tab and confirm the next action shows the sign-in-expired message.
6. **(human)** Once Access logs show no service-token requests from the admin UI for about a week, revoke and rotate the retired admin UI service token on the API applications and delete its GitHub secrets (`RELAY_ADMIN_UI_ACCESS_CLIENT_ID`, `RELAY_ADMIN_UI_ACCESS_CLIENT_SECRET`). The legacy `scripts/require-access-token.ts` build guard and `VITE_CF_ACCESS_*` injection are already removed, and `node scripts/check-bundle-for-shared-auth.ts dist` runs on every `npm run build` and before Pages upload in `.github/workflows/deploy.yml`.

Rollback: the API hostnames and the service-token path are unchanged, so redeploying the previous Pages bundle restores cross-origin calls. Any browser that switched environments while on the new bundle will have the same-origin API URL saved in `localStorage` and will show "Custom" until the moderator re-selects an environment in the selector.

---

## Worker Deployment (Cloudflare Workers)

### Environment Variables

Configure in the `[vars]` section of the per-environment `worker/wrangler.local.toml`,
`worker/wrangler.staging.toml`, and `worker/wrangler.prod.toml`. There is no root
`worker/wrangler.toml`. Avoid temporary Cloudflare Dashboard overrides for
deployed environments: the next push to `main` redeploys from the Wrangler
config and overwrites them.

| Variable | Required | Description | Example |
|----------|----------|-------------|---------|
| `RELAY_URL` | Yes | WebSocket URL of the Nostr relay | `wss://relay.divine.video` |
| `MANAGEMENT_PATH` | No | Path for NIP-86 management API (default: `/management`) | `/` |
| `MODERATION_SERVICE_URL` | No | URL for media moderation service | `https://moderation-api.divine.video` |
| `ALLOWED_ORIGINS` | Yes | Comma-separated allowed CORS origins | `https://relay.admin.divine.video,*.pages.dev` |
| `ACCESS_TEAM_DOMAIN` | Yes (staging, prod) | Cloudflare Access team domain whose certs sign the `Cf-Access-Jwt-Assertion` | `divinevideo.cloudflareaccess.com` |
| `MODERATOR_LOGIN_URL` | Yes (staging, prod) | Keycast that verifies a moderator's Divine login (the `X-Divine-Login-Token` header) so decisions record the verified pubkey (#178). Must name the same Keycast as the frontend's `VITE_DIVINE_LOGIN_URL` (default `https://login.divine.video`): a token from a different Keycast fails verification, and every decision then records no moderator, with no error shown. Unset, nothing is verified and the same happens. Not `KEYCAST_URL`, which drives the account status calls and differs on staging. | `https://login.divine.video` |
| `REQUIRE_MODERATOR_LOGIN` | No | `"true"` makes every write from the admin UI (any request other than GET or HEAD that came through Cloudflare Access, except the read-only `POST /api/summarize-user`, `POST /api/moderate-media/lift-check`, `POST /api/age-review/search` and `POST /api/suspensions/message-preview`, relay `list*`/`get*`/`supportedmethods` calls, and the ReportWatcher health workflow's restart nudge `POST /api/report-watcher/recover` and the manual resume `POST /api/report-watcher/start`) need a login verified at `MODERATOR_LOGIN_URL`, or it gets a 401 with code `moderator_login_required`. Fails closed: if Keycast is down or slow, writes are refused. Server callers on an admin key are never affected. Anything other than exactly `"true"` leaves it off. Rollout: turn on in staging, confirm every moderator shows up attributed in prod's decision log, then turn on in prod. To reopen moderation during an extended Keycast outage, set `"false"` and redeploy the worker. Before turning it on in an environment, deploy a frontend that includes the sign-in prompt for a refused write (`LoginRequiredPrompt`) and the sign-in cues reworded so they stay true once writes are refused (#414). A frontend without the prompt shows only the worker's "Sign in with Divine to continue" as the action's error, with no sign-in button beside it, and AI detection reports it as a generic failure. One without the rewording still tells moderators their actions are being recorded without attribution, and its header tooltip tells a moderator whose identity is unavailable that moderation itself still works. Also confirm that environment's `ADMIN_API_KEY` is not the value a locally built frontend bakes in from `VITE_ADMIN_API_KEY` (a match would exempt every UI write; a signed-out write getting 401 after turning it on proves it for that environment, so check staging first and prod right after turning it on there), and that every server caller's admin key is current, since a caller that falls back to an Access service token (coop-webhook-adapter, moderation-service without its service binding) is treated as the admin UI and refused. | `"false"` |
| `API_ACCESS_AUD` | Yes (staging, prod) | Audience (AUD) tag of the Access application in front of the API. It identifies the application rather than granting anything, so it ships in `[vars]`. Without `ACCESS_TEAM_DOMAIN` or at least one configured audience (`API_ACCESS_AUD` or `UI_ACCESS_AUD`), the worker refuses every Access login (401) and moderators are locked out. `X-Admin-Key` callers are unaffected. `worker/test/deployed-config-access-gate.test.ts` fails if either is missing (issue #338). | 64 hex characters, from the application's Overview tab |
| `UI_ACCESS_AUD` | Yes (staging, prod) | Audience (AUD) tag of the admin UI's Access application (`relay.admin.divine.video`), accepted alongside `API_ACCESS_AUD` for same-origin UI session calls. Writes admitted by this audience require `Origin: https://<UI_HOSTNAME>` and (when sent) `Sec-Fetch-Site: same-origin`. | 64 hex characters, from the UI application's Overview tab |
| `UI_HOSTNAME` | Yes (staging, prod) | Bare hostname of the admin UI, used to enforce the UI-session write `Origin` guard and to scope `UI_API_PATH_PREFIX` stripping. Without it, no UI-session write is accepted. | `relay.admin.divine.video` |
| `UI_API_PATH_PREFIX` | Staging only | Path prefix stripped once on entry when a request arrives on `UI_HOSTNAME`, so staging can share the admin UI origin without colliding with production routes. | `/staging-api` |

### Secrets (must be set via CLI or Dashboard)

**Never commit these to the repository.**

| Secret | Description |
|--------|-------------|
| `NOSTR_NSEC` | Admin signing key in nsec format (`nsec1...`) |
| `ANTHROPIC_API_KEY` | API key for Claude user summarization feature |
| `CF_ACCESS_CLIENT_ID` | Cloudflare Access service token ID |
| `CF_ACCESS_CLIENT_SECRET` | Cloudflare Access service token secret |
| `ZENDESK_JWT_SECRET` | Shared secret for Zendesk JWT verification |
| `ZENDESK_WEBHOOK_SECRET` | Shared secret for Zendesk webhook signatures |

Set secrets via CLI:
```bash
cd worker
npx wrangler secret put NOSTR_NSEC --config wrangler.prod.toml
npx wrangler secret put ANTHROPIC_API_KEY --config wrangler.prod.toml
# ... etc
```

### Deploy

There is no default worker config, so `--config` is required on every command.
Never deploy with `wrangler.local.toml`.

```bash
cd worker
npm install
npx wrangler deploy --config wrangler.staging.toml   # staging
npx wrangler deploy --config wrangler.prod.toml      # production
```

Both workers share one Pages frontend, so a change that spans the worker and the
frontend deploys both workers first, then the frontend, and rolls back the
frontend first. See "Deploy order (worker BEFORE frontend)" below.

---

## Environment Configurations

**Frontend (Pages):** One Pages bundle serves both production and staging. Its
endpoints come from `VITE_PROD_*` and `VITE_STAGING_*` in `.env.production`.

### Production (relay.divine.video)

**Worker (`worker/wrangler.prod.toml`):**
```toml
[vars]
RELAY_URL = "wss://relay.divine.video"
MANAGEMENT_PATH = "/"
```

### Staging (relay.staging.divine.video)

**Worker (`worker/wrangler.staging.toml`):**
```toml
[vars]
RELAY_URL = "wss://relay.staging.divine.video"
MANAGEMENT_PATH = "/"
```

---

## Local Development

1. Copy `.env.example` to `.env.local`:
   ```bash
   cp .env.example .env.local
   ```

2. Edit `.env.local` with your development relay URL

3. Start dev server:
   ```bash
   npm run dev
   ```

4. For worker development:
   ```bash
   cd worker
   npx wrangler dev --config wrangler.local.toml
   ```

---

## Verifying Deployment

### Check Worker Configuration

```bash
curl https://api-relay-prod.divine.video/api/info
```

Expected response:
```json
{
  "success": true,
  "pubkey": "...",
  "npub": "npub1...",
  "relay": "wss://relay.divine.video"
}
```

### Test NIP-86 Management API

```bash
curl -X POST https://api-relay-prod.divine.video/api/relay-rpc \
  -H "Content-Type: application/json" \
  -d '{"method": "supportedmethods", "params": []}'
```

---

## Troubleshooting

### "Relay error: 404" on management calls
- Verify `MANAGEMENT_PATH` is set correctly (Funnelcake serves NIP-86 at `/`,
  which is what both deployed configs set; the worker's built-in default is
  `/management` and will 404 against Funnelcake)
- Check that the relay supports NIP-86

### CORS errors in browser
- Verify `ALLOWED_ORIGINS` includes your frontend domain
- For Pages preview deployments, include `*.divine-relay-admin.pages.dev`

### "Secret key not configured"
- Ensure `NOSTR_NSEC` is set via `wrangler secret put`
- Secrets don't appear in dashboard after setting (security feature)

### Every admin UI request returns 401 (or 503) after a deploy
- The worker logs `[auth] Cf-Access-Jwt-Assertion refused: <reason>`. Every reason answers 401 except `certs-unavailable`, which answers 503
- `API_ACCESS_AUD is not set`, `ACCESS_TEAM_DOMAIN is not set`, or both named together: set what it names in `[vars]`
- `audience`: neither `API_ACCESS_AUD` nor `UI_ACCESS_AUD` matches the Access application in front of this host or path
- `issuer`: the token verified against this team's keys but its `iss` isn't `https://` plus `ACCESS_TEAM_DOMAIN` exactly. Check the setting's spelling and capitalisation against the team hostname Access uses
- `certs-unavailable` (503): the worker can't fetch `https://<team>/cdn-cgi/access/certs`, or the document has no usable key. A preceding `[auth] Access certs fetch failed: <detail>` line gives the HTTP status, `no keys`, `no usable keys` or an error name. If it never clears, check that `ACCESS_TEAM_DOMAIN` is a bare hostname: an `https://` prefix lands here. After a failed fetch the worker refuses without fetching for 10 seconds, then lets one request retry, so this reason can outlast a brief outage by about that long. A failed refetch for a new key ID also reports this
- `unknown-key`: the certs were fetched, but the token's key ID isn't among them. Right after a signing-key rotation this clears within a minute: each isolate refetches for an unknown key ID at most once a minute, and requests that arrive while that refetch is in flight are refused rather than waiting on it. If your own requests keep getting it, `ACCESS_TEAM_DOMAIN` most likely names the wrong team: the worker fetched that team's keys, which never signed this token
- `signature`: the token doesn't verify against the published key with its key ID
- `expired`: the token is past its `exp`, or has no numeric `exp`
- `not-yet-valid`: the optional `nbf` is non-numeric or more than 30 seconds ahead
- `algorithm`: the token's `alg` isn't `RS256`
- `malformed`: the token isn't a well-formed JWT with a key ID

A certs entry the worker can't use (no key ID, not RSA, or one that won't import) is skipped and logged as `[auth] Access certs: skipped a key entry: <reason>`, with the reason only. The other keys are still used, and a token signed by the skipped key is refused as `unknown-key`. A document with no usable key is never cached. A key Cloudflare withdraws from the certs stays trusted until the isolate's copy is an hour old. The consent-video route shares this cache. A failed `MOD_RELAY_ADMIN_KEY` binding read logs only the error name and still allows an independently valid Access token; without one the request is refused.

`certs-unavailable` and the lines naming a setting report real failures. The claim reasons (`issuer`, `audience`, `expired`, `not-yet-valid`) are checked only after the signature verifies, so each describes a token Access really signed (though anyone holding an old token, or one for another Access application on the same team, can still trigger `expired` or `audience`). A crafted token can produce only `malformed`, `algorithm`, `unknown-key` and `signature`, so a stray line with one of those is not evidence of a wrong setting. Treat one as configuration evidence only when your own requests produce it.

### Admin pubkey not authorized
- Get pubkey from `/api/info` endpoint
- Ensure DevOps has added this pubkey to relay's admin list

## Bulk-moderate async job model (Cloudflare Queues) — deploy prerequisites

The async bulk-moderate feature adds a Cloudflare Queue (`BULK_QUEUE`) with producer
and consumer bindings in `worker/wrangler.{staging,prod}.toml`. **The queue must
exist before you deploy the worker** — `wrangler deploy` validates queue bindings
and fails (deploying nothing) if the queue is missing. There is no fallback to the
old synchronous path: `POST /api/bulk-moderate` returns 500 if `BULK_QUEUE` is unbound.

### One-time queue creation (per environment, before the first deploy)

```bash
cd worker
npx wrangler queues create bulk-moderate-jobs-staging
npx wrangler queues create bulk-moderate-jobs-prod
npx wrangler queues list   # verify
```

### Deploy order (worker BEFORE frontend)

The worker and the Pages frontend deploy separately, and there is no version
negotiation, so order matters and the gap should be minimized:

1. **Worker first.** `npx wrangler deploy --config wrangler.staging.toml` (verify), then prod.
   - Old frontend + new worker: the old UI expects a synchronous `BulkModerateResult`
     but gets `{jobId}` — bulk moderation misreports until the frontend catches up.
   - **A plain `wrangler deploy`, never a gradual or percentage rollout** (#299).
     A job's media messages from this worker and the one before it read
     differently: each restarts the other's file walk. With one version serving
     the queue that costs at most one restart per job, but with both serving it a
     job can restart on every message until its page bound.
2. **Frontend second**, back-to-back, using the clean build-and-deploy command in
   [Manual Pages deploy](#manual-pages-deploy) above (blanking local overrides
   and copying `dist/404.html`).
   - New frontend + old worker: the UI polls `/api/bulk-moderate/status/:jobId` against
     a worker with no status route (404) — bulk moderation breaks until the worker catches up.

The same order holds for moderator login verification (#178 phase 2), for the same
reason: the new frontend needs the new worker. There is one frontend for both
environments, so the order is the staging worker, the prod worker, then the single
frontend deploy.

- New worker + old frontend: old tabs send a claimed moderator pubkey and no login
  token, so their actions record no moderator. Nothing fails.
- New frontend + old worker: the frontend sends no `actor`, so the old Durable Object
  answers 400 to every sexual-quarantine decision, and the old CORS allow-list lacks
  the `X-Divine-Login-Token` header, so the browser's preflight blocks every request
  that carries it (every attribution request from a signed-in moderator).
- After the frontend deploy, ask moderators to reload. A tab opened before it sends no
  token, and its actions stay unattributed until it reloads.
- **Rollback runs in reverse: the frontend first, then the workers.** Rolling a worker
  back while the new frontend is live recreates the break above.

### Post-deploy verification

- `npx wrangler queues list` shows the prod queue with a consumer attached.
- **Use a throwaway test account for the checks below, in either environment.**
  Staging's worker uses production's moderation service and media server (its
  `MODERATION_API` service binding and `CDN_DOMAIN` in `wrangler.staging.toml` are
  the same as prod's), so a bulk action run from staging changes real production
  media.
- On a fresh test account, block one video first (Block Media on a report about it,
  or the file's page in moderation-service's admin), wait five minutes, then run
  Age Restrict All. Blossom caches a file's status for up to five minutes per
  location, so a run straight after the block can read the blocked video as active
  and report a status disagreement for it instead of leaving it alone.
  Confirm `{jobId}` returns, a queue-consumer log line fires (`npx wrangler tail`),
  and the job row reaches `done`. In Blossom the blocked video stays Banned and the
  others become AgeRestricted (18+ gate), and the result message counts 1 file left
  as it was. Delete All sets Deleted; the age-review withhold (`age-restrict-all`)
  sets Restricted.
- Bulk actions read each file's status from Blossom first, and (#299) the
  account's file list from Blossom's admin API, so the worker needs
  `BLOSSOM_WEBHOOK_SECRET` (prod and staging bind it). Without it the job records
  a failure saying it could not list the account's files, and every file fails
  with "could not read current status".
- `bulk_jobs` table is created on demand in the prod D1 (`divine-moderation-decisions-prod`),
  and its `media_skipped` and `kind` columns are added on demand to an existing table.
- **Delete by kind (#289).** Open Bulk Delete by Kind on a throwaway account, check
  that its per-kind counts match the account, delete one kind, and confirm the job
  row reaches `done`. Delete by kind touches only the relay of the environment it
  runs in, never media, so unlike the Age Restrict All check, a staging run does
  not change production files.
- **Files found through the media server (#299).** On a throwaway test account
  (the caveat above applies: staging changes production media):
  1. post a video from the account;
  2. ban the account (Ban User), so the relay and funnelcake hide its videos;
  3. run Delete All Content on it;
  4. confirm the job row reaches `done` with `media_processed` of at least 1, and
     that Blossom shows the video Deleted. Before #299 this job ended `done` with
     no media processed, and the file stayed.

  Optionally confirm the notes table exists:
  `npx wrangler d1 execute divine-moderation-decisions-prod --remote --command "SELECT COUNT(*) FROM bulk_job_notes;"`.
- **Results to look at (#299).** Files a bulk action left for a person (videos a
  clear left hidden, other accounts' files) are notes, not failures. They are kept
  in the `bulk_job_notes` table, created on demand in the same D1 as `bulk_jobs`:
  a queued job's under its job id, and an age-review transition's under
  `age-review:<case id>:<case version>:<state>` (the expiry cron's auto-delete
  too), with that transition's failure lines beside them. The Users page lists a
  job's problems (its stored failures) and notes under the bulk buttons; the
  age-review case screen lists the problems and notes of its latest step that
  kept any, labelled with that step, also after a reload. Keeping age review's
  results never fails or alters the transition. A case's kept results are
  deleted with the case by retention's case-delete stage, under the same hold.
  Deploy the worker first: a frontend without the worker reads no notes (both
  notes routes answer 404) and shows none.
- **Restore's account check (#299).** A note's Restore sends the account's pubkey
  to `/api/moderate-media` with its SAFE and `from: 'QUARANTINE'`. When a pubkey is
  sent, the worker refuses while that account has an open age review, or unless
  the media server records it as the file's owner (both fail closed). It also
  refuses a file the media server shows as blocked, deleted or behind the 18+
  gate, which SAFE would make public, and names that status on the row. It marks
  the file's notes restored when the restore lands, or when the record is already
  public and the media server serves the file too; a public record over a file the
  media server still hides is refused and named on the row. Callers that send no
  pubkey (COOP, the per-post buttons) skip these checks, but their SAFE or
  AGE_RESTRICTED meets the lift guard below. An older worker ignores the
  pubkey, so the `from` check is the only one it applies.
- **Age-review lift guard (#335).** While a file's owner has an open age
  review, `/api/moderate-media` refuses a SAFE, and an AGE_RESTRICTED over a
  file that is hidden, blocked or deleted, whoever sends it: 409
  `age_review_active`, naming the case. (A request that names the account gets
  the account check instead, which refuses every action during a case.) An
  AGE_RESTRICTED over a public file only tightens and goes through, so Osprey's
  automatic 18+ gate still lands on an account whose case has not hidden its
  files yet. "Hidden" is read from the media server and from
  moderation-service's record, since the media server's status can be up to 5
  minutes stale right after a case hides a file. Once the case has restricted
  the account (a `restricted_pending_*` state), every AGE_RESTRICTED is
  refused, since its withhold has hidden the files and in the minutes after it
  neither source can be trusted to say so. The worker reads the owner
  from the media server and fails closed: an unreadable owner, case lookup or
  record answers 503 (`owner_unreadable`, `age_review_check_failed`,
  `state_unreadable`), which a retry can clear, and a file the media server
  has no record of answers 409 `media_record_missing`, which retrying will not
  change. So an Unblock, Remove Restriction or Age Restrict now needs the media
  server and D1 to answer; Block, Quarantine and Delete do not. Age review's
  own clearance goes through the bulk path, not this endpoint, and is
  unaffected. To check after deploy, on throwaway accounts: with a case in a
  restricted state, Unblock one of its hidden videos from a report and see it
  refused with the case named, and Age Restrict one of its posts and see it
  refused; then close the case and see the same Unblock go through. With a case
  still in `open_reported`, Age Restrict one of its public posts and see it
  gated.
- **Known limits (#299), not fixed by it:**
  - Some files the media server holds are outside the videos-only filter and are
    not changed. Tracked privately.
  - The media server's list of an account's files is not paged
    (divinevideo/divine-blossom#309). A large account is slow to list, and past
    the worker's timeout the job falls back to funnelcake's list and records a
    failure line saying so.
  - The media server's list can leave files out without saying so
    (divinevideo/divine-blossom#308). The end-of-walk check finds some of them on
    a later read.
  - Blossom caches a file's status for up to 5 minutes per location. Right after a
    change, Un-age-restrict All can name a file as still hidden that a restore just
    made active, or end with no note while a file the withhold just hid is still
    hidden. For the same reason, a Restore of a file just made public elsewhere can
    be refused as "the media server shows this file as hidden" for a few minutes;
    a later Restore marks it. And for up to 5 minutes after a block, delete or
    18+ gate set in the media server's own admin, a Restore can still read the
    old status and go through.
  - Counts only, nothing left unchanged: a file that only funnelcake's video list
    shows, and that was already at the action's result before the job, is not
    counted as left as it was. The count can be lower than the previous worker's.
    When a media-server list read fails, the count can also be low or doubled,
    and the job's warning says the count may be off.
  - Counts only: a media-only job (Age Restrict All) that the previous worker
    started and this one finishes, across a forward deploy, shows inflated counts.
    This worker restarts the file walk, so it counts the first page's events again
    and counts the files the previous worker already changed as left as they were.
    The files themselves all end changed.
  - The expiry cron closes and bans every expired case before any auto-delete. An
    invocation that ends after a case is closed and before its auto-delete
    finishes, for example at a CPU or time limit, leaves that case's files in
    place. Its case screen keeps an 'Auto-delete was not confirmed' line,
    unless that line itself could not be stored, or that tick could not read
    the age-review config, and nothing retries the delete. #319 tracks
    running the cron's delete as a queued job and recovering a lost one.

### Rollback

Rolling back to a build from before this async job model: revert the worker
deploy (`wrangler rollback` or redeploy the prior version). The `bulk_jobs` table
and the queue persist but go inert (that build has no producer/consumer). No data
cleanup required, except for unfinished delete-kind jobs (see "Rolling back past
#289" below).

Rolling back past #289 (to any build without delete by kind): either order is
safe.

- **Worker first:** the newer dialog gets a 404 from
  `GET /api/bulk-moderate/kind-counts`, so it shows the count error and keeps
  Delete off, and a `delete-kind` enqueue gets a 400.
- **Frontend first:** the older dialog deletes event by event from the browser,
  against any worker.

Either way, stop the unfinished `delete-kind` jobs after the worker rollback. The
older worker acknowledges their queued messages and does nothing, and only a
status read marks a stale job failed, which the older dialog never makes, so
those rows would otherwise stay `running`. Note the listed (pubkey, kind) pairs:
each account is part-way through deleting that kind. Re-run those deletes after
the roll-forward.

```bash
npx wrangler d1 execute divine-moderation-decisions-prod --remote --command \
  "SELECT job_id, pubkey, kind FROM bulk_jobs WHERE action = 'delete-kind' AND status IN ('pending', 'running');"
npx wrangler d1 execute divine-moderation-decisions-prod --remote --command \
  "UPDATE bulk_jobs SET status = 'failed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE action = 'delete-kind' AND status IN ('pending', 'running');"
```

Rolling back past #299 (finding files through the media server). First list the
jobs a rollback can leave unfinished:

```bash
npx wrangler d1 execute divine-moderation-decisions-prod --remote --command \
  "SELECT job_id, pubkey, action FROM bulk_jobs WHERE action IN ('delete-all', 'age-gate-all') AND status IN ('pending', 'running');"
```

For each listed job, either wait for it to finish, or note its account and re-run
the action after the roll-forward. The older worker would finish such a job on
funnelcake's video list, which hides what these jobs act on, and end it `done`
with no failures while files remain:
- a Delete All in its media phase deletes none of the files of the events it
  already banned (the row does not record its phase, so treat every listed Delete
  All as in it);
- an Age Restrict All on a banned or suspended account leaves the rest of its
  files ungated.

Run the SELECT again immediately before the rollback: a job can start between
the first check and the deploy. Then roll the worker back to the version deployed
before this one, with a plain deploy as above. #299's cross-version tests were
run against `028e0ac` (#294). main's changes after it, up to `6b53be1` (#330),
touch neither `worker/src/bulk-moderate.ts` nor `shared/bulk-moderation.ts`, so
any build in that range pairs the same way; if the version before this one is
another build, ask #299's author before rolling back past it. Apart from the
jobs above, each worker reads the other's queue messages (the older one ignores
the new fields), and nothing else needs stopping or cleaning up. The
`bulk_job_notes` table stays and the older worker never reads it; while it
serves, a newer frontend shows no notes, and moderators see owner lines and
still-hidden files nowhere (the older worker reported neither). Restore's
account check is gone with it: only `from` is checked.

Rolling back past #290 (to any build that has the job model but not
`age-gate-all`): do not revert the worker first. Follow the steps below in order,
because an older worker reads `age-gate-all` as unknown and sends SAFE,
un-restricting the account's media. Stop those jobs rather than waiting for them:
both workers only pick up a job that is still `pending` or `running`, so a job
marked `failed` sends nothing more, even if its next message is still in the
queue.

1. **Roll the frontend back** and ask moderators to reload. The older UI sends
   `age-restrict-all`, which every worker handles; a tab still showing the newer
   UI keeps sending `age-gate-all` until it reloads.
2. **Note the time, list the unfinished `age-gate-all` jobs, and stop them.**
   Those accounts are part-way gated; finish them by hand afterwards with
   single-video Age Restrict (the older Users-page button hides instead).

   ```bash
   npx wrangler d1 execute divine-moderation-decisions-prod --remote --command \
     "SELECT job_id, pubkey FROM bulk_jobs WHERE action = 'age-gate-all' AND status IN ('pending', 'running');"
   npx wrangler d1 execute divine-moderation-decisions-prod --remote --command \
     "UPDATE bulk_jobs SET status = 'failed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE action = 'age-gate-all' AND status IN ('pending', 'running');"
   ```

3. **Roll the worker back.** From then on it refuses `age-gate-all` at enqueue
   with a 400 ("Invalid action").
   If the target build also predates #289, list and stop the unfinished
   `delete-kind` jobs here too, with the two commands under "Rolling back past
   #289" above, and note their (pubkey, kind) pairs to re-run after the
   roll-forward.

4. **Run step 2's two commands again** (keep the time you noted the first time),
   then check for jobs a stale tab queued between steps 2 and 3
   (replace `<step-2 time>` with a UTC time a minute before you ran step 2, in
   the stored format `YYYY-MM-DDTHH:MM:SS.000Z`). For any row, the older worker
   may have un-restricted that account's media, including files previously
   blocked or hidden. Restore each file's prior restriction from pre-rollback
   state or verified moderation history; applying the 18+ gate to everything
   is not enough. The current moderation record may already reflect the
   rollback's un-restrict action, so do not use it alone to infer the prior
   decision. If that decision cannot be established, keep the file withheld
   until a moderator determines the appropriate restriction.

   ```bash
   npx wrangler d1 execute divine-moderation-decisions-prod --remote --command \
     "SELECT job_id, pubkey, status FROM bulk_jobs WHERE action = 'age-gate-all' AND created_at >= '<step-2 time>';"
   ```
