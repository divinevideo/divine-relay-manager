import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useAdminApi, type ModeratorApi } from './useAdminApi';
import { onAccountAction } from '@/lib/accountNoticeRefresh';

// useAdminApi binds apiUrl onto each adminApi function. That binding is a hand
// written argument list per function, so an argument added downstream is
// silently dropped here unless the wrapper is updated too -- and TypeScript
// cannot see it, because the wrapper's own signature still declares the
// parameter it forgot to pass on. Component tests mock this hook wholesale, so
// nothing else exercises the real wrapper.

const API_URL = 'https://api.example';

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ config: { apiUrl: API_URL, relayUrl: 'wss://relay.example' } }),
}));

const deleteDecisions = vi.hoisted(() => vi.fn());
const getDecisions = vi.hoisted(() => vi.fn());
const fetchResolutionState = vi.hoisted(() => vi.fn());
const fetchResolutionLabelTargets = vi.hoisted(() => vi.fn());
const listSuspendedPubkeys = vi.hoisted(() => vi.fn());
const previewSuspensionMessage = vi.hoisted(() => vi.fn());
const bulkModerate = vi.hoisted(() => vi.fn());
const getBulkKindCounts = vi.hoisted(() => vi.fn());
const getBulkJobNotes = vi.hoisted(() => vi.fn());
const moderateMedia = vi.hoisted(() => vi.fn());
const getAgeReviewBulkNotesJob = vi.hoisted(() => vi.fn());
const fetchReportsNeedingAttention = vi.hoisted(() => vi.fn());
const fetchResolvedReportsPage = vi.hoisted(() => vi.fn());
const searchAgeReviewCases = vi.hoisted(() => vi.fn());
const getAccountNotices = vi.hoisted(() => vi.fn());
const banPubkey = vi.hoisted(() => vi.fn());
const allowPubkey = vi.hoisted(() => vi.fn());
const unbanPubkey = vi.hoisted(() => vi.fn());
const suspendPubkey = vi.hoisted(() => vi.fn());
const changeSuspensionEnd = vi.hoisted(() => vi.fn());
const unsuspendPubkey = vi.hoisted(() => vi.fn());
const callRelayRpc = vi.hoisted(() => vi.fn());
const moderateAction = vi.hoisted(() => vi.fn());
const publishLabelAndBan = vi.hoisted(() => vi.fn());
vi.mock('@/lib/adminApi', async (orig) => ({
  ...(await orig<typeof import('@/lib/adminApi')>()),
  deleteDecisions,
  getDecisions,
  fetchResolutionState,
  fetchResolutionLabelTargets,
  listSuspendedPubkeys,
  previewSuspensionMessage,
  bulkModerate,
  getBulkKindCounts,
  getBulkJobNotes,
  moderateMedia,
  getAgeReviewBulkNotesJob,
  fetchReportsNeedingAttention,
  fetchResolvedReportsPage,
  searchAgeReviewCases,
  getAccountNotices,
  banPubkey,
  allowPubkey,
  unbanPubkey,
  suspendPubkey,
  changeSuspensionEnd,
  unsuspendPubkey,
  callRelayRpc,
  moderateAction,
  publishLabelAndBan,
}));

describe('useAdminApi', () => {
  it('forwards the account and the suspension to previewSuspensionMessage', () => {
    const { result } = renderHook(() => useAdminApi());
    const suspension = { duration: null, message: { reason: 'other' as const, note: 'Invented.' } };

    result.current.previewSuspensionMessage('c'.repeat(64), suspension);

    expect(previewSuspensionMessage).toHaveBeenCalledWith(API_URL, 'c'.repeat(64), suspension);
  });

  // A dropped `from` turns a guarded restore into an unguarded one: the
  // worker only checks the file's current state when `from` arrives.
  it('forwards the expected current state to moderateMedia', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.asModerator('tok').moderateMedia('f'.repeat(64), 'SAFE', 'r', 'QUARANTINE', 'a'.repeat(64));

    // The account, too: dropped, the worker's account check never runs.
    expect(moderateMedia).toHaveBeenCalledWith(API_URL, 'f'.repeat(64), 'SAFE', 'r', 'QUARANTINE', 'a'.repeat(64), { loginToken: 'tok' });
  });

  it('forwards the pubkey to getAccountNotices', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.getAccountNotices('d'.repeat(64));

    expect(getAccountNotices).toHaveBeenCalledWith(API_URL, 'd'.repeat(64));
  });

  it('forwards the query to the age-review case search', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.searchAgeReviewCases('skater');

    expect(searchAgeReviewCases).toHaveBeenCalledWith(API_URL, 'skater');
  });

  it("forwards the case id to the case's kept-notes read", () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.getAgeReviewBulkNotesJob('case-1');

    expect(getAgeReviewBulkNotesJob).toHaveBeenCalledWith(API_URL, 'case-1');
  });

  // A dropped page cursor reads the first page of a job's notes forever.
  it('forwards the notes page cursor to adminApi', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.getBulkJobNotes('job-1', '42');

    expect(getBulkJobNotes).toHaveBeenCalledWith(API_URL, 'job-1', '42');
  });

  it('forwards the reopen target type through to adminApi', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.asModerator('tok').deleteDecisions('abc', 'pubkey');

    expect(deleteDecisions).toHaveBeenCalledWith(API_URL, 'abc', 'pubkey', { loginToken: 'tok' });
  });

  it('forwards an address target type on reopen', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.asModerator('tok').deleteDecisions('30005:x:d', 'address');

    expect(deleteDecisions).toHaveBeenCalledWith(API_URL, '30005:x:d', 'address', { loginToken: 'tok' });
  });

  it('forwards the target type on a decisions read', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.getDecisions('30005:x:d', 'address');

    expect(getDecisions).toHaveBeenCalledWith(API_URL, '30005:x:d', 'address');
  });

  it('leaves the target type undefined when the caller omits it', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.asModerator('tok').deleteDecisions('abc');

    expect(deleteDecisions).toHaveBeenCalledWith(API_URL, 'abc', undefined, { loginToken: 'tok' });
  });

  // Both resolution sources are read with a timeout, and both are subtractive:
  // a wrapper that drops timeoutMs leaves the query on the default, which on a
  // cold worker is long enough to look like a hang rather than a failed source.
  it('forwards the read timeout to the resolution-state fetch', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.fetchResolutionState({ timeoutMs: 4000 });

    expect(fetchResolutionState).toHaveBeenCalledWith(API_URL, { timeoutMs: 4000 });
  });

  it('forwards the read timeout to the resolution-label-targets fetch', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.fetchResolutionLabelTargets({ timeoutMs: 4000 });

    expect(fetchResolutionLabelTargets).toHaveBeenCalledWith(API_URL, { timeoutMs: 4000 });
  });

  // listSuspendedPubkeys was the one relay list read with no timeout option at
  // all, so it gave up on a different schedule from its two siblings. It has one
  // now, and this pins that the wrapper actually passes it on.
  it('forwards the read timeout to the suspended-pubkeys read', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.listSuspendedPubkeys({ timeoutMs: 4000 });

    expect(listSuspendedPubkeys).toHaveBeenCalledWith(API_URL, { timeoutMs: 4000 });
  });

  // A dropped kind gets the by-kind delete refused (400); a dropped report or
  // login loses the attribution.
  it('forwards the kind, report and login to the bulk enqueue', () => {
    const { result } = renderHook(() => useAdminApi());
    const options = { kind: 7, reportId: 'e'.repeat(64) };

    result.current.asModerator('tok').bulkModerate('abc', 'delete-kind', 'spam', options);

    expect(bulkModerate).toHaveBeenCalledWith(API_URL, 'abc', 'delete-kind', 'spam', options, { loginToken: 'tok' });
  });

  it('forwards the pubkey to the kind-count read', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.getBulkKindCounts('abc');

    expect(getBulkKindCounts).toHaveBeenCalledWith(API_URL, 'abc');
  });

  // The history pager passes a cursor and a page size on every read. Dropped
  // here, every Load more would re-read the first page.
  it('forwards the cursor and page size to the resolved-history read', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.fetchResolvedReportsPage({ cursor: 1751000000, limit: 200 });

    expect(fetchResolvedReportsPage).toHaveBeenCalledWith(API_URL, { cursor: 1751000000, limit: 200 });
  });

  it('binds the needs-attention read to the current environment', () => {
    const { result } = renderHook(() => useAdminApi());

    result.current.fetchReportsNeedingAttention();

    expect(fetchReportsNeedingAttention).toHaveBeenCalledWith(API_URL);
  });


  // The worker records each account message after its response, so an open messages list re-reads
  // for a while after every action that can send one (useAccountNotices).
  describe('account actions that send a message', () => {
    const PK = 'AB'.repeat(32);
    const pk = PK.toLowerCase();
    const cases: [string, (api: ModeratorApi) => Promise<unknown>][] = [
      ['banPubkey', api => api.banPubkey(PK, 'r')],
      ['allowPubkey', api => api.allowPubkey(PK)],
      ['unbanPubkey', api => api.unbanPubkey(PK)],
      ['suspendPubkey', api => api.suspendPubkey(PK, 'r', null)],
      ['changeSuspensionEnd', api => api.changeSuspensionEnd(PK, '7d' as never)],
      ['unsuspendPubkey', api => api.unsuspendPubkey(PK)],
      ['callRelayRpc banpubkey', api => api.callRelayRpc('banpubkey', [PK, 'r'])],
      ['callRelayRpc unbanpubkey', api => api.callRelayRpc('unbanpubkey', [PK])],
      ['callRelayRpc suspendpubkey', api => api.callRelayRpc('suspendpubkey', [PK])],
      ['callRelayRpc unsuspendpubkey', api => api.callRelayRpc('unsuspendpubkey', [PK])],
      ['moderateAction ban_pubkey', api => api.moderateAction({ action: 'ban_pubkey', pubkey: PK })],
      ['moderateAction allow_pubkey', api => api.moderateAction({ action: 'allow_pubkey', pubkey: PK })],
      ['publishLabelAndBan with a ban', api => api.publishLabelAndBan({
        targetType: 'pubkey', targetValue: PK, namespace: 'n', labels: ['l'], shouldBan: true,
      })],
    ];

    it.each(cases)('%s says the account was acted on once it settles', async (_name, call) => {
      for (const f of [banPubkey, allowPubkey, unbanPubkey, suspendPubkey, changeSuspensionEnd, unsuspendPubkey,
        callRelayRpc, moderateAction, publishLabelAndBan]) f.mockResolvedValue({});
      const listener = vi.fn();
      const stop = onAccountAction(listener);
      const { result } = renderHook(() => useAdminApi());
      try {
        const pending = call(result.current.asModerator('tok'));
        expect(listener).not.toHaveBeenCalled();
        await pending;
        expect(listener).toHaveBeenCalledWith(pk);
      } finally {
        stop();
      }
    });

    // A request that failed in the browser may still have run on the worker.
    it('says so after a failed action too, and still rejects', async () => {
      const boom = new Error('boom');
      banPubkey.mockRejectedValue(boom);
      const listener = vi.fn();
      const stop = onAccountAction(listener);
      const { result } = renderHook(() => useAdminApi());
      try {
        await expect(result.current.asModerator('tok').banPubkey(PK)).rejects.toBe(boom);
        expect(listener).toHaveBeenCalledWith(pk);
      } finally {
        stop();
      }
    });

    it.each([
      ['a relay read', (api: ModeratorApi) => api.callRelayRpc('listbannedpubkeys')],
      ['an event action', (api: ModeratorApi) => api.moderateAction({ action: 'delete_event', eventId: 'e'.repeat(64) })],
      ['a label without a ban', (api: ModeratorApi) => api.publishLabelAndBan({
        targetType: 'pubkey', targetValue: PK, namespace: 'n', labels: ['l'],
      })],
    ])('%s does not', async (_name, call) => {
      callRelayRpc.mockResolvedValue({});
      moderateAction.mockResolvedValue({});
      publishLabelAndBan.mockResolvedValue({});
      const listener = vi.fn();
      const stop = onAccountAction(listener);
      const { result } = renderHook(() => useAdminApi());
      try {
        await call(result.current.asModerator('tok'));
        expect(listener).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    });
  });
});
