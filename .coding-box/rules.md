# Coding-Box Rules for divinevideo/divine-relay-manager

## Repository Layout

`divine-relay-manager` combines a React/Vite management UI at the repository root with a Cloudflare Worker backend under `worker/` and shared code under `shared/`.

- `src/`: React/TypeScript management frontend and root Vitest tests.
- `worker/`: Cloudflare Worker API and D1 database tests (has its own `worker/package.json` and `worker/package-lock.json`).
- `shared/`: TypeScript types and helpers shared between root and `worker/`.
- `eslint-rules/`: custom ESLint rules enforced by root `eslint.config.js`.
- `scripts/`: repo verification scripts (`scripts/check-shared-isolation.mjs`) and helper scripts.

## Toolchain and Offline Environment

- Coding-Box runs Node.js 24 while GitHub Actions CI runs Node.js 22; avoid relying on Node 24-only runtime APIs.
- Phase-1 baseline seeding runs `npm ci --ignore-scripts` at the root and `npm --prefix worker ci --legacy-peer-deps --ignore-scripts` in `worker/` (matching `.github/workflows/test.yml`, where `worker/` requires `--legacy-peer-deps` for `@cloudflare/vitest-pool-workers` with Vitest 4).
- Never invoke `npm ci`, `npm install`, or live Cloudflare deployment/health scripts inside Phase-2 checks.

## Verification Order and Fail-Fast Expectations

Declared checks run in order and stop on the first failure:

1. `root-test`: `npm run test` runs `npm run typecheck` (`tsconfig.app.json`, `tsconfig.shared.json`, `scripts/check-shared-isolation.mjs`, `tsconfig.shared.test.json`), `eslint`, `vitest run`, and `vite build --mode development`.
2. `worker-typecheck`: `npm --prefix worker run typecheck` checks TypeScript types in `worker/` (`tsconfig.json` and `tsconfig.test.json`).
3. `worker-test`: `npm --prefix worker run test:run` executes Worker unit tests. (`worker-d1-test` uses `@cloudflare/vitest-pool-workers` / workerd and runs in GitHub Actions CI rather than the offline Phase-2 sandbox.)

Changes under `shared/` trigger both root and `worker/` checks. Run the narrowest relevant test file while iterating, then run the full declared check suite before finishing.

## Protected Files and Change Boundaries

- Never edit protected test suites, shared test helpers (`src/test/**`, `worker/src/test-helpers/**`), check scripts, configs, or lockfiles listed in `protectedTestPaths` (root and `worker/` `package*.json`, `.npmrc`, `eslint.config.js`, `eslint-rules/**`, `vite.config.ts`, `tsconfig*.json`, `worker/tsconfig*.json`, `worker/vitest*.config.ts`, `scripts/check-shared-isolation.mjs`, and pre-existing `*.test.ts(x)` / `worker/test/**` files) to weaken or silence a check; explain any necessary edit in the pull request summary.
- Adding new unit or regression test files under `src/`, `shared/`, or `worker/` is encouraged.
