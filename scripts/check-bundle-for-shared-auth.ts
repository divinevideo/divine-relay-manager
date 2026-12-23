// ABOUTME: Fails when a built admin UI bundle carries a shared admin credential, so a
// ABOUTME: service token or admin key cannot ship to every browser that loads the page.
//
// Run after `vite build`: `node scripts/check-bundle-for-shared-auth.ts dist`. In CI,
// pass the real values through RELAY_ADMIN_UI_ACCESS_CLIENT_ID and
// RELAY_ADMIN_UI_ACCESS_CLIENT_SECRET too, which is the strongest check; a
// finding names the file and the reason, never the value.
//
// Not yet wired into the build: the bundle still carries the Access service
// token until the admin UI stops sending it cross-origin.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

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
 * file (the first reason found). Throws if `dir` does not exist, so a wrong
 * path cannot pass as a clean bundle.
 */
export function findBundleCredentials(dir: string, opts: { secretValues?: string[] } = {}): BundleFinding[] {
  if (!existsSync(dir)) throw new Error(`Bundle folder ${dir} does not exist`);
  const secrets = (opts.secretValues ?? []).filter((value) => value.length > 0);
  const findings: BundleFinding[] = [];
  for (const path of filesUnder(dir).filter((p) => SCANNED.test(p))) {
    const text = readFileSync(path, 'utf8');
    const reason = secrets.some((value) => text.includes(value))
      ? 'a known secret value'
      : PATTERNS.find(({ pattern }) => pattern.test(text))?.reason;
    if (reason) findings.push({ file: relative(dir, path), reason });
  }
  return findings;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] ?? 'dist';
  const secretValues = [
    process.env.RELAY_ADMIN_UI_ACCESS_CLIENT_ID ?? '',
    process.env.RELAY_ADMIN_UI_ACCESS_CLIENT_SECRET ?? '',
  ];
  const findings = findBundleCredentials(dir, { secretValues });
  for (const { file, reason } of findings) console.error(`${file}: ${reason}`);
  if (findings.length > 0) {
    console.error(`Built bundle carries a shared credential (${findings.length} file(s)). Remove it before deploying.`);
    process.exit(1);
  }
  console.log(`No shared credential found in ${dir}.`);
}
