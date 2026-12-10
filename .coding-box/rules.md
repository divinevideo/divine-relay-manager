# Coding-Box Rules for divinevideo/divine-relay-manager

## Repository Layout

`divine-relay-manager` combines a React/Vite management UI at the repository root with a Cloudflare Worker backend under `worker/` and shared code under `shared/`.

- `src/`: React/TypeScript management frontend and root Vitest tests.
- `worker/`: Cloudflare Worker API and D1 database tests (has its own `worker/package.json` and `worker/package-lock.json`).
- `shared/`: TypeScript types and helpers shared between root and `worker/`.
- `eslint-rules/`: custom ESLint rules enforced by root `eslint.config.js`.

## Toolchain and Offline Environment

- Node.js 24 with separate root and `worker/` npm lockfiles.
- Phase-1 baseline seeding runs `npm ci --ignore-scripts` at the root and `npm --prefix worker ci --legacy-peer-deps --ignore-scripts` in `worker/` (matching `.github/workflows/test.yml`, where `worker/` requires `--legacy-peer-deps` for `@cloudflare/vitest-pool-workers` with Vitest 4).
- Phase-2 coder turns and declared checks run completely offline (`enableInternet: false`) as unprivileged users (`checker` UID 1002) over disposable hardlink workspaces so Vitest/Vite cache writes under `node_modules/.vite` succeed cleanly.
- Never invoke `npm ci`, `npm install`, or live Cloudflare deployment/health scripts inside Phase-2 checks.

## Verification Order and Fail-Fast Expectations

Declared checks run in order and stop on the first failure:

1. `root-test`: `npm run test` runs root Vitest checks.
2. `worker-typecheck`: `npm --prefix worker run typecheck` checks TypeScript types in `worker/`.
3. `worker-test`: `npm --prefix worker run test:run` executes Worker unit tests. (`worker-d1-test` uses `@cloudflare/vitest-pool-workers` / workerd and runs in GitHub Actions CI rather than the offline Phase-2 sandbox.)

Changes under `shared/` trigger both root and `worker/` checks. Run the narrowest relevant test file while iterating, then run the full declared check suite before finishing.

## Protected Files and Change Boundaries

- Never edit protected config or lockfile files (`package.json`, `package-lock.json`, `eslint.config.js`, `tsconfig*.json`, `worker/package.json`, `worker/package-lock.json`, `worker/tsconfig.json`) to weaken or silence a check; explain any necessary edit in the pull request summary.
- Adding new unit or regression test files under `src/` or `worker/` is encouraged and is not blocked by `protectedTestPaths`.
- Keep changes scoped to the issue and avoid editing `.github/workflows/**` or `.coding-box.json` unless explicitly requested.
- Follow Conventional Commit titles (`feat:`, `fix:`, `chore:`, `refactor:`, `test:`, `docs:`) because `.github/workflows/semantic_pr.yml` enforces semantic pull request titles in CI.
