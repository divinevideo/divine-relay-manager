// Regression checks for .github/workflows/deploy.yml so preflight validation,
// environment boundaries, and deploy-step ordering cannot drift silently.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_PATH = join(REPO_ROOT, '.github', 'workflows', 'deploy.yml');
const WORKFLOW_SOURCE = readFileSync(WORKFLOW_PATH, 'utf8');
const ENV_PRODUCTION = readFileSync(join(REPO_ROOT, '.env.production'), 'utf8');

function extractJobBlock(jobName: string): string {
  const lines = WORKFLOW_SOURCE.split('\n');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  if (start === -1) throw new Error(`Job ${jobName} not found in deploy.yml`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[a-z0-9_-]+:$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

// One step of a job block: from its `- name:` line to the next step or the
// comment that introduces it.
function extractStep(jobBlock: string, stepName: string): string {
  const lines = jobBlock.split('\n');
  const start = lines.findIndex((line) => [`- name: ${stepName}`, `name: ${stepName}`].includes(line.trim()));
  if (start === -1) throw new Error(`Step '${stepName}' not found`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {6}(?:- |# )/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function extractStepRunScript(stepName: string): string {
  const lines = WORKFLOW_SOURCE.split('\n');
  const nameIdx = lines.findIndex((line) => [`name: ${stepName}`, `- name: ${stepName}`].includes(line.trim()));
  if (nameIdx === -1) throw new Error(`Step '${stepName}' not found in deploy.yml`);
  const runIdx = lines.findIndex((line, i) => i > nameIdx && /^\s+run:\s*(?:&[a-z0-9_-]+\s*)?\|$/.test(line));
  if (runIdx === -1) throw new Error(`Step '${stepName}' has no multiline run block`);
  const runIndent = lines[runIdx].match(/^(\s*)/)![1].length;
  const bodyLines: string[] = [];
  for (let i = runIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      bodyLines.push('');
      continue;
    }
    const indent = line.match(/^(\s*)/)![1].length;
    if (indent <= runIndent) break;
    bodyLines.push(line.slice(runIndent + 2));
  }
  return bodyLines.join('\n');
}

function runCheckApiProbeAccess(envOverrides: Record<string, string>): { ok: boolean; stderr: string } {
  const script = extractStepRunScript('Check Worker API probe credentials');
  try {
    execFileSync('bash', ['-euo', 'pipefail', '-c', script], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...envOverrides,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    return { ok: true, stderr: '' };
  } catch (err) {
    const e = err as { stderr?: string };
    return { ok: false, stderr: e.stderr ?? '' };
  }
}

// Runs a main-head step with a stub `gh` that reports `head` as the tip of main.
function runMainHeadStep(
  stepName: string,
  { head, sha, attempt }: { head: string; sha: string; attempt: number },
): { ok: boolean; output: string } {
  const script = extractStepRunScript(stepName);
  const dir = mkdtempSync(join(tmpdir(), 'deploy-head-'));
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$STUB_MAIN_HEAD"\n', { mode: 0o755 });
  const outputFile = join(dir, 'github-output');
  writeFileSync(outputFile, '');
  try {
    let ok = true;
    try {
      // GitHub runs a step with no `shell:` as `bash -e`.
      execFileSync('bash', ['-e', '-c', script], {
        env: {
          PATH: `${dir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          STUB_MAIN_HEAD: head,
          RUN_SHA: sha,
          RUN_ATTEMPT: String(attempt),
          REPO: 'owner/repo',
          GITHUB_OUTPUT: outputFile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
      });
    } catch {
      ok = false;
    }
    return { ok, output: readFileSync(outputFile, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

describe('.github/workflows/deploy.yml', () => {
  it('waits for tests and preflight before deploying staging, production, and Pages in order', () => {
    for (const [job, dependency] of [
      ['preflight', 'checks'],
      ['deploy-staging', 'preflight'],
      ['deploy-production', 'deploy-staging'],
      ['deploy-pages', 'deploy-production'],
    ]) {
      expect(extractJobBlock(job), job).toMatch(new RegExp(`^ {4}needs: ${dependency}$`, 'm'));
    }
  });

  it('scopes all deploy jobs to the production GitHub Environment and sets timeout-minutes', () => {
    for (const job of ['preflight', 'deploy-staging', 'deploy-production', 'deploy-pages']) {
      const block = extractJobBlock(job);
      expect(block, `${job} must use environment: production`).toMatch(/^\s{4}environment:\s+production$/m);
      expect(block, `${job} must set timeout-minutes`).toMatch(/^\s{4}timeout-minutes:\s+\d+$/m);
    }
  });

  it('pins cloudflare/wrangler-action to a full commit SHA', () => {
    const uses = [...WORKFLOW_SOURCE.matchAll(/uses:\s+(cloudflare\/wrangler-action@\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBe(3);
    for (const ref of uses) {
      expect(ref).toMatch(/^cloudflare\/wrangler-action@[0-9a-f]{40}$/);
    }
  });

  it('installs Worker dependencies before building the frontend bundle in deploy-pages', () => {
    const pagesJob = extractJobBlock('deploy-pages');
    const workerInstallPos = pagesJob.indexOf('name: Worker install');
    const buildFrontendPos = pagesJob.indexOf('name: Build frontend');
    expect(workerInstallPos).toBeGreaterThan(-1);
    expect(buildFrontendPos).toBeGreaterThan(-1);
    expect(workerInstallPos).toBeLessThan(buildFrontendPos);
  });

  it('never passes shared credentials into the frontend build', () => {
    expect(WORKFLOW_SOURCE).not.toMatch(/VITE_CF_ACCESS_/);
    expect(WORKFLOW_SOURCE).not.toMatch(/VITE_ADMIN_API_KEY/);
    const pages = extractJobBlock('deploy-pages');
    const buildStep = extractStep(pages, 'Build frontend');
    expect(buildStep).not.toMatch(/^\s+env:/m);
    const preflight = extractJobBlock('preflight');
    const preflightBuildStep = extractStep(preflight, 'Production build check');
    expect(preflightBuildStep).not.toMatch(/^\s+env:/m);
  });

  it('verifies the built bundle contains no shared credentials in preflight and before Pages upload', () => {
    const preflight = extractJobBlock('preflight');
    const preflightBuildPos = preflight.indexOf('- name: Production build check');
    const preflightBundleCheckPos = preflight.indexOf('- &check-bundle-shared-auth');
    expect(preflightBuildPos).toBeGreaterThan(-1);
    expect(preflightBundleCheckPos).toBeGreaterThan(preflightBuildPos);

    const bundleCheckStep = extractStep(preflight, 'Verify bundle has no shared credentials');
    expect(bundleCheckStep).toContain('run: node scripts/check-bundle-for-shared-auth.ts dist');
    for (const secretName of [
      'RELAY_ADMIN_UI_ACCESS_CLIENT_ID',
      'RELAY_ADMIN_UI_ACCESS_CLIENT_SECRET',
      'CF_ACCESS_CLIENT_ID',
      'CF_ACCESS_CLIENT_SECRET',
    ]) {
      expect(bundleCheckStep).toContain(`${secretName}: \${{ secrets.${secretName} }}`);
    }

    const pages = extractJobBlock('deploy-pages');
    const buildPos = pages.indexOf('- name: Build frontend');
    const bundleCheckPos = pages.indexOf('- *check-bundle-shared-auth');
    const uploadPos = pages.indexOf('- name: Deploy Pages site');
    expect(buildPos).toBeGreaterThan(-1);
    expect(bundleCheckPos).toBeGreaterThan(buildPos);
    expect(uploadPos).toBeGreaterThan(bundleCheckPos);
  });

  it('verifies Pages Access protection in preflight and deploy-pages', () => {
    const preflight = extractJobBlock('preflight');
    const pages = extractJobBlock('deploy-pages');
    expect(preflight).toContain('&check-pages-access');
    expect(pages).toContain('*check-pages-access');
    expect(preflight).toContain('00000000.${PAGES_PROJECT}.pages.dev');
  });

  it('probes each Worker API with the Access service token after each Worker deploy and before Pages', () => {
    const probes: Array<[string, string, string]> = [
      ['deploy-staging', 'Verify staging Worker API access', 'VITE_STAGING_API_URL'],
      ['deploy-production', 'Verify production Worker API access', 'VITE_PROD_API_URL'],
      ['deploy-pages', 'Verify staging Worker API access', 'VITE_STAGING_API_URL'],
      ['deploy-pages', 'Verify production Worker API access', 'VITE_PROD_API_URL'],
    ];
    for (const [job, stepName, envKey] of probes) {
      const jobBlock = extractJobBlock(job);
      const step = extractStep(jobBlock, stepName);
      expect(step, `${job}: ${stepName}`).toContain(`API_ENV_KEY: ${envKey}`);
      expect(step, `${job}: ${stepName}`).toContain(
        'CF_ACCESS_CLIENT_ID: ${{ secrets.CF_ACCESS_CLIENT_ID }}',
      );
      expect(step, `${job}: ${stepName}`).toContain(
        'CF_ACCESS_CLIENT_SECRET: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}',
      );
      expect(step, `${job}: ${stepName}`).toMatch(/run: [&*]probe-worker-api\b/);
      expect(ENV_PRODUCTION, `.env.production must define ${envKey}`).toMatch(new RegExp(`^${envKey}=https://\\S+$`, 'm'));
    }

    const staging = extractJobBlock('deploy-staging');
    expect(staging.indexOf('- name: Verify staging Worker API access')).toBeGreaterThan(
      staging.indexOf('- name: Deploy staging Worker'),
    );
    const prod = extractJobBlock('deploy-production');
    expect(prod.indexOf('- name: Verify production Worker API access')).toBeGreaterThan(
      prod.indexOf('- name: Deploy production Worker'),
    );
  });

  it('runs every Pages pre-upload check before the bundle is built and uploaded', () => {
    const pages = extractJobBlock('deploy-pages');
    const build = pages.indexOf('- name: Build frontend');
    const bundleCheck = pages.indexOf('- *check-bundle-shared-auth');
    const upload = pages.indexOf('- name: Deploy Pages site');
    expect(build).toBeGreaterThan(-1);
    expect(bundleCheck).toBeGreaterThan(build);
    expect(upload).toBeGreaterThan(bundleCheck);
    for (const check of [
      '- *check-api-probe-access',
      '- *check-pages-target',
      '- *check-pages-access',
      '- name: Verify staging Worker API access',
      '- name: Verify production Worker API access',
    ]) {
      const pos = pages.indexOf(check);
      expect(pos, `${check} must be in deploy-pages`).toBeGreaterThan(-1);
      expect(pos, `${check} must run before Build frontend`).toBeLessThan(build);
    }
  });

  it('skips the staging deploy and every later job when a push is superseded', () => {
    const staging = extractJobBlock('deploy-staging');
    expect(staging).toContain('superseded: ${{ steps.freshness.outputs.superseded }}');
    for (const stepName of ['Deploy staging Worker', 'Verify staging Worker deployment', 'Verify staging Worker API access']) {
      expect(extractStep(staging, stepName), stepName).toContain("if: steps.freshness.outputs.superseded != 'true'");
    }
    expect(extractJobBlock('deploy-production')).toMatch(/^ {4}if: needs\.deploy-staging\.outputs\.superseded != 'true'$/m);
  });

  describe('main head checks', () => {
    it('deploys when the run is for the tip of main', () => {
      const result = runMainHeadStep('Check main head', { head: SHA_A, sha: SHA_A, attempt: 1 });
      expect(result.ok).toBe(true);
      expect(result.output).toBe('superseded=false\n');
    });

    it('skips a superseded first attempt without failing the run', () => {
      const result = runMainHeadStep('Check main head', { head: SHA_B, sha: SHA_A, attempt: 1 });
      expect(result.ok).toBe(true);
      expect(result.output).toBe('superseded=true\n');
    });

    it('fails a rerun of an older commit', () => {
      const result = runMainHeadStep('Check main head', { head: SHA_B, sha: SHA_A, attempt: 2 });
      expect(result.ok).toBe(false);
      expect(result.output).toBe('');
    });

    it('refuses a stale partial rerun in the later jobs', () => {
      expect(runMainHeadStep('Refuse stale rerun', { head: SHA_B, sha: SHA_A, attempt: 2 }).ok).toBe(false);
      expect(runMainHeadStep('Refuse stale rerun', { head: SHA_A, sha: SHA_A, attempt: 2 }).ok).toBe(true);
    });
  });

  it('retries transient curl errors when polling Pages deployment status', () => {
    const pages = extractJobBlock('deploy-pages');
    expect(pages).toMatch(/curl\s+-fsS\s+--max-time\s+\d+\s+--retry\s+\d+\s+--retry-all-errors/);
  });

  describe('Check Worker API probe credentials (.trim())', () => {
    it.each([
      ['empty id', { CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: 'secret' }],
      ['space-only id', { CF_ACCESS_CLIENT_ID: '   ', CF_ACCESS_CLIENT_SECRET: 'secret' }],
      ['tab-only id', { CF_ACCESS_CLIENT_ID: '\t', CF_ACCESS_CLIENT_SECRET: 'secret' }],
      ['newline-only secret', { CF_ACCESS_CLIENT_ID: 'id.access', CF_ACCESS_CLIENT_SECRET: '\n' }],
      ['mixed whitespace secret', { CF_ACCESS_CLIENT_ID: 'id.access', CF_ACCESS_CLIENT_SECRET: ' \t\r\n ' }],
    ])('rejects %s before any Worker deploys', (_label, env) => {
      const result = runCheckApiProbeAccess(env);
      expect(result.ok).toBe(false);
    });

    it('accepts non-blank Worker API probe credentials', () => {
      const result = runCheckApiProbeAccess({
        CF_ACCESS_CLIENT_ID: 'probe.access',
        CF_ACCESS_CLIENT_SECRET: 'probe-secret',
      });
      expect(result.ok).toBe(true);
    });
  });
});
