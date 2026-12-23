// ABOUTME: Tests the built-bundle credential check: each way a shared admin credential
// ABOUTME: can reach the browser bundle is found, and a clean bundle passes.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
});
