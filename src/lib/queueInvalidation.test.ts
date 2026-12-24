// ABOUTME: Pins what gets refreshed after anything that can change whether a report is resolved.
// ABOUTME: Both report feeds are filtered by resolution, so both go stale with it.

import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { sourceFiles } from '@/test/sourceFiles';
import { DIRECT_CALL, hasDisallowedDirectCall } from '@/test/resolutionStateScan';
import { invalidateDecisionReads, invalidateResolutionState, RESOLVED_HISTORY_KEY_ROOT } from './queueInvalidation';

describe('invalidateResolutionState', () => {
  it('refreshes the resolution state, the needs-attention feed and resolved history', () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    invalidateResolutionState(queryClient);

    expect(invalidate.mock.calls.map(([filters]) => filters)).toEqual([
      { queryKey: ['resolution-state'] },
      { queryKey: ['reports'] },
      { queryKey: ['reports-resolved'] },
    ]);
    expect(RESOLVED_HISTORY_KEY_ROOT).toBe('reports-resolved');
  });
});

describe('invalidateDecisionReads', () => {
  it.each([['decisions', 'a'.repeat(64)], ['resolution-state'], ['reports'], ['reports-resolved']])(
    'replaces a pending first %s read that started before the decision', async (...queryKey) => {
      const client = new QueryClient();
      let finishOldRead!: (rows: string[]) => void;
      const oldRead = new Promise<string[]>((resolve) => { finishOldRead = resolve; });
      const queryFn = vi.fn().mockReturnValueOnce(oldRead).mockResolvedValue(['new decision']);
      const observer = new QueryObserver(client, { queryKey, queryFn, staleTime: 30_000 });
      const unsubscribe = observer.subscribe(() => {});
      try {
        expect(queryFn).toHaveBeenCalledTimes(1);
        await invalidateDecisionReads(client);
        await vi.waitFor(() => expect(client.getQueryData(queryKey)).toEqual(['new decision']));
        finishOldRead([]);
        await oldRead;
        expect(queryFn).toHaveBeenCalledTimes(2);
        expect(client.getQueryData(queryKey)).toEqual(['new decision']);
      } finally {
        unsubscribe();
        client.clear();
      }
    },
  );
});

// Fixtures keep the matcher's formatting and exemption rules testable
// regardless of which call sites exist in the repository.
describe('the direct-call matcher (fixtures)', () => {
  it('recognizes a single-line direct call', () => {
    expect(DIRECT_CALL.test("queryClient.invalidateQueries({ queryKey: ['resolution-state'] });")).toBe(true);
  });

  it('does not mistake the helper call for a direct one', () => {
    expect(DIRECT_CALL.test('invalidateResolutionState(queryClient);')).toBe(false);
  });

  it('recognizes a multi-line call with a trailing comma', () => {
    const source = "queryClient.invalidateQueries({\n  queryKey: ['resolution-state'],\n});";
    expect(DIRECT_CALL.test(source)).toBe(true);
  });

  it('catches a direct call in the reports screen', () => {
    const source = "queryClient.invalidateQueries({ queryKey: ['resolution-state'] });";
    expect(hasDisallowedDirectCall(source, join('components', 'Reports.tsx'))).toBe(true);
  });

  it('allows the direct call anywhere in the helper file itself', () => {
    const source = "queryClient.invalidateQueries({ queryKey: ['resolution-state'] });";
    expect(hasDisallowedDirectCall(source, join('lib', 'queueInvalidation.ts'))).toBe(false);
  });
});

describe('refreshing resolution state', () => {
  it('finds the direct call in the helper (positive control)', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'lib', 'queueInvalidation.ts'), 'utf8');
    expect(DIRECT_CALL.test(source)).toBe(true);
  });

  it('goes through the helper everywhere else', () => {
    // A handler that refreshes only ['resolution-state'] leaves a newly
    // resolved target in neither view, and a reopened one in both.
    const srcRoot = join(process.cwd(), 'src');
    const offenders = sourceFiles(srcRoot)
      .map(path => relative(srcRoot, path))
      .filter(path => hasDisallowedDirectCall(readFileSync(join(srcRoot, path), 'utf8'), path));

    expect(offenders).toEqual([]);
  });
});
