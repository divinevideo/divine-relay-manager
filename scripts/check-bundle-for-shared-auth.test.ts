// ABOUTME: Tests the built-bundle credential check: each way a shared admin credential
// ABOUTME: can reach the browser bundle is found, and a clean bundle passes.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findBundleCredentials } from './check-bundle-for-shared-auth';

let dist: string;
beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'bundle-check-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<script src="/assets/index.js"></script>');
  // A sha256 and an event id: 64 hex characters that are not credentials.
  writeFileSync(join(dist, 'assets', 'index.js'), `const h="${'a'.repeat(64)}";fetch("/api/info");`);
});
afterEach(() => { rmSync(dist, { recursive: true, force: true }); });

const add = (name: string, text: string) => writeFileSync(join(dist, 'assets', name), text);

describe('findBundleCredentials', () => {
  it('passes a bundle with no credential in it', () => {
    expect(findBundleCredentials(dist)).toEqual([]);
  });

  it.each([
    ['the Access secret header', 'h["CF-Access-Client-Secret"]=x'],
    ['the Access client id header', 'h["CF-Access-Client-Id"]=x'],
    ['the admin key header', 'h["X-Admin-Key"]="secret"'],
    ['an Access client id', `const id="${'0123456789abcdef'.repeat(2)}.access"`],
    ['the Access env names', 'import.meta.env.VITE_CF_ACCESS_CLIENT_SECRET'],
    ['the admin key env name', 'import.meta.env.VITE_ADMIN_API_KEY'],
  ])('finds %s', (_what, text) => {
    add('chunk.js', text);
    expect(findBundleCredentials(dist)).toEqual([expect.objectContaining({ file: join('assets', 'chunk.js') })]);
  });

  it('finds a known secret value without saying what it is', () => {
    add('chunk.js', 'x="s3cret-value-from-ci"');
    const findings = findBundleCredentials(dist, { secretValues: ['s3cret-value-from-ci', ''] });
    expect(findings).toEqual([{ file: join('assets', 'chunk.js'), reason: 'a known secret value' }]);
    expect(JSON.stringify(findings)).not.toContain('s3cret');
  });

  it('looks in source maps and HTML too', () => {
    add('index.js.map', '"CF-Access-Client-Secret"');
    writeFileSync(join(dist, '404.html'), 'VITE_CF_ACCESS_CLIENT_ID');
    expect(findBundleCredentials(dist).map((f) => f.file).sort()).toEqual(['404.html', join('assets', 'index.js.map')]);
  });

  it('refuses a folder that is not there, rather than passing it', () => {
    expect(() => findBundleCredentials(join(dist, 'missing'))).toThrow(/missing/);
  });

  it('refuses a folder with nothing it can scan, rather than passing it', () => {
    const empty = join(dist, 'empty');
    mkdirSync(empty);
    writeFileSync(join(empty, 'notes.txt'), 'not a bundle');
    expect(() => findBundleCredentials(empty)).toThrow(/no \.js, \.map or \.html/);
  });
});

describe('the command line', () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'check-bundle-for-shared-auth.ts');
  const run = (entry: string, dir: string, extraEnv: Record<string, string> = {}) =>
    spawnSync(process.execPath, [entry, dir], { encoding: 'utf8', env: { PATH: process.env.PATH, ...extraEnv } });

  it('exits 1 on a bundle carrying a credential', () => {
    add('chunk.js', 'h["CF-Access-Client-Secret"]=x');
    const result = run(script, dist);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CF-Access-Client-Secret header');
  });

  it.each([
    ['RELAY_ADMIN_UI_ACCESS_CLIENT_SECRET', 'retired-ui-token-value'],
    ['CF_ACCESS_CLIENT_SECRET', 'api-probe-token-value'],
  ])('exits 1 when %s appears in the bundle without printing the secret', (envVar, secret) => {
    add('chunk.js', `const x="${secret}";`);
    const result = run(script, dist, { [envVar]: secret });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('a known secret value');
    expect(result.stderr).not.toContain(secret);
  });

  it('still checks when run through a symlink', () => {
    add('chunk.js', 'h["CF-Access-Client-Secret"]=x');
    const link = join(dist, 'linked-check.ts');
    symlinkSync(script, link);
    expect(run(link, dist).status).toBe(1);
  });

  it('exits 0 on a clean bundle', () => {
    const result = run(script, dist);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('No shared credential found');
  });

  it.each([
    ['a missing folder', () => join(dist, 'missing')],
    ['a folder with nothing to scan', () => {
      const empty = join(dist, 'empty');
      mkdirSync(empty);
      writeFileSync(join(empty, 'notes.txt'), 'not a bundle');
      return empty;
    }],
  ])('exits 2 on %s, saying why', (_what, folder) => {
    const result = run(script, folder());
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Bundle folder .* (does not exist|holds no)/);
  });
});
