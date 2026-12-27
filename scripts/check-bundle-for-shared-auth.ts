// ABOUTME: Fails when a built admin UI bundle carries a shared admin credential, so a
// ABOUTME: service token or admin key cannot ship to every browser that loads the page.
//
// Run after `vite build`: `node scripts/check-bundle-for-shared-auth.ts dist`.
// Wired into `npm run build` and `.github/workflows/deploy.yml`. In CI, pass
// any known Access service-token values through RELAY_ADMIN_UI_ACCESS_CLIENT_*
// and CF_ACCESS_CLIENT_* too, which is the strongest check; a finding names the
// file and the reason, never the value.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface BundleFinding {
  file: string;
  reason: string;
}

const SCANNED = /\.(js|mjs|map|html)$/;

// Shapes that only appear when credential-sending code or values were built in.
// Bare 64-hex strings are deliberately absent: sha256 hashes and event ids are
// everywhere in this app.
const PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /CF-Access-Client-Secret/i, reason: 'the CF-Access-Client-Secret header' },
  { pattern: /CF-Access-Client-Id/i, reason: 'the CF-Access-Client-Id header' },
  { pattern: /X-Admin-Key/i, reason: 'the X-Admin-Key header' },
  { pattern: /\b[0-9a-f]{32}\.access\b/, reason: 'an Access service token client id' },
  { pattern: /VITE_CF_ACCESS_/, reason: 'a VITE_CF_ACCESS_* build value' },
  { pattern: /VITE_ADMIN_API_KEY/, reason: 'the VITE_ADMIN_API_KEY build value' },
];

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

/**
 * Lists every built file under `dir` that carries a credential, one finding per
 * file (the first reason found). Throws if `dir` does not exist or holds no
 * file it can scan, so a wrong path cannot pass as a clean bundle.
 */
export function findBundleCredentials(dir: string, opts: { secretValues?: string[] } = {}): BundleFinding[] {
  if (!existsSync(dir)) throw new Error(`Bundle folder ${dir} does not exist`);
  const secrets = (opts.secretValues ?? []).filter((value) => value.length > 0);
  const scanned = filesUnder(dir).filter((p) => SCANNED.test(p));
  if (scanned.length === 0) throw new Error(`Bundle folder ${dir} holds no .js, .map or .html files`);
  const findings: BundleFinding[] = [];
  for (const path of scanned) {
    const text = readFileSync(path, 'utf8');
    const reason = secrets.some((value) => text.includes(value))
      ? 'a known secret value'
      : PATTERNS.find(({ pattern }) => pattern.test(text))?.reason;
    if (reason) findings.push({ file: relative(dir, path), reason });
  }
  return findings;
}

// Run as a script, including through a symlink: Node loads the main module
// from its real path, so compare against that.
const runAsScript = process.argv[1] !== undefined
  && existsSync(process.argv[1])
  && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (runAsScript) {
  const dir = process.argv[2] ?? 'dist';
  const secretValues = [
    process.env.RELAY_ADMIN_UI_ACCESS_CLIENT_ID ?? '',
    process.env.RELAY_ADMIN_UI_ACCESS_CLIENT_SECRET ?? '',
    process.env.CF_ACCESS_CLIENT_ID ?? '',
    process.env.CF_ACCESS_CLIENT_SECRET ?? '',
  ];
  let findings: BundleFinding[];
  try {
    findings = findBundleCredentials(dir, { secretValues });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  for (const { file, reason } of findings) console.error(`${file}: ${reason}`);
  if (findings.length > 0) {
    console.error(`Built bundle carries a shared credential (${findings.length} file(s)). Remove it before deploying.`);
    process.exit(1);
  }
  console.log(`No shared credential found in ${dir}.`);
}
