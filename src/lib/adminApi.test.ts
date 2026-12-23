// ABOUTME: Tests for the Divine Relay Admin API client
// ABOUTME: Covers signing, publishing, moderation actions, post-action verification, and NIP-86 RPC

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { unbanOutcomeToast } from './unbanOutcomeToast';
import { SUSPENSION_END_UNAVAILABLE } from './suspensionEndText';
import { subscribeModeratorLoginRequired } from './moderatorLoginRequired';
import {
  fetchResolutionState,
  fetchResolutionLabelTargets,
  getWorkerInfo,
  getAccountStatus,
  publishEvent,
  moderateAction,
  deleteEvent,
  hideEvent,
  restoreEvent,
  allowPubkey,
  callRelayRpc,
  banEvent,
  allowEvent,
  banPubkey,
  unbanPubkey,
  isSuspensionChanged,
  listBannedPubkeys,
  listBannedEvents,
  listSuspendedPubkeys,
  fetchReportsByTarget,
  fetchReportsNeedingAttention,
  fetchResolvedReportsPage,
  fetchResolutionLabels,
  publishLabel,
  publishLabelAndBan,
  markAsReviewed,
  moderateMedia,
  deleteMedia,
  checkMediaStatus,
  readMediaStatus,
  getAgeReviewBulkNotesJob,
  getBulkJobNotes,
  verifyAgeRestricted,
  verifyPubkeyBanned,
  verifyPubkeyUnbanned,
  verifyEventDeleted,
  logDecision,
  getDecisions,
  getAllDecisions,
  deleteDecisions,
  extractMediaHashes,
  isBlockedMediaAction,
  updateAgeReviewCase,
  getAgeReviewCaseCounts,
  searchAgeReviewCases,
  bulkModerate,
  getBulkJobStatus,
  getBulkKindCounts,
  getLinkedTickets,
  closeTicket,
  confirmAutoHide,
  decideSexualQuarantine,
  suspendPubkey,
  unsuspendPubkey,
  previewSuspensionMessage,
  previewFailureFrom,
  ApiError,
  BanNotConfirmedError,
  type UnsignedEvent,
  type ApiResponse,
  type LabelParams,
  type ModerationAction,
  type MediaStatusAction,
} from './adminApi';
import { KIND_COUNTS_REQUEST_TIMEOUT_MS } from '../../shared/bulk-moderation';
import { getReportTarget, reportTargetKey } from '../../shared/report-target';

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Test API URL
const API_URL = 'https://test-api.example.com';
const RELAY_URL = 'wss://relay.test.example.com';

/** Minimal WebSocket double whose behaviour each test drives explicitly. */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  send() { /* the tests drive responses directly */ }
  close() { this.closed = true; }
}

describe('adminApi', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  describe('searchAgeReviewCases', () => {
    it('POSTs the query in the body without putting it in the URL', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, cases: [], truncated: false }) });

      const result = await searchAgeReviewCases(API_URL, 'a b&c');

      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/age-review/search`,
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ q: 'a b&c' }) }),
      );
      expect(result).toMatchObject({ success: true, truncated: false });
    });
  });

  describe('getAgeReviewCaseCounts', () => {
    it('GETs /api/age-review/counts with no query when no band is given', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, by_state: {} }) });

      const result = await getAgeReviewCaseCounts(API_URL);

      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/age-review/counts`,
        expect.objectContaining({ method: 'GET' }),
      );
      expect(result).toMatchObject({ success: true });
    });

    it('appends the age_band query param when a band is given', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, by_state: { cleared: 3 } }) });

      await getAgeReviewCaseCounts(API_URL, { age_band: 'under_13' });

      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/age-review/counts?age_band=under_13`,
        expect.objectContaining({ method: 'GET' }),
      );
    });
  });

  describe('getAccountStatus', () => {
    it('escapes path separators in the pubkey', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: false }) });
      await getAccountStatus(API_URL, '../info');
      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/account-status/..%2Finfo`,
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('GETs /api/account-status/:pubkey and returns the parsed status', async () => {
      const pubkey = 'a'.repeat(64);
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          verified_minor: true,
          verified_minor_at: '2026-06-30T12:00:00Z',
        }),
      });

      const result = await getAccountStatus(API_URL, pubkey);

      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/account-status/${pubkey}`,
        expect.objectContaining({ method: 'GET' }),
      );
      expect(result).toMatchObject({ success: true, verified_minor: true });
    });
  });

  describe('apiRequest (via getWorkerInfo)', () => {
    it('should make GET request with correct headers', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, pubkey: 'abc123' }),
      });

      await getWorkerInfo(API_URL);

      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/info`,
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
        })
      );
    });

    it('should make POST request with correct headers and body', async () => {
      const event: UnsignedEvent = { kind: 1985, content: 'test' };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await publishEvent(API_URL, event);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/publish'),
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(event),
        })
      );
    });

    it('should throw ApiError on non-ok response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        json: async () => ({}),
      });

      await expect(getWorkerInfo(API_URL)).rejects.toThrow('HTTP 404: Not Found');
    });

    it('should parse JSON response', async () => {
      const mockData = { success: true, pubkey: 'test123', npub: 'npub123' };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockData,
      });

      const result = await getWorkerInfo(API_URL);

      expect(result).toEqual(mockData);
    });

    it('a read (GET) timeout says could-not-reach, not may-have-applied', async () => {
      // A timed-out read mutated nothing, so "may have applied" would be wrong;
      // the moderator should just retry.
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));

      await expect(getWorkerInfo(API_URL)).rejects.toThrow(
        /Request to \/api\/info timed out after 30s\. Could not reach the relay\. Try again\./,
      );
    });

    it('marks a timeout with code "timeout", so a caller can word a slow read itself', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));

      const error = await getBulkKindCounts(API_URL, 'a'.repeat(64)).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe('timeout');
      // The worker's count budget is checked against this same constant.
      expect((error as ApiError).message).toContain(`after ${KIND_COUNTS_REQUEST_TIMEOUT_MS / 1000}s`);
    });

    it('a write (POST) timeout says the action may still have applied', async () => {
      // A timed-out write can still land on the relay even though we stopped
      // waiting, so the moderator must re-check rather than blindly retry.
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));

      await expect(
        moderateAction(API_URL, { action: 'ban_pubkey', pubkey: 'p'.repeat(64) }),
      ).rejects.toThrow(
        /Request to \/api\/moderate timed out after 30s\. The action may still have applied\. Re-check before retrying\./,
      );
    });

    it('a stalled response BODY (headers sent, body never finishes) still maps to the friendly timeout copy', async () => {
      // A relay that sends headers then stalls the body aborts during
      // response.json(), AFTER fetch() resolved. Without bounding the read this
      // surfaced as a raw TimeoutError that skipped the "may have applied" copy.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => { throw new DOMException('timed out', 'TimeoutError'); },
      });

      await expect(
        moderateAction(API_URL, { action: 'ban_pubkey', pubkey: 'p'.repeat(64) }),
      ).rejects.toThrow(
        /Request to \/api\/moderate timed out after 30s\. The action may still have applied\. Re-check before retrying\./,
      );
    });

    it('bulkModerate (async enqueue) uses the default 30s bound, like other calls', async () => {
      // The async job model replaced the old 180s bulk bound: bulkModerate now just
      // enqueues a job and returns a jobId immediately, so it carries no special
      // timeout — the long-running work moved to the queue consumer.
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, jobId: 'job-1' }),
      });
      await bulkModerate(API_URL, 'a'.repeat(64), 'age-restrict-all');
      expect(timeoutSpy).toHaveBeenLastCalledWith(30_000);

      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });
      await getWorkerInfo(API_URL);
      expect(timeoutSpy).toHaveBeenLastCalledWith(30_000);
      timeoutSpy.mockRestore();
    });

    it('surfaces a JSON error body (409 version_conflict) as structured ApiError fields', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({
          error: 'Case was modified by another request',
          code: 'version_conflict',
          current_version: 3,
        }),
      });

      expect.assertions(5);
      try {
        await updateAgeReviewCase(API_URL, 'case-1', { state: 'cleared' });
      } catch (e) {
        const err = e as ApiError;
        expect(err).toBeInstanceOf(ApiError);
        expect(err.message).toBe('Case was modified by another request'); // not opaque "HTTP 409:"
        expect(err.statusCode).toBe(409);
        expect(err.code).toBe('version_conflict');
        expect(err.currentVersion).toBe(3);
      }
    });

    it('returns the enforcement object (not throws) on a 207 partial-enforcement response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true, // fetch sets ok=true across the whole 2xx range, including 207
        status: 207,
        json: async () => ({
          success: false,
          case: { id: 'case-1' },
          enforcementComplete: false,
          enforcement: { relay: 'failed', bulk: 'ok', keycast: 'ok' },
        }),
      });

      const res = await updateAgeReviewCase(API_URL, 'case-1', { state: 'restricted_pending_user_response' });
      expect(res.enforcementComplete).toBe(false);
      expect(res.enforcement?.relay).toBe('failed');
    });
  });

  describe('getWorkerInfo', () => {
    it('should call /api/info endpoint', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, pubkey: 'abc' }),
      });

      await getWorkerInfo(API_URL);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/info'),
        expect.objectContaining({ method: 'GET' })
      );
    });

    it('should return info response with pubkey and npub', async () => {
      const mockInfo = { success: true, pubkey: 'abc123', npub: 'npub123', relay: 'wss://relay.test' };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockInfo,
      });

      const result = await getWorkerInfo(API_URL);

      expect(result).toEqual(mockInfo);
    });
  });

  describe('publishEvent', () => {
    it('should POST to /api/publish with event data', async () => {
      const event: UnsignedEvent = {
        kind: 1985,
        content: 'Hello world',
        tags: [['t', 'test']],
        created_at: 1234567890,
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, event: { id: 'event123' } }),
      });

      await publishEvent(API_URL, event);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/publish'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(event),
        })
      );
    });

    it('should throw ApiError on unsuccessful response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: false, error: 'Invalid event' }),
      });

      await expect(publishEvent(API_URL, { kind: 1985, content: 'test' })).rejects.toThrow('Invalid event');
    });

    it('should return successful response', async () => {
      const mockResponse: ApiResponse = { success: true, event: { id: 'abc123' } };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse,
      });

      const result = await publishEvent(API_URL, { kind: 1985, content: 'test' });

      expect(result).toEqual(mockResponse);
    });
  });

  describe('moderateAction', () => {
    it('should POST to /api/moderate', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await moderateAction(API_URL, { action: 'delete_event', eventId: 'event123' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/moderate'),
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('should include action, eventId, pubkey, reason', async () => {
      const params = {
        action: 'ban_pubkey' as const,
        pubkey: 'pubkey123',
        reason: 'Spam',
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await moderateAction(API_URL, params);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          body: JSON.stringify(params),
        })
      );
    });

    it('should throw on unsuccessful response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: false, error: 'Unauthorized' }),
      });

      await expect(moderateAction(API_URL, { action: 'delete_event', eventId: 'event123' })).rejects.toThrow(
        'Unauthorized'
      );
    });
  });

  describe('deleteEvent', () => {
    it('should call moderateAction with delete_event action', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await deleteEvent(API_URL, 'event123', 'Inappropriate content');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/moderate'),
        expect.objectContaining({
          body: JSON.stringify({
            action: 'delete_event',
            eventId: 'event123',
            reason: 'Inappropriate content',
          }),
        })
      );
    });
  });

  describe('recorded event moderation', () => {
    it('routes hide through hide_event', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, recorded: true }) });

      await hideEvent(API_URL, 'event123', 'Policy violation');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/moderate'),
        expect.objectContaining({
          body: JSON.stringify({ action: 'hide_event', eventId: 'event123', reason: 'Policy violation' }),
        }),
      );
    });

    it('routes restore through allow_event and preserves partial-success fields', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, recorded: true, reconciled: false }),
      });

      const result = await restoreEvent(API_URL, 'event123', 'Restored after review');

      expect(result.recorded).toBe(true);
      expect(result.reconciled).toBe(false);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/moderate'),
        expect.objectContaining({
          body: JSON.stringify({
            action: 'allow_event',
            eventId: 'event123',
            reason: 'Restored after review',
          }),
        }),
      );
    });
  });

  describe('allowPubkey', () => {
    it('should call moderateAction with allow_pubkey action', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await allowPubkey(API_URL, 'pubkey123');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/moderate'),
        expect.objectContaining({
          body: JSON.stringify({
            action: 'allow_pubkey',
            pubkey: 'pubkey123',
          }),
        })
      );
    });
  });

  describe('callRelayRpc', () => {
    it('should POST to /api/relay-rpc with method and params', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: 'done' }),
      });

      await callRelayRpc(API_URL, 'testmethod', ['param1', 123]);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/relay-rpc'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ method: 'testmethod', params: ['param1', 123] }),
        })
      );
    });

    it('surfaces a guard 409 as structured ApiError fields, not an opaque message', async () => {
      // Every guarded /api/relay-rpc call goes through here: unbanPubkey,
      // suspendPubkey, unsuspendPubkey, and UserManagement's allow_user calling
      // callRelayRpc('unbanpubkey') directly. Drop `code` and all four silently
      // fall through to a destructive toast instead of routing to the case,
      // with nothing else failing.
      //
      // Not the only such link: /api/bulk-moderate is guarded by the same
      // predicate, but bulkModerate goes through apiRequest, which parses `code`
      // separately (pinned above by the 409 version_conflict test).
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({
          success: false,
          error: 'This account is under age review.',
          code: 'age_review_active',
          caseId: 'case-1',
          state: 'restricted_pending_user_response',
        }),
      });

      expect.assertions(4);
      try {
        await callRelayRpc(API_URL, 'unbanpubkey', ['a'.repeat(64)]);
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).code).toBe('age_review_active');
        expect((err as ApiError).statusCode).toBe(409);
        expect((err as ApiError).message).toBe('This account is under age review.');
      }
    });

    it('falls back to the status line when the error body is not JSON', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        json: async () => { throw new Error('not json'); },
      });

      expect.assertions(2);
      try {
        await callRelayRpc(API_URL, 'unbanpubkey', ['a'.repeat(64)]);
      } catch (err) {
        expect((err as ApiError).message).toBe('HTTP 502: Bad Gateway');
        expect((err as ApiError).code).toBeUndefined();
      }
    });

    it('should throw ApiError on unsuccessful RPC response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: false, error: 'Method not found' }),
      });

      await expect(callRelayRpc(API_URL, 'invalidmethod')).rejects.toThrow('Method not found');
    });

    it('should return result from successful RPC call', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: ['pubkey1', 'pubkey2'] }),
      });

      const result = await callRelayRpc<string[]>(API_URL, 'listbannedpubkeys');

      expect(result).toEqual(['pubkey1', 'pubkey2']);
    });

    it('throws an actionable ApiError naming the method when the RPC times out', async () => {
      // Regression: callRelayRpc had no timeout, so a hung banpubkey purge left
      // the "Banning…" modal spinning forever.
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));

      await expect(callRelayRpc(API_URL, 'banpubkey', ['npub'])).rejects.toThrow(
        /Relay RPC 'banpubkey' timed out after 30s\. The action may still have applied\. Re-check before retrying\./,
      );
    });

    it('re-throws non-timeout fetch errors unchanged', async () => {
      const networkError = new TypeError('Failed to fetch');
      mockFetch.mockRejectedValueOnce(networkError);

      await expect(callRelayRpc(API_URL, 'banpubkey')).rejects.toBe(networkError);
    });

    it('an RPC list read timeout says could-not-reach (no may-have-applied)', async () => {
      // list* RPC methods are reads; a timeout there mutated nothing.
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));

      await expect(listBannedPubkeys(API_URL)).rejects.toThrow(
        /Relay RPC 'listbannedpubkeys' timed out after 30s\. Could not reach the relay\. Try again\./,
      );
    });

    it('a non-list read RPC (getbannedevent) timeout says could-not-reach, not may-have-applied', async () => {
      // getbannedevent / supportedmethods are reads that do NOT start with 'list';
      // they must still get the read copy, not the write "may have applied".
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));

      await expect(callRelayRpc(API_URL, 'getbannedevent', ['eventid'])).rejects.toThrow(
        /Relay RPC 'getbannedevent' timed out after 30s\. Could not reach the relay\. Try again\./,
      );
    });
  });

  describe('banPubkey', () => {
    it('routes through moderation so linked-ticket side effects run', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: null }),
      });

      await banPubkey(API_URL, 'pubkey123', 'Spam');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/moderate'),
        expect.objectContaining({
          body: JSON.stringify({ action: 'ban_pubkey', pubkey: 'pubkey123', reason: 'Spam' }),
        })
      );
    });

    it('should use default reason if not provided', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: null }),
      });

      await banPubkey(API_URL, 'pubkey123');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          body: JSON.stringify({ action: 'ban_pubkey', pubkey: 'pubkey123', reason: 'Banned via admin' }),
        })
      );
    });

    // The relay applies a ban before its slow content purge, so an error that
    // is not a definite refusal may hide a ban that landed. A "failed" message
    // then invites a retry, which the relay treats as a second enforcement.
    describe('when the ban request does not confirm', () => {
      const pubkey = 'a'.repeat(64);
      const banList = (pubkeys: string[]) => ({
        ok: true,
        json: async () => ({ success: true, result: pubkeys.map(p => ({ pubkey: p })) }),
      });
      const workerError = (status: number, body: object) => ({
        ok: false,
        status,
        statusText: 'error',
        json: async () => body,
      });
      const UNCONFIRMED = { success: false, code: 'ban_unconfirmed', error: 'Ban not confirmed: timed out' };

      afterEach(() => { vi.restoreAllMocks(); });

      function ban() {
        return banPubkey(API_URL, pubkey, 'Spam').then(
          value => ({ value }),
          error => ({ error }),
        );
      }
      const workerOk = (body: object) => ({
        ok: true,
        json: async () => ({ success: true, pubkey, recorded: true, ...body }),
      });

      it('reports a relay that answered with a purge error as removal_error', async () => {
        mockFetch.mockResolvedValueOnce(workerOk({ contentRemovalUnconfirmed: true, relayError: 'purge failed' }));

        expect(await ban()).toEqual({ value: { unconfirmed: 'removal_error' } });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('reports a relay still working when the worker stopped waiting as removal_running', async () => {
        mockFetch.mockResolvedValueOnce(workerOk({ contentRemovalUnconfirmed: true, relayTimedOut: true }));

        expect(await ban()).toEqual({ value: { unconfirmed: 'removal_running' } });
      });

      it('reports a clean ban as fully confirmed', async () => {
        mockFetch.mockResolvedValueOnce(workerOk({}));

        expect(await ban()).toEqual({ value: { unconfirmed: null } });
      });

      // Confirmed only by our own re-check: the worker never reported its
      // follow-ups (Keycast block, DM, human-review mark, tickets) as done.
      it('resolves a browser timeout as banned, follow-ups unconfirmed, when the relay lists the pubkey', async () => {
        mockFetch
          .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
          .mockResolvedValueOnce(banList([pubkey]));

        expect(await ban()).toEqual({ value: { unconfirmed: 'follow_ups_unknown' } });
      });

      // The worker answered ban_unconfirmed, so it returned before any follow-up:
      // they did not run, which is definite rather than "may not have".
      it('resolves a worker ban_unconfirmed as banned, follow-ups skipped, when the relay now lists the pubkey', async () => {
        mockFetch
          .mockResolvedValueOnce(workerError(500, UNCONFIRMED))
          .mockResolvedValueOnce(banList([pubkey]));

        expect(await ban()).toEqual({ value: { unconfirmed: 'follow_ups_not_run' } });
      });

      // The re-check matches the list the way verifyPubkeyBanned does: a
      // report's p tag is not normalized, and funnelcake reads back whatever
      // case banpubkey was handed. The same-case case is the test above.
      it('resolves as banned when the relay lists the pubkey in upper case', async () => {
        mockFetch
          .mockResolvedValueOnce(workerError(500, UNCONFIRMED))
          .mockResolvedValueOnce(banList([pubkey.toUpperCase()]));

        expect(await ban()).toEqual({ value: { unconfirmed: 'follow_ups_not_run' } });
      });

      it('resolves as banned when the request was upper case and the relay lists it in lower case', async () => {
        mockFetch
          .mockResolvedValueOnce(workerError(500, UNCONFIRMED))
          .mockResolvedValueOnce(banList([pubkey]));

        const outcome = await banPubkey(API_URL, pubkey.toUpperCase(), 'Spam').then(
          value => ({ value }),
          error => ({ error }),
        );

        expect(outcome).toEqual({ value: { unconfirmed: 'follow_ups_not_run' } });
      });

      it('rethrows a 403 refusal (expired access) without reading the ban list', async () => {
        mockFetch.mockResolvedValueOnce(workerError(403, { success: false, error: 'Forbidden' }));

        const { error } = await ban() as { error: unknown };
        expect(error).not.toBeInstanceOf(BanNotConfirmedError);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      // After a 30s request, the re-check must not add up to another 30s.
      it('bounds its own ban-list re-check at 10s', async () => {
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
        mockFetch
          .mockResolvedValueOnce(workerError(500, UNCONFIRMED))
          .mockResolvedValueOnce(banList([pubkey]));

        await ban();

        expect(timeoutSpy.mock.calls.map(([ms]) => ms)).toEqual([30_000, 10_000]);
      });

      it('throws BanNotConfirmedError when the relay does not list the pubkey', async () => {
        mockFetch
          .mockResolvedValueOnce(workerError(500, UNCONFIRMED))
          .mockResolvedValueOnce(banList(['b'.repeat(64)]));

        const { error } = await ban() as { error: unknown };
        expect(error).toBeInstanceOf(BanNotConfirmedError);
        // The toast title already says "Ban not confirmed"; the detail keeps
        // only the underlying reason.
        expect((error as Error).message).toBe('Re-check the account before retrying. (timed out)');
      });

      it('drops the repeated re-check advice from a timed-out request', async () => {
        mockFetch
          .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
          .mockResolvedValueOnce(banList([]));

        const { error } = await ban() as { error: unknown };
        expect((error as Error).message).toBe(
          'Re-check the account before retrying. (Request to /api/moderate timed out after 30s.)',
        );
      });

      // Nothing was sent, so nothing can have applied: a plain failure.
      it('fails plainly, without a re-check, when no relay is selected', async () => {
        const error = await banPubkey('', pubkey, 'Spam').catch(e => e);

        expect(error).toBeInstanceOf(ApiError);
        expect(error).not.toBeInstanceOf(BanNotConfirmedError);
        expect(mockFetch).not.toHaveBeenCalled();
      });

      it('throws BanNotConfirmedError when the ban list cannot be read', async () => {
        mockFetch
          .mockRejectedValueOnce(new TypeError('Failed to fetch'))
          .mockRejectedValueOnce(new TypeError('Failed to fetch'));

        const { error } = await ban() as { error: unknown };
        expect(error).toBeInstanceOf(BanNotConfirmedError);
      });

      // The worker's gate answers 503 when it can't check the login at all.
      // The request never reached the ban, so it is a plain failure, not a
      // ban that may have landed.
      it('rethrows an access_unavailable 503 unchanged without reading the ban list', async () => {
        mockFetch.mockResolvedValueOnce(workerError(503, {
          success: false, code: 'access_unavailable', error: 'Access verification is temporarily unavailable; try again shortly',
        }));

        const { error } = await ban() as { error: unknown };
        expect(error).toBeInstanceOf(ApiError);
        expect(error).not.toBeInstanceOf(BanNotConfirmedError);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      // A 4xx is a refusal before anything ran (bad input, expired access), so
      // it stays a plain failure and costs no ban-list read.
      it('rethrows a 4xx refusal unchanged without reading the ban list', async () => {
        mockFetch.mockResolvedValueOnce(workerError(400, { success: false, error: 'Missing pubkey for ban_pubkey' }));

        const { error } = await ban() as { error: unknown };
        expect(error).toBeInstanceOf(ApiError);
        expect(error).not.toBeInstanceOf(BanNotConfirmedError);
        expect((error as Error).message).toBe('Missing pubkey for ban_pubkey');
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('unbanPubkey', () => {
    it('should call unbanpubkey RPC method', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: null }),
      });

      await unbanPubkey(API_URL, 'pubkey123');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/relay-rpc'),
        expect.objectContaining({
          body: JSON.stringify({ method: 'unbanpubkey', params: ['pubkey123'] }),
        })
      );
    });
  });

  describe('timed suspension outcomes', () => {
    const answer = (body: object) => mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, ...body }) });

    it('suspendPubkey maps a worker that predates timed suspensions to an unrecorded open end', async () => {
      answer({ result: null });
      expect(await suspendPubkey(API_URL, 'pk', 'r', { duration: { value: 1, unit: 'days' } }))
        .toEqual({ endsAt: null, recorded: false, decisionRecorded: false });
    });

    it('suspendPubkey returns what the worker recorded', async () => {
      answer({ result: null, suspension: { endsAt: '2026-11-21T00:00:00.000Z', recorded: true, decisionRecorded: false } });
      expect(await suspendPubkey(API_URL, 'pk', 'r', { duration: { value: 1, unit: 'days' } }))
        .toEqual({ endsAt: '2026-11-21T00:00:00.000Z', recorded: true, decisionRecorded: false });
    });

    it.each([true, false])('suspendPubkey returns messageRecorded %s', async (messageRecorded) => {
      answer({ result: null, suspension: { endsAt: null, recorded: true, decisionRecorded: true, messageRecorded } });
      expect(await suspendPubkey(API_URL, 'pk', 'r', { duration: null, message: { reason: 'harassment_dms' } }))
        .toEqual({ endsAt: null, recorded: true, decisionRecorded: true, messageRecorded });
    });

    it('unbanPubkey maps a worker with no suspension key to state none', async () => {
      answer({ result: null });
      expect(await unbanPubkey(API_URL, 'pk')).toEqual({ suspension: { state: 'none' } });
    });

    it.each(['not_suspended', 'unknown', 'resumed', 'open_ended', 'ended', 'end_failed', 'changed'])(
      'unbanPubkey passes state %s through', async (state) => {
        answer({ result: null, suspension: { state, endsAt: state === 'resumed' ? '2026-11-21T00:00:00.000Z' : null } });
        const out = await unbanPubkey(API_URL, 'pk', { suspensionChoice: 'resume' });
        expect(out.suspension.state).toBe(state);
        expect(out.suspension.endsAt).toBe(state === 'resumed' ? '2026-11-21T00:00:00.000Z' : null);
      });

    it.each([
      ['an unrecognised state', { state: 'from_the_future' }],
      ['a missing state', {}],
      ['a non-string state', { state: 3 }],
      ['a non-object suspension', 'resumed'],
    ])('unbanPubkey maps %s to unknown, not none', async (_n, suspension) => {
      answer({ result: null, suspension });
      expect(await unbanPubkey(API_URL, 'pk')).toEqual({ suspension: { state: 'unknown', endsAt: undefined } });
    });

    // A present end that is not a string is unreadable, not "no end date": the toast must
    // say the end is unavailable rather than tell the moderator it is open-ended.
    it.each([[12345], [{}], [true]])('unbanPubkey maps a non-string endsAt %j to an unreadable end, not null', async (endsAt) => {
      answer({ result: null, suspension: { state: 'resumed', endsAt } });
      const out = await unbanPubkey(API_URL, 'pk');
      expect(typeof out.suspension.endsAt).toBe('string');
      expect(Number.isNaN(Date.parse(out.suspension.endsAt as string))).toBe(true);
      expect(unbanOutcomeToast(out, { autoLift: true })).toEqual({ title: 'User unbanned', description: SUSPENSION_END_UNAVAILABLE });
    });

    it('unbanPubkey keeps a null endsAt as no end date', async () => {
      answer({ result: null, suspension: { state: 'resumed', endsAt: null } });
      expect((await unbanPubkey(API_URL, 'pk')).suspension.endsAt).toBeNull();
    });

    it('unbanPubkey reports a skipped choice for a non-canonical pubkey', async () => {
      answer({ result: null, suspensionChoiceSkipped: 'non_canonical_pubkey' });
      expect(await unbanPubkey(API_URL, 'PK', { suspensionChoice: 'end_now' }))
        .toEqual({ suspension: { state: 'none' }, choiceSkipped: 'non_canonical_pubkey' });
    });

    it('unbanPubkey keeps the code of a suspension_changed refusal, which isSuspensionChanged recognises', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false, status: 409, statusText: 'Conflict',
        json: async () => ({ success: false, error: 'changed', code: 'suspension_changed' }),
      });
      const error = await unbanPubkey(API_URL, 'pk', { suspensionChoice: 'resume', suspensionVersion: 2 }).catch(e => e);
      expect(error).toMatchObject({ code: 'suspension_changed', statusCode: 409 });
      expect(isSuspensionChanged(error)).toBe(true);
      expect(isSuspensionChanged(new ApiError('x', 409, 'Conflict', 'suspension_ending'))).toBe(false);
      expect(isSuspensionChanged(new Error('suspension_changed'))).toBe(false);
    });

    it('unbanPubkey keeps the code of a suspension_ending refusal', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false, status: 409, statusText: 'Conflict',
        json: async () => ({ success: false, error: 'ending', code: 'suspension_ending' }),
      });
      await expect(unbanPubkey(API_URL, 'pk')).rejects.toMatchObject({ code: 'suspension_ending', statusCode: 409 });
    });
  });

  describe('banEvent', () => {
    it('should call banevent RPC method with event id and reason', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: null }),
      });

      await banEvent(API_URL, 'event123', 'Spam');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/relay-rpc'),
        expect.objectContaining({
          body: JSON.stringify({ method: 'banevent', params: ['event123', 'Spam'] }),
        })
      );
    });
  });

  describe('allowEvent', () => {
    it('should call allowevent RPC method with only the event id', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: null }),
      });

      await allowEvent(API_URL, 'event123');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/relay-rpc'),
        expect.objectContaining({
          body: JSON.stringify({ method: 'allowevent', params: ['event123'] }),
        })
      );
    });
  });

  describe('listBannedPubkeys', () => {
    it('should call listbannedpubkeys RPC method', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: ['pubkey1', 'pubkey2'] }),
      });

      const result = await listBannedPubkeys(API_URL);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/relay-rpc'),
        expect.objectContaining({
          body: JSON.stringify({ method: 'listbannedpubkeys', params: [] }),
        })
      );
      // listBannedPubkeys normalizes string arrays to objects
      expect(result).toEqual([{ pubkey: 'pubkey1' }, { pubkey: 'pubkey2' }]);
    });
  });

  describe('listBannedEvents', () => {
    it('should call listbannedevents RPC method', async () => {
      const bannedEvents = [
        { id: 'event1', reason: 'Spam' },
        { id: 'event2', reason: 'Inappropriate' },
      ];

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: bannedEvents }),
      });

      const result = await listBannedEvents(API_URL);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/relay-rpc'),
        expect.objectContaining({
          body: JSON.stringify({ method: 'listbannedevents', params: [] }),
        })
      );
      expect(result).toEqual(bannedEvents);
    });
  });

  describe('publishLabel', () => {
    it('should construct correct NIP-32 tag structure', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      const params: LabelParams = {
        targetType: 'event',
        targetValue: 'event123',
        namespace: 'content-warning',
        labels: ['nsfw', 'violence'],
        comment: 'Graphic content',
      };

      await publishLabel(API_URL, params);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/publish'),
        expect.objectContaining({
          body: JSON.stringify({
            kind: 1985,
            content: 'Graphic content',
            tags: [
              ['L', 'content-warning'],
              ['l', 'nsfw', 'content-warning'],
              ['l', 'violence', 'content-warning'],
              ['e', 'event123'],
            ],
          }),
        })
      );
    });

    it('should include L namespace tag', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await publishLabel(API_URL, {
        targetType: 'pubkey',
        targetValue: 'pubkey123',
        namespace: 'test-namespace',
        labels: ['label1'],
      });

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.tags).toContainEqual(['L', 'test-namespace']);
    });

    it('should include l label tags with namespace', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await publishLabel(API_URL, {
        targetType: 'event',
        targetValue: 'event123',
        namespace: 'moderation',
        labels: ['spam', 'scam'],
      });

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.tags).toContainEqual(['l', 'spam', 'moderation']);
      expect(callBody.tags).toContainEqual(['l', 'scam', 'moderation']);
    });

    it('should include e tag for event target', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await publishLabel(API_URL, {
        targetType: 'event',
        targetValue: 'event123',
        namespace: 'test',
        labels: ['test'],
      });

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.tags).toContainEqual(['e', 'event123']);
    });

    it('should include p tag for pubkey target', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await publishLabel(API_URL, {
        targetType: 'pubkey',
        targetValue: 'pubkey123',
        namespace: 'test',
        labels: ['test'],
      });

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.tags).toContainEqual(['p', 'pubkey123']);
    });

    it('should use empty content when comment not provided', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await publishLabel(API_URL, {
        targetType: 'event',
        targetValue: 'event123',
        namespace: 'test',
        labels: ['test'],
      });

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.content).toBe('');
    });
  });

  describe('publishLabelAndBan', () => {
    // The label is already published when the ban runs, so a ban failure must
    // not read as the whole call failing (a retry would duplicate the label).
    it('returns a ban failure after the label published instead of throwing it', async () => {
      const refusal = { ok: false, status: 400, statusText: 'Bad Request', json: async () => ({ success: false, error: 'Invalid pubkey' }) };
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) })
        .mockResolvedValueOnce(refusal);

      const result = await publishLabelAndBan(API_URL, {
        targetType: 'pubkey',
        targetValue: 'npub1typedin',
        namespace: 'spam',
        labels: ['scam'],
        shouldBan: true,
      });

      expect(result.labelPublished).toBe(true);
      expect(result.banned).toBe(false);
      expect(result.banError).toBeInstanceOf(ApiError);
      expect(result.banError?.message).toBe('Invalid pubkey');
    });

    it('still throws when the label itself fails to publish', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error', json: async () => ({ error: 'relay down' }) });

      await expect(publishLabelAndBan(API_URL, {
        targetType: 'pubkey',
        targetValue: 'a'.repeat(64),
        namespace: 'spam',
        labels: ['scam'],
        shouldBan: true,
      })).rejects.toThrow('relay down');
    });

    // The caller shows the ban's note, so what was left unconfirmed must reach it.
    it('carries through what the ban left unconfirmed', async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ success: true, contentRemovalUnconfirmed: true, relayTimedOut: true }),
        });

      const result = await publishLabelAndBan(API_URL, {
        targetType: 'pubkey',
        targetValue: 'pubkey123',
        namespace: 'spam',
        labels: ['scam'],
        shouldBan: true,
      });

      expect(result.banOutcome).toEqual({ unconfirmed: 'removal_running' });
    });

    it('should publish label only when shouldBan is false', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true }),
      });

      const result = await publishLabelAndBan(API_URL, {
        targetType: 'pubkey',
        targetValue: 'pubkey123',
        namespace: 'spam',
        labels: ['scam'],
        shouldBan: false,
      });

      expect(result).toEqual({ labelPublished: true, banned: false });
      expect(mockFetch).toHaveBeenCalledTimes(1); // Only publish, no ban
    });

    it('should publish label and ban when shouldBan is true for pubkey', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, result: null }),
      });

      const result = await publishLabelAndBan(API_URL, {
        targetType: 'pubkey',
        targetValue: 'pubkey123',
        namespace: 'spam',
        labels: ['scam', 'fraud'],
        shouldBan: true,
      });

      expect(result).toEqual({ labelPublished: true, banned: true, banOutcome: { unconfirmed: null } });
      expect(mockFetch).toHaveBeenCalledTimes(2); // Publish + ban

      // Check ban call
      const banCall = mockFetch.mock.calls[1];
      const banBody = JSON.parse(banCall[1].body);
      expect(banBody).toEqual({
        action: 'ban_pubkey',
        pubkey: 'pubkey123',
        reason: 'Labeled: scam, fraud',
      });
    });

    it('should not ban when targetType is event', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true }),
      });

      const result = await publishLabelAndBan(API_URL, {
        targetType: 'event',
        targetValue: 'event123',
        namespace: 'spam',
        labels: ['spam'],
        shouldBan: true,
      });

      expect(result).toEqual({ labelPublished: true, banned: false });
      expect(mockFetch).toHaveBeenCalledTimes(1); // Only publish, no ban for events
    });
  });

  describe('markAsReviewed', () => {
    it('should publish label with moderation/resolution namespace', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await markAsReviewed(API_URL, 'event', 'event123', 'reviewed');

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.tags).toContainEqual(['L', 'moderation/resolution']);
    });

    it('should include status as label value', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await markAsReviewed(API_URL, 'pubkey', 'pubkey123', 'dismissed', 'False alarm');

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.tags).toContainEqual(['l', 'dismissed', 'moderation/resolution']);
      expect(callBody.content).toBe('False alarm');
      expect(callBody.moderationReason).toBe('False alarm');
    });

    it('should use default comment when not provided', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await markAsReviewed(API_URL, 'event', 'event123', 'no-action');

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.content).toBe('Marked as no-action by moderator');
    });

    it('should default to reviewed status', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await markAsReviewed(API_URL, 'event', 'event123');

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.tags).toContainEqual(['l', 'reviewed', 'moderation/resolution']);
    });
  });

  describe('getAgeReviewBulkNotesJob', () => {
    it("asks for the case's latest kept notes, with the case id as one path segment", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ jobId: 'age-review:case-1:3:cleared' }) });

      expect(await getAgeReviewBulkNotesJob(API_URL, 'case/1')).toEqual({ jobId: 'age-review:case-1:3:cleared' });
      expect(mockFetch.mock.calls[0][0]).toBe(`${API_URL}/api/bulk-moderate/case-notes/case%2F1`);
      expect(mockFetch.mock.calls[0][1]).toMatchObject({ method: 'GET' });
    });
  });

  describe('getBulkJobNotes', () => {
    it("asks for one page of a job's notes, with the job id as one path segment and the cursor when given", async () => {
      mockFetch.mockResolvedValue({ ok: true, json: async () => ({ notes: [], next: null }) });

      await getBulkJobNotes(API_URL, 'age-review:case-1:3:cleared');
      await getBulkJobNotes(API_URL, 'age-review:case-1:3:cleared', '500');

      expect(mockFetch.mock.calls[0][0]).toBe(`${API_URL}/api/bulk-moderate/notes/age-review%3Acase-1%3A3%3Acleared`);
      expect(mockFetch.mock.calls[1][0]).toBe(`${API_URL}/api/bulk-moderate/notes/age-review%3Acase-1%3A3%3Acleared?after=500`);
      expect(mockFetch.mock.calls[0][1]).toMatchObject({ method: 'GET' });
    });
  });

  describe('moderateMedia', () => {
    it('carries the open case a refusal names', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({ success: false, error: 'held', code: 'age_review_active', caseId: 'case-open', state: 'open_reported' }),
      });

      const error = await moderateMedia(API_URL, 'hash123', 'SAFE', 'r', 'QUARANTINE', 'a'.repeat(64)).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: 'age_review_active', caseId: 'case-open' });
    });

    it('should POST to /api/moderate-media with sha256, action, reason', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      const sha256 = 'abc123def456';
      const action: ModerationAction = 'AGE_RESTRICTED';
      const reason = 'Adult content';

      await moderateMedia(API_URL, sha256, action, reason);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/moderate-media'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ sha256, action, reason }),
        })
      );
    });

    it('should throw on unsuccessful response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: false, error: 'Invalid hash' }),
      });

      await expect(moderateMedia(API_URL, 'badhash', 'SAFE')).rejects.toThrow('Invalid hash');
    });

    // The worker refuses the write when the file's recorded state is not the
    // one the caller expected (`from`).
    it('sends the expected current state when given one', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });

      await moderateMedia(API_URL, 'hash123', 'SAFE', 'Restriction removed by moderator', 'QUARANTINE');

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody).toEqual({ sha256: 'hash123', action: 'SAFE', reason: 'Restriction removed by moderator', from: 'QUARANTINE' });
    });

    // A file with no moderation record: the worker reads its state as UNKNOWN.
    it('sends UNKNOWN for a file expected to have no moderation record', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });

      await moderateMedia(API_URL, 'hash123', 'PERMANENT_BAN', 'Blocked by moderator', 'UNKNOWN');

      expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toMatchObject({ action: 'PERMANENT_BAN', from: 'UNKNOWN' });
    });

    // A delete names no state: it can't open a file or weaken its state.
    it('sends a delete with no expected state', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });

      await deleteMedia(API_URL, 'hash123', 'Permanently deleted by moderator');

      expect(JSON.parse(mockFetch.mock.calls[0][1].body))
        .toEqual({ sha256: 'hash123', action: 'DELETE', reason: 'Permanently deleted by moderator' });
    });

    it("sends the account the file belongs to when given one, for the worker's account check", async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });

      await moderateMedia(API_URL, 'hash123', 'SAFE', 'r', 'QUARANTINE', 'a'.repeat(64));

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody).toEqual({ sha256: 'hash123', action: 'SAFE', reason: 'r', from: 'QUARANTINE', pubkey: 'a'.repeat(64) });
    });

    it("carries a refusal's code and the state actually found", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({
          success: false, error: 'Refusing SAFE: expected current state QUARANTINE, found PERMANENT_BAN',
          code: 'state_mismatch', from: 'QUARANTINE', current: 'PERMANENT_BAN',
        }),
      });

      const error = await moderateMedia(API_URL, 'hash123', 'SAFE', 'r', 'QUARANTINE').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ statusCode: 409, code: 'state_mismatch', currentState: 'PERMANENT_BAN' });
      expect((error as ApiError).mediaServerState).toBeUndefined();
    });

    it('carries what the media server shows when it disagrees with a public record', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({
          success: false, error: 'Refusing SAFE', code: 'state_mismatch', from: 'QUARANTINE', current: 'SAFE', mediaServer: 'restricted',
        }),
      });

      const error = await moderateMedia(API_URL, 'hash123', 'SAFE', 'r', 'QUARANTINE', 'a'.repeat(64)).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: 'state_mismatch', currentState: 'SAFE', mediaServerState: 'restricted' });
    });

    it('should handle all moderation actions', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true }),
      });

      const actions: ModerationAction[] = ['SAFE', 'REVIEW', 'QUARANTINE', 'AGE_RESTRICTED', 'PERMANENT_BAN', 'DELETE'];

      for (const action of actions) {
        await moderateMedia(API_URL, 'hash123', action);
        const lastCall = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
        const callBody = JSON.parse(lastCall[1].body);
        expect(callBody.action).toBe(action);
      }
    });
  });

  // The verifiers must never report success they did not observe: an
  // unreachable relay resolves null ("could not confirm"), never true.
  describe('verifyPubkeyBanned', () => {
    const pubkey = 'a'.repeat(64);

    it('confirms a ban that is present on the relay', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: [pubkey] }),
      });

      const promise = verifyPubkeyBanned(API_URL, pubkey);
      await vi.advanceTimersByTimeAsync(500);

      await expect(promise).resolves.toBe(true);
      vi.useRealTimers();
    });

    it('reports not-banned when the relay does not list the pubkey', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: [] }),
      });

      const promise = verifyPubkeyBanned(API_URL, pubkey);
      await vi.advanceTimersByTimeAsync(500);

      await expect(promise).resolves.toBe(false);
      vi.useRealTimers();
    });

    // Report detail passes a report's p tag as written. Its ban list match
    // ignores case, and this answer outranks the list, so this must too.
    it('confirms a ban listed in another case', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: [pubkey] }),
      });

      const promise = verifyPubkeyBanned(API_URL, pubkey.toUpperCase());
      await vi.advanceTimersByTimeAsync(500);

      await expect(promise).resolves.toBe(true);
      vi.useRealTimers();
    });

    it('returns null instead of claiming success when the check itself fails', async () => {
      vi.useFakeTimers();
      mockFetch.mockRejectedValueOnce(new Error('network down'));

      const promise = verifyPubkeyBanned(API_URL, pubkey);
      await vi.advanceTimersByTimeAsync(500);

      await expect(promise).resolves.toBeNull();
      vi.useRealTimers();
    });
  });

  describe('verifyPubkeyUnbanned', () => {
    const pubkey = 'a'.repeat(64);

    it('does not confirm an unban while the pubkey is listed in another case', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: [pubkey] }),
      });

      const promise = verifyPubkeyUnbanned(API_URL, pubkey.toUpperCase());
      await vi.advanceTimersByTimeAsync(500);

      await expect(promise).resolves.toBe(false);
      vi.useRealTimers();
    });

    it('confirms an unban when the pubkey is absent', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, result: [] }),
      });

      const promise = verifyPubkeyUnbanned(API_URL, pubkey);
      await vi.advanceTimersByTimeAsync(500);

      await expect(promise).resolves.toBe(true);
      vi.useRealTimers();
    });

    it('returns null instead of claiming success when the check itself fails', async () => {
      vi.useFakeTimers();
      mockFetch.mockRejectedValueOnce(new Error('network down'));

      const promise = verifyPubkeyUnbanned(API_URL, pubkey);
      await vi.advanceTimersByTimeAsync(500);

      await expect(promise).resolves.toBeNull();
      vi.useRealTimers();
    });
  });

  describe('verifyEventDeleted', () => {
    const eventId = 'b'.repeat(64);

    beforeEach(() => {
      FakeWebSocket.instances = [];
      vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('confirms deletion when the relay returns EOSE with no event', async () => {
      const promise = verifyEventDeleted(eventId, RELAY_URL);
      await vi.advanceTimersByTimeAsync(1000);

      const ws = FakeWebSocket.instances[0];
      ws.onopen?.();
      ws.onmessage?.({ data: JSON.stringify(['EOSE', 'sub']) });

      await expect(promise).resolves.toBe(true);
    });

    it('reports still-present when the relay returns the event', async () => {
      const promise = verifyEventDeleted(eventId, RELAY_URL);
      await vi.advanceTimersByTimeAsync(1000);

      const ws = FakeWebSocket.instances[0];
      ws.onopen?.();
      ws.onmessage?.({ data: JSON.stringify(['EVENT', 'sub', { id: eventId }]) });

      await expect(promise).resolves.toBe(false);
    });

    it('returns null when the socket errors rather than assuming deletion', async () => {
      const promise = verifyEventDeleted(eventId, RELAY_URL);
      await vi.advanceTimersByTimeAsync(1000);

      FakeWebSocket.instances[0].onerror?.();

      await expect(promise).resolves.toBeNull();
    });

    it('returns null when the relay never answers rather than assuming deletion', async () => {
      const promise = verifyEventDeleted(eventId, RELAY_URL);
      await vi.advanceTimersByTimeAsync(1000);

      // Relay accepts the socket but never sends EOSE — the timeout path.
      FakeWebSocket.instances[0].onopen?.();
      await vi.advanceTimersByTimeAsync(5000);

      await expect(promise).resolves.toBeNull();
    });

    it('returns null when the socket cannot be constructed at all', async () => {
      vi.stubGlobal('WebSocket', function () {
        throw new Error('blocked');
      } as unknown as typeof WebSocket);

      const promise = verifyEventDeleted(eventId, RELAY_URL);
      await vi.advanceTimersByTimeAsync(1000);

      await expect(promise).resolves.toBeNull();
    });
  });

  describe('verifyAgeRestricted', () => {
    it('returns true when status is AGE_RESTRICTED after delay', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ sha256: 'testhash', action: 'AGE_RESTRICTED' }),
      });

      const promise = verifyAgeRestricted(API_URL, 'testhash');
      await vi.advanceTimersByTimeAsync(1000);
      const result = await promise;

      expect(result).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/check-result/testhash'),
        expect.anything()
      );
      vi.useRealTimers();
    });

    it('returns false when status is not AGE_RESTRICTED', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ sha256: 'testhash', action: 'SAFE' }),
      });

      const promise = verifyAgeRestricted(API_URL, 'testhash');
      await vi.advanceTimersByTimeAsync(1000);
      const result = await promise;

      expect(result).toBe(false);
      vi.useRealTimers();
    });

    it('returns false on fetch error', async () => {
      vi.useFakeTimers();
      mockFetch.mockRejectedValueOnce(new Error('network'));

      const promise = verifyAgeRestricted(API_URL, 'testhash');
      await vi.advanceTimersByTimeAsync(1000);
      const result = await promise;

      expect(result).toBe(false);
      vi.useRealTimers();
    });
  });

  describe('readMediaStatus', () => {
    // Full-length 64-char hex hash, never truncated.
    const HASH = 'b06e68dbec25463be257e44b06b0bcbb376d3cd1d5fa47e41747ead9e290e068';

    it('returns the stored decision', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ sha256: HASH, action: 'PERMANENT_BAN' }) });

      await expect(readMediaStatus(API_URL, HASH)).resolves.toEqual({ sha256: HASH, action: 'PERMANENT_BAN' });
    });

    it('reads "no decision" in both shapes the worker sends', async () => {
      // moderation-service's own answer, passed through.
      const none = { sha256: HASH, status: 'unknown', moderated: false, blocked: false, age_restricted: false };
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => none });
      const status = await readMediaStatus(API_URL, HASH);
      expect(status?.action).toBeUndefined();
      expect(isBlockedMediaAction(status?.action)).toBe(false);

      // A worker deployed before this change.
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => null });
      await expect(readMediaStatus(API_URL, HASH)).resolves.toBeNull();
    });

    it('throws when the status cannot be read, so "unknown" is not mistaken for "no decision"', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Internal Server Error' });
      await expect(readMediaStatus(API_URL, HASH)).rejects.toThrow();

      // A 404 is the request being rejected, not "no decision".
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found' });
      await expect(readMediaStatus(API_URL, HASH)).rejects.toThrow();

      mockFetch.mockRejectedValueOnce(new Error('network'));
      await expect(readMediaStatus(API_URL, HASH)).rejects.toThrow();
    });

    it('leaves checkMediaStatus reading an unreadable status as null, for the verify helpers', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Internal Server Error' });

      await expect(checkMediaStatus(API_URL, HASH)).resolves.toBeNull();
    });
  });

  describe('isBlockedMediaAction', () => {
    it('treats permanently banned media as blocked', () => {
      expect(isBlockedMediaAction('PERMANENT_BAN')).toBe(true);
    });

    it('treats quarantined media as blocked', () => {
      expect(isBlockedMediaAction('QUARANTINE')).toBe(true);
    });

    it('does not treat non-blocking statuses as blocked', () => {
      const actions: MediaStatusAction[] = ['SAFE', 'REVIEW', 'AGE_RESTRICTED'];

      for (const action of actions) {
        expect(isBlockedMediaAction(action)).toBe(false);
      }
    });
  });

  describe('logDecision', () => {
    it('should POST decision to /api/decisions', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await logDecision(API_URL, {
        targetType: 'event',
        targetId: 'event123',
        action: 'deleted',
        reason: 'Spam',
        reportId: 'report123',
      });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/decisions'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            targetType: 'event',
            targetId: 'event123',
            action: 'deleted',
            reason: 'Spam',
            reportId: 'report123',
          }),
        })
      );
    });

    it('should handle optional fields', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await logDecision(API_URL, {
        targetType: 'media',
        targetId: 'hash123',
        action: 'banned',
      });

      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(callBody.targetType).toBe('media');
      expect(callBody.targetId).toBe('hash123');
      expect(callBody.action).toBe('banned');
    });
  });

  describe('getDecisions', () => {
    it('should GET decisions for a target', async () => {
      const mockDecisions = [
        {
          id: 1,
          target_type: 'event' as const,
          target_id: 'event123',
          action: 'deleted',
          reason: 'Spam',
          created_at: '2024-01-01T00:00:00Z',
        },
      ];

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, decisions: mockDecisions }),
      });

      const result = await getDecisions(API_URL, 'event123');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/decisions/event123'),
        expect.objectContaining({ method: 'GET' })
      );
      expect(result).toEqual(mockDecisions);
    });

    it('should return empty array when no decisions found', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      const result = await getDecisions(API_URL, 'event123');

      expect(result).toEqual([]);
    });
  });

  describe('deleteDecisions', () => {
    it('reports the number of reopen rows the worker wrote', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, deleted: 2 }),
      });

      expect(await deleteDecisions(API_URL, 'event123')).toEqual({ deleted: 2 });
    });

    it('reads a missing count as none', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });

      expect(await deleteDecisions(API_URL, 'event123')).toEqual({ deleted: 0 });
    });

    // A resolution label carries an 'e' tag or a 'p' tag, never both, so the
    // type lets the worker skip the query that could not have matched. Without
    // it the worker checks both, and a stall on the dead one reports a failed
    // cleanup that no retry can fix.
    it('names the target type so the worker skips the filter that cannot match', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, deleted: 1 }),
      });

      await deleteDecisions(API_URL, 'event123', 'event');

      expect(mockFetch.mock.calls[0][0]).toContain('/api/decisions/event123?targetType=event');
    });

    it('omits the target type when it is not known', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, deleted: 1 }),
      });

      await deleteDecisions(API_URL, 'event123');

      expect(mockFetch.mock.calls[0][0]).not.toContain('targetType');
    });
  });

  describe('decisions on a list address', () => {
    // Not hex, and a d tag may hold anything: it has to survive as one path
    // segment, escaped exactly once.
    const address = `30005:${'1'.repeat(64)}:a/b?c#d%e f`;

    it('encodes an address in the decisions path', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, deleted: 1 }) });

      await deleteDecisions(API_URL, address, 'address');

      expect(mockFetch.mock.calls[0][0]).toBe(
        `${API_URL}/api/decisions/${encodeURIComponent(address)}?targetType=address`,
      );
    });

    it('reads an address under its target type, escaped once', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, decisions: [] }) });

      await getDecisions(API_URL, address, 'address');

      expect(mockFetch.mock.calls[0][0]).toBe(
        `${API_URL}/api/decisions/${encodeURIComponent(address)}?targetType=address`,
      );
    });

    it('leaves a read with no target type as before', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, decisions: [] }) });

      await getDecisions(API_URL, 'event123');

      expect(mockFetch.mock.calls[0][0]).toBe(`${API_URL}/api/decisions/event123`);
    });

    it('logs an address decision', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });

      await logDecision(API_URL, { targetType: 'address', targetId: address, action: 'dismissed' });

      expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toMatchObject({ targetType: 'address', targetId: address });
    });
  });

  describe('extractMediaHashes', () => {
    it('should extract sha256 from x tags', () => {
      const tags = [
        ['x', 'abc123def4567890abc123def4567890abc123def4567890abc123def4567890'],
        ['other', 'value'],
      ];

      const hashes = extractMediaHashes('', tags);

      expect(hashes).toContain('abc123def4567890abc123def4567890abc123def4567890abc123def4567890');
    });

    it('should extract hashes from imeta tags', () => {
      const tags = [
        ['imeta', 'url https://cdn.test.com/abc123def4567890abc123def4567890abc123def4567890abc123def4567890.mp4'],
      ];

      const hashes = extractMediaHashes('', tags);

      expect(hashes).toContain('abc123def4567890abc123def4567890abc123def4567890abc123def4567890');
    });

    it('keeps imeta image thumbnail hashes out of the video media list (#66; thumbnails come back separately)', () => {
      const videoHash = '81661ca024bec2be842557ff7e07c833660038f134203f10293568f5ea11863f';
      const thumbnailHash = 'b06e68dbec25463be257e44b06b0bcbb376d3cd1d5fa47e41747ead9e290e068';
      const tags = [
        [
          'imeta',
          `url https://media.divine.video/${videoHash}`,
          'm video/mp4',
          `image https://media.divine.video/${thumbnailHash}`,
          'dim 608x608',
          'size 1397120',
          `x ${videoHash}`,
          'blurhash UD0WGxgXghf[h2gagff_e6f~feg5g7f9e@e-',
        ],
      ];

      const hashes = extractMediaHashes('', tags);

      expect(hashes).toEqual([videoHash]);
    });

    it('should extract hashes from content URLs', () => {
      const content = 'Check out https://blossom.test.com/sha256/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

      const hashes = extractMediaHashes(content, []);

      expect(hashes).toContain('fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210');
    });

    it('should extract from divine.video URLs', () => {
      const content = 'https://divine.video/1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef.mp4';

      const hashes = extractMediaHashes(content, []);

      expect(hashes).toContain('1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef');
    });

    it('should handle content with no media', () => {
      const content = 'Just some plain text with no hashes';
      const tags = [['t', 'hashtag']];

      const hashes = extractMediaHashes(content, tags);

      expect(hashes).toEqual([]);
    });

    it('should extract multiple hashes and deduplicate', () => {
      const content = 'https://cdn.test.com/abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234.jpg';
      const tags = [
        ['x', 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234'], // Duplicate
        ['x', 'efef5678efef5678efef5678efef5678efef5678efef5678efef5678efef5678'], // Unique
      ];

      const hashes = extractMediaHashes(content, tags);

      expect(hashes).toHaveLength(2);
      expect(hashes).toContain('abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234');
      expect(hashes).toContain('efef5678efef5678efef5678efef5678efef5678efef5678efef5678efef5678');
    });

    it('should normalize hashes to lowercase', () => {
      const tags = [
        ['x', 'ABCD1234ABCD1234ABCD1234ABCD1234ABCD1234ABCD1234ABCD1234ABCD1234'],
      ];

      const hashes = extractMediaHashes('', tags);

      expect(hashes).toContain('abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234');
    });

    it('should handle url tags', () => {
      const tags = [
        ['url', 'https://cdn.test.com/9876543210987654321098765432109876543210987654321098765432109876.png'],
      ];

      const hashes = extractMediaHashes('', tags);

      expect(hashes).toContain('9876543210987654321098765432109876543210987654321098765432109876');
    });

    it('should only extract valid 64-character hex hashes', () => {
      const content = 'Short hash: abc123 and invalid: zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz';
      const tags = [['x', 'tooshort']];

      const hashes = extractMediaHashes(content, tags);

      expect(hashes).toEqual([]);
    });
  });

  describe('fetchReportsByTarget', () => {
    it('requests /api/reports?event= and returns sanitized events', async () => {
      const events = [{ id: 'r1', kind: 1984, pubkey: 'pk', created_at: 1, tags: [], content: '', sig: '' }];
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, events }) });

      const result = await fetchReportsByTarget(API_URL, { event: 'abc' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/reports?event=abc'),
        expect.objectContaining({ method: 'GET' })
      );
      expect(result.events.map((e) => e.id)).toEqual(['r1']);
      expect(result.truncated).toBe(false);
    });

    it('keeps a truncated targeted lookup from looking complete', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, events: [], truncated: true }),
      });

      const result = await fetchReportsByTarget(API_URL, { event: 'abc' });

      expect(result.truncated).toBe(true);
    });

    // Dated as the feed's are (#324): only finite numbers are an arrival.
    it("returns the lookup's report arrivals, keeping only finite times", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          events: [],
          report_arrivals: { r1: 100, r2: 'soon', r3: null, r4: Number.NaN },
        }),
      });

      const result = await fetchReportsByTarget(API_URL, { event: 'abc' });

      expect(result.reportArrivals).toEqual({ r1: 100 });
    });

    it('returns no arrivals from a worker that sends none', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, events: [] }) });

      const result = await fetchReportsByTarget(API_URL, { event: 'abc' });

      expect(result.reportArrivals).toEqual({});
    });

    // The worker reads raw relay reports; the browser reads them after this
    // sanitizer drops any tag holding a non-string element. Both must key a
    // report by the same target, or a report filed under one key is looked up
    // under another (#160 review).
    it('keys a report the same way after sanitizing as the worker does from the raw report', async () => {
      const id = 'ab'.repeat(32);
      const raw = { id: 'r1', kind: 1984, pubkey: 'pk', created_at: 1, content: '', sig: '', tags: [['e'], ['e', id, {}]] };
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, events: [raw] }) });

      const { events } = await fetchReportsByTarget(API_URL, { event: id });

      const workerTarget = getReportTarget(raw);
      expect(workerTarget).not.toBeNull();
      expect(reportTargetKey(getReportTarget(events[0])!)).toBe(reportTargetKey(workerTarget!));
    });

    it('requests /api/reports?pubkey= when given a pubkey target', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, events: [] }) });

      await fetchReportsByTarget(API_URL, { pubkey: 'def' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/reports?pubkey=def'),
        expect.objectContaining({ method: 'GET' })
      );
    });
  });

  describe('fetchReportsNeedingAttention', () => {
    it('asks for the needs-attention mode and returns its reports newest first', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          events: [
            { id: 'r1', kind: 1984, pubkey: 'pk1', created_at: 100, tags: [], content: '', sig: '' },
            { id: 'r2', kind: 1984, pubkey: 'pk2', created_at: 200, tags: [], content: '', sig: '' },
          ],
          counts: { targets: 2, resolved: 7 },
          truncated: false,
          resolution_truncated: false,
          oldest_covered: 100,
        }),
      });

      const result = await fetchReportsNeedingAttention(API_URL);

      // The exact URL: without the parameter the worker serves its legacy
      // newest-200 read, and nothing on screen would say so.
      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/reports?needs_attention=1`,
        expect.objectContaining({ method: 'GET' }),
      );
      expect(result.events.map(e => e.id)).toEqual(['r2', 'r1']);
      expect(result.truncated).toBe(false);
    });

    it('says the reports walk stopped early, and how far back it reached', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, events: [], truncated: true, oldest_covered: 1751000000 }),
      });

      const result = await fetchReportsNeedingAttention(API_URL);

      expect(result.truncated).toBe(true);
      expect(result.oldestCovered).toBe(1751000000 * 1000);
    });

    it('treats only an explicit truncated: true as stopped early', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, events: [] }) });

      expect((await fetchReportsNeedingAttention(API_URL)).truncated).toBe(false);
    });

    it('reads the keys of handled-before targets, keeping strings only', async () => {
      const key = `event:${'b'.repeat(64)}`;
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, events: [], handled_before: [key, 42, null, ['x']] }),
      });

      expect((await fetchReportsNeedingAttention(API_URL)).handledBeforeTargets).toEqual([key]);
    });

    it('reads none from a worker that sends no handled_before, or not a list', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, events: [] }) });
      expect((await fetchReportsNeedingAttention(API_URL)).handledBeforeTargets).toEqual([]);

      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, events: [], handled_before: 'event:x' }) });
      expect((await fetchReportsNeedingAttention(API_URL)).handledBeforeTargets).toEqual([]);
    });

    it('normalizes malformed tags and drops non-object events (raw payload is untrusted)', async () => {
      const events = [
        { id: 'r1', kind: 1984, pubkey: 'pk1', created_at: 100, content: '', sig: '' },
        { id: 'r2', kind: 1984, pubkey: 'pk2', created_at: 200, tags: null, content: '', sig: '' },
        { id: 'r3', kind: 1984, pubkey: 'pk3', created_at: 300, tags: 'junk', content: '', sig: '' },
        { id: 'r4', kind: 1984, pubkey: 'pk4', created_at: 400, tags: [['e', 'ok'], 'rogue', [42, 'x'], ['p', 'ok2']], content: '', sig: '' },
        null,
        'not an event',
      ];
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, events }) });

      const result = await fetchReportsNeedingAttention(API_URL);

      expect(result.events.map(e => e.id)).toEqual(['r4', 'r3', 'r2', 'r1']);
      expect(result.events.map(e => e.tags)).toEqual([[['e', 'ok'], ['p', 'ok2']], [], [], []]);
    });

    it("throws the worker's reason when the read fails", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        json: async () => ({ success: false, error: 'Relay page unconfirmed' }),
      });

      await expect(fetchReportsNeedingAttention(API_URL)).rejects.toThrow('Relay page unconfirmed');
    });
  });

  describe('fetchResolvedReportsPage', () => {
    const page = (overrides: Record<string, unknown> = {}) => ({
      success: true,
      events: [
        { id: 'r1', kind: 1984, pubkey: 'pk1', created_at: 100, tags: [['e', 'x']], content: '', sig: '' },
        { id: 'r2', kind: 1984, pubkey: 'pk2', created_at: 200, tags: [['e', 'y']], content: '', sig: '' },
      ],
      next_cursor: 100,
      done: false,
      skipped_within_second: false,
      resolution_truncated: false,
      ...overrides,
    });

    it('reads the first page with no cursor', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => page() });

      const result = await fetchResolvedReportsPage(API_URL, { limit: 200 });

      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/reports/resolved?limit=200`,
        expect.objectContaining({ method: 'GET' }),
      );
      expect(result).toMatchObject({ nextCursor: 100, done: false, skippedWithinSecond: false, resolutionTruncated: false });
      expect(result.events.map(e => e.id)).toEqual(['r2', 'r1']);
    });

    it('reads a later page from the cursor', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => page() });

      await fetchResolvedReportsPage(API_URL, { cursor: 1751000000, limit: 200 });

      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/reports/resolved?cursor=1751000000&limit=200`,
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('reports the end of history only when the worker says so', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => page({ events: [], next_cursor: null, done: true }) });

      expect(await fetchResolvedReportsPage(API_URL, {})).toMatchObject({ events: [], nextCursor: null, done: true });
    });

    it("carries the worker's notes on what a page skipped", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => page({ skipped_within_second: true, resolution_truncated: true }),
      });

      expect(await fetchResolvedReportsPage(API_URL, {})).toMatchObject({
        skippedWithinSecond: true,
        resolutionTruncated: true,
      });
    });

    it('ends paging at a cursor it could not send back', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => page({ next_cursor: 99.5 }) });

      expect((await fetchResolvedReportsPage(API_URL, {})).nextCursor).toBeNull();
    });

    it('refuses a response that does not say whether history ended', async () => {
      // Anything answering on this path without the endpoint's contract. Read
      // as the end, it would tell a moderator there is no more resolved
      // history when nothing was checked.
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, events: [] }) });

      await expect(fetchResolvedReportsPage(API_URL, {})).rejects.toThrow(/did not say whether it had ended/);
    });

    it("throws the worker's reason when the page fails", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        json: async () => ({ success: false, error: 'Relay page unconfirmed' }),
      });

      await expect(fetchResolvedReportsPage(API_URL, {})).rejects.toThrow('Relay page unconfirmed');
    });
  });

  describe('fetchResolutionLabels', () => {
    it('normalizes malformed tags in label events too', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          events: [{ id: 'l1', kind: 1985, pubkey: 'pk', created_at: 1, tags: null, content: '', sig: '' }],
        }),
      });

      const result = await fetchResolutionLabels(API_URL);
      expect(result.items[0].tags).toEqual([]);
    });

    it('should call /api/resolution-labels and return events', async () => {
      const events = [
        { id: 'label1', kind: 1985, pubkey: 'pk1', created_at: 100, tags: [['L', 'moderation/resolution']], content: '', sig: '' },
      ];

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, events }),
      });

      const result = await fetchResolutionLabels(API_URL);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/resolution-labels'),
        expect.objectContaining({ method: 'GET' })
      );
      expect(result.items).toEqual(events);
    });

    it('should return empty array when no events', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, events: [] }),
      });

      const result = await fetchResolutionLabels(API_URL);
      expect(result.items).toEqual([]);
    });
  });

  describe('bulkModerate (async enqueue)', () => {
    it('enqueues and returns the jobId', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, jobId: 'job-9' }) });

      const res = await bulkModerate(API_URL, 'a'.repeat(64), 'age-restrict-all');

      expect(res.jobId).toBe('job-9');
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/bulk-moderate'),
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('throws when the enqueue request fails', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false, status: 500, statusText: 'err', json: async () => ({ error: 'queue down' }),
      });

      await expect(bulkModerate(API_URL, 'a'.repeat(64), 'delete-all')).rejects.toThrow('queue down');
    });

    it('sends the kind and report for a kind-scoped delete', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, jobId: 'job-9' }) });

      await bulkModerate(API_URL, 'a'.repeat(64), 'delete-kind', 'spam', {
        kind: 7, reportId: 'e'.repeat(64),
      });

      const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(body).toEqual({
        pubkey: 'a'.repeat(64), action: 'delete-kind', reason: 'spam',
        kind: 7, reportId: 'e'.repeat(64),
      });
    });

    it('sends no kind for a plain delete-all', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, jobId: 'job-9' }) });

      await bulkModerate(API_URL, 'a'.repeat(64), 'delete-all', 'r');

      const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(body).toEqual({ pubkey: 'a'.repeat(64), action: 'delete-all', reason: 'r' });
    });
  });

  describe('getBulkKindCounts', () => {
    it('GETs the per-kind counts for a pubkey', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ counts: { 7: 3 }, complete: false }) });

      const res = await getBulkKindCounts(API_URL, 'a'.repeat(64));

      expect(res).toEqual({ counts: { 7: 3 }, complete: false });
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining(`/api/bulk-moderate/kind-counts?pubkey=${'a'.repeat(64)}`),
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('throws when the listing fails rather than returning zero counts', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false, status: 502, statusText: 'Bad Gateway', json: async () => ({ error: 'relay down' }),
      });

      await expect(getBulkKindCounts(API_URL, 'a'.repeat(64))).rejects.toThrow('relay down');
    });
  });

  describe('getBulkJobStatus', () => {
    it('GETs the job status by id', async () => {
      const job = {
        jobId: 'job-9', pubkey: 'a'.repeat(64), action: 'age-restrict-all', status: 'done',
        eventsProcessed: 3, mediaProcessed: 3, failures: [], createdAt: 't', updatedAt: 't',
      };
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => job });

      const res = await getBulkJobStatus(API_URL, 'job-9');

      expect(res.status).toBe('done');
      expect(res.mediaProcessed).toBe(3);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/bulk-moderate/status/job-9'),
        expect.objectContaining({ method: 'GET' }),
      );
    });
  });

  describe('resolution source truncation reporting (#221)', () => {
    function mockFetchOnce(body: unknown) {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => body });
    }

    it('normalizes the decisions TEXT timestamp to epoch milliseconds and carries truncated', async () => {
      mockFetchOnce({ success: true, decisions: [{ id: 1 }], truncated: true, oldest_covered: '2026-06-14 00:00:00' });

      const result = await getAllDecisions(API_URL);

      expect(result.items).toHaveLength(1);
      expect(result.truncated).toBe(true);
      // SQLite CURRENT_TIMESTAMP is UTC with no zone suffix. Parsing it as
      // local time would shift the reported coverage date by the TZ offset.
      expect(result.oldestCovered).toBe(Date.UTC(2026, 5, 14, 0, 0, 0));
    });

    // Midnight UTC only exposes the appended-Z guard under a negative runner
    // offset (west of UTC) -- a positive offset (east of UTC), including
    // conventional CI, leaves it silent. These two straddle midnight UTC in
    // both directions so dropping the `Z` suffix is caught on either side
    // (a runner sitting exactly at UTC still can't be shifted by any
    // fixture -- that's arithmetic, not a coverage gap).
    it('normalizes a decisions TEXT timestamp shortly after midnight UTC', async () => {
      mockFetchOnce({ success: true, decisions: [{ id: 1 }], truncated: true, oldest_covered: '2026-06-14 00:30:00' });

      const result = await getAllDecisions(API_URL);

      expect(result.oldestCovered).toBe(Date.UTC(2026, 5, 14, 0, 30, 0));
    });

    it('normalizes a decisions TEXT timestamp shortly before midnight UTC', async () => {
      mockFetchOnce({ success: true, decisions: [{ id: 1 }], truncated: true, oldest_covered: '2026-06-14 23:30:00' });

      const result = await getAllDecisions(API_URL);

      expect(result.oldestCovered).toBe(Date.UTC(2026, 5, 14, 23, 30, 0));
    });

    // Zone-less but ISO-shaped (a 'T' separator, no trailing 'Z'). Neither
    // current endpoint emits this shape, but the zone-suffix check must key
    // on 'Z', not 'T' -- keying on 'T' would pass this through to Date.parse
    // as-is, which parses it as LOCAL time and reintroduces the exact UTC
    // bug this function exists to prevent.
    it('normalizes a zone-less ISO-style timestamp (T but no Z) as UTC', async () => {
      mockFetchOnce({ success: true, decisions: [{ id: 1 }], truncated: true, oldest_covered: '2026-06-14T00:30:00' });

      const result = await getAllDecisions(API_URL);

      expect(result.oldestCovered).toBe(Date.UTC(2026, 5, 14, 0, 30, 0));
    });

    it('normalizes the label unix seconds to epoch milliseconds', async () => {
      mockFetchOnce({ success: true, events: [], truncated: true, oldest_covered: 1_760_000_000 });

      const result = await fetchResolutionLabels(API_URL);

      expect(result.truncated).toBe(true);
      expect(result.oldestCovered).toBe(1_760_000_000_000);
    });

    it('defaults to not-truncated when the worker predates the field', async () => {
      // Pages and the worker deploy separately, so the new frontend must not
      // read a missing field as "truncated" and warn on every load.
      mockFetchOnce({ success: true, decisions: [{ id: 1 }] });

      const result = await getAllDecisions(API_URL);

      expect(result.truncated).toBe(false);
      expect(result.oldestCovered).toBeNull();
    });

    it('reports an unparseable oldest_covered as null instead of NaN', async () => {
      mockFetchOnce({ success: true, decisions: [], truncated: false, oldest_covered: 'not-a-timestamp' });

      const result = await getAllDecisions(API_URL);

      expect(result.oldestCovered).toBeNull();
    });

    it('fetchResolutionLabels defaults to not-truncated when the worker predates the field', async () => {
      // Mirrors getAllDecisions' equivalent test above: a missing field must
      // not read as "truncated", or every load against an older worker warns.
      mockFetchOnce({ success: true, events: [] });

      const result = await fetchResolutionLabels(API_URL);

      expect(result.truncated).toBe(false);
      expect(result.oldestCovered).toBeNull();
    });
  });

  describe('per-call timeout bound (#221)', () => {
    // Reports polls the four resolution reads every 15s and blocks the queue
    // until they land, so it passes a bound well under the 30s default: on a
    // COLD load there is no error yet to show an escape hatch for, and a 30s
    // timeout plus a retry strands the moderator on a bare skeleton for about a
    // minute. The bound has to actually reach AbortSignal.timeout to do that,
    // and it must stay OPT-IN so no existing caller silently gets a shorter
    // deadline than it was written for.
    function stubOk(body: unknown) {
      mockFetch.mockResolvedValue({ ok: true, json: async () => body });
    }

    it('forwards an explicit timeout on each of the four resolution reads', async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

      stubOk({ success: true, events: [] });
      await fetchResolutionLabels(API_URL, { timeoutMs: 8_000 });
      expect(timeoutSpy).toHaveBeenLastCalledWith(8_000);

      stubOk({ success: true, decisions: [] });
      await getAllDecisions(API_URL, { timeoutMs: 8_000 });
      expect(timeoutSpy).toHaveBeenLastCalledWith(8_000);

      // The two NIP-86 reads go through callRelayRpc, which took no options at
      // all before this change.
      stubOk({ success: true, result: [] });
      await listBannedPubkeys(API_URL, { timeoutMs: 8_000 });
      expect(timeoutSpy).toHaveBeenLastCalledWith(8_000);

      stubOk({ success: true, result: [] });
      await listBannedEvents(API_URL, { timeoutMs: 8_000 });
      expect(timeoutSpy).toHaveBeenLastCalledWith(8_000);

      // The report pane's third list read. It had no options parameter at all,
      // so it waited out the 30s default. So did the pane's copies of its two
      // siblings; only the queue's copies of those gave up at 8s.
      stubOk({ success: true, result: [] });
      await listSuspendedPubkeys(API_URL, { timeoutMs: 8_000 });
      expect(timeoutSpy).toHaveBeenLastCalledWith(8_000);

      timeoutSpy.mockRestore();
    });

    it('keeps the 30s default for those same reads when no bound is passed', async () => {
      // The parameter is optional and changes nothing for callers that omit it
      // (DebugPanel, and the list reads inside verifyPubkeyBanned and
      // verifyPubkeyUnbanned).
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

      stubOk({ success: true, events: [] });
      await fetchResolutionLabels(API_URL);
      expect(timeoutSpy).toHaveBeenLastCalledWith(30_000);

      stubOk({ success: true, decisions: [] });
      await getAllDecisions(API_URL);
      expect(timeoutSpy).toHaveBeenLastCalledWith(30_000);

      stubOk({ success: true, result: [] });
      await listBannedPubkeys(API_URL);
      expect(timeoutSpy).toHaveBeenLastCalledWith(30_000);

      stubOk({ success: true, result: [] });
      await listBannedEvents(API_URL);
      expect(timeoutSpy).toHaveBeenLastCalledWith(30_000);

      timeoutSpy.mockRestore();
    });

    it('leaves every other relay RPC on the 30s default', async () => {
      // callRelayRpc gained an options parameter; a moderation write must not
      // inherit the resolution reads' short deadline.
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

      stubOk({ success: true, result: null });
      await banPubkey(API_URL, 'a'.repeat(64));
      expect(timeoutSpy).toHaveBeenLastCalledWith(30_000);

      timeoutSpy.mockRestore();
    });

    it('reports the shortened bound in the timeout message, not the default', async () => {
      // The copy is derived from the bound actually used, so a moderator is not
      // told a read waited 30s when it waited 8.
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));

      await expect(getAllDecisions(API_URL, { timeoutMs: 8_000 })).rejects.toThrow(
        /Request to \/api\/decisions timed out after 8s\. Could not reach the relay\. Try again\./,
      );
    });

    it('reports the shortened bound for a relay RPC read too', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));

      await expect(listBannedEvents(API_URL, { timeoutMs: 8_000 })).rejects.toThrow(
        /Relay RPC 'listbannedevents' timed out after 8s\. Could not reach the relay\. Try again\./,
      );
    });
  });

  describe('getLinkedTickets', () => {
    it('GETs /api/tickets with event and pubkey params and returns tickets', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, tickets: [{ ticket_id: 1, status: 'open', url: 'u' }] }),
      });

      const out = await getLinkedTickets(API_URL, { eventId: 'e'.repeat(64), pubkey: 'p'.repeat(64) });

      const calledUrl = mockFetch.mock.calls[0][0] as string;
      expect(calledUrl).toContain(`${API_URL}/api/tickets?`);
      expect(calledUrl).toContain(`event=${'e'.repeat(64)}`);
      expect(calledUrl).toContain(`pubkey=${'p'.repeat(64)}`);
      expect(mockFetch.mock.calls[0][1]).toMatchObject({ method: 'GET' });
      expect(out).toEqual([{ ticket_id: 1, status: 'open', url: 'u' }]);
    });

    it('returns [] when the response carries no tickets', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });
      expect(await getLinkedTickets(API_URL, { eventId: 'e'.repeat(64) })).toEqual([]);
    });
  });

  describe('closeTicket', () => {
    it('POSTs /api/tickets/:id/close with no body and the login header', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });

      await closeTicket(API_URL, 555, { loginToken: 'tok' });

      expect(mockFetch).toHaveBeenCalledWith(
        `${API_URL}/api/tickets/555/close`,
        expect.objectContaining({
          method: 'POST',
          body: undefined,
          headers: expect.objectContaining({ 'X-Divine-Login-Token': 'tok' }),
        }),
      );
    });
  });

  // The worker records the moderator it verifies from the login header and
  // ignores any named in a body (#178). The client drops them too, so a caller
  // that still passes one (an untyped call, a stale object) sends none. Each row
  // passes every moderator field the old signatures took, where they took it.
  describe('no attribution request body carries moderatorPubkey, moderator_pubkey or actor', () => {
    const MOD = 'f'.repeat(64);
    const named = { moderatorPubkey: MOD, moderator_pubkey: MOD, actor: MOD };
    const PK = 'a'.repeat(64);
    // Untyped, as a stale or untyped caller would be.
    const loose = (fn: unknown) => fn as (...args: unknown[]) => Promise<unknown>;
    const CALLS: Array<[string, () => Promise<unknown>]> = [
      ['publishEvent', () => loose(publishEvent)(API_URL, { kind: 1, content: 'x', ...named })],
      ['publishLabel', () => loose(publishLabel)(API_URL, { targetType: 'event', targetValue: 'e1', namespace: 'ns', labels: ['l'], ...named })],
      ['publishLabelAndBan', () => loose(publishLabelAndBan)(API_URL, { targetType: 'pubkey', targetValue: PK, namespace: 'ns', labels: ['l'], shouldBan: true, ...named })],
      ['markAsReviewed', () => loose(markAsReviewed)(API_URL, 'event', 'e1', 'reviewed', 'c', MOD)],
      ['moderateAction', () => loose(moderateAction)(API_URL, { action: 'hide_event', eventId: 'e1', ...named })],
      ['restoreEvent', () => loose(restoreEvent)(API_URL, 'e1', MOD, 'r')],
      ['logDecision', () => loose(logDecision)(API_URL, { targetType: 'event', targetId: 'e1', action: 'x', ...named })],
      ['closeTicket', () => loose(closeTicket)(API_URL, 55, MOD)],
      ['confirmAutoHide', () => loose(confirmAutoHide)(API_URL, { eventId: 'e1', ...named })],
      ['updateAgeReviewCase', () => loose(updateAgeReviewCase)(API_URL, 'case-1', { state: 'x', ...named })],
      ['bulkModerate', () => loose(bulkModerate)(API_URL, PK, 'delete-kind', 'r', { kind: 7, ...named })],
      ['decideSexualQuarantine', () => loose(decideSexualQuarantine)(API_URL, 'e1', { revision: 1, decision: 'restore', reason: 'r', ...named })],
      ['deleteEvent', () => loose(deleteEvent)(API_URL, 'e1', 'r', PK)],
      ['hideEvent', () => loose(hideEvent)(API_URL, 'e1', 'r')],
      ['allowPubkey', () => loose(allowPubkey)(API_URL, PK)],
      ['banPubkey', () => loose(banPubkey)(API_URL, PK, 'r')],
      ['unbanPubkey', () => loose(unbanPubkey)(API_URL, PK)],
      ['suspendPubkey', () => loose(suspendPubkey)(API_URL, PK, 'r')],
      ['unsuspendPubkey', () => loose(unsuspendPubkey)(API_URL, PK)],
    ];

    it.each(CALLS)('%s', async (_name, invoke) => {
      mockFetch.mockImplementation(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ success: true, jobId: 'job-1', result: [] }),
      }));

      await invoke();

      expect(mockFetch).toHaveBeenCalled();
      for (const [, init] of mockFetch.mock.calls) {
        const raw = (init as RequestInit).body;
        if (raw === undefined) continue;
        const body = JSON.parse(raw as string);
        expect(body).not.toHaveProperty('moderatorPubkey');
        expect(body).not.toHaveProperty('moderator_pubkey');
        expect(body).not.toHaveProperty('actor');
      }
    });
  });

  describe('uncapped resolution sources', () => {
    function mockFetchOnce(body: unknown) {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => body });
    }

    it('carries the handling rows and auto-hide states through', async () => {
      const row = { target_type: 'pubkey', target_id: 'a'.repeat(64), action: 'reviewed', moderator_pubkey: null, at: 100 };
      mockFetchOnce({
        success: true,
        handling_rows: [row],
        states: [{ target_type: 'event', target_id: 'b'.repeat(64), action: 'auto_hidden', at: 90 }],
      });

      const result = await fetchResolutionState(API_URL);

      expect(result.handlingRows).toEqual([row]);
      expect(result.states).toEqual([
        { target_type: 'event', target_id: 'b'.repeat(64), action: 'auto_hidden', at: 90 },
      ]);
    });

    it('throws when the response has no handling rows, rather than reading an empty log', async () => {
      // An empty log would read every target as unhandled and un-hide handled work.
      mockFetchOnce({ success: true, states: [] });

      await expect(fetchResolutionState(API_URL)).rejects.toThrow('no handling_rows');
    });

    it('throws when the resolution-state read reports failure', async () => {
      // Returning empty here would be the #221 bug in client clothing: the queue
      // subtracts these targets, so an empty-but-failed read un-hides handled
      // work. It has to reach React Query as an error so the source registers as
      // unavailable and the queue blocks.
      mockFetchOnce({ success: false, error: 'Database not configured' });

      await expect(fetchResolutionState(API_URL)).rejects.toThrow('Database not configured');
    });

    it('normalizes the label-target unix-seconds bound to epoch milliseconds', async () => {
      mockFetchOnce({
        success: true,
        targets: [{ type: 'event', value: 'c'.repeat(64), at: 1_759_999_000 }],
        truncated: true,
        oldest_covered: 1_760_000_000,
      });

      const result = await fetchResolutionLabelTargets(API_URL);

      expect(result.targets).toEqual([{ type: 'event', value: 'c'.repeat(64), at: 1_759_999_000 }]);
      expect(result.truncated).toBe(true);
      expect(result.oldestCovered).toBe(1_760_000_000_000);
    });

    it('throws when the response has no states, rather than reading none', async () => {
      mockFetchOnce({ success: true, handling_rows: [] });

      await expect(fetchResolutionState(API_URL)).rejects.toThrow('no states');
    });

    it('throws when the label-target response has no targets, rather than reading none', async () => {
      mockFetchOnce({ success: true, truncated: false, oldest_covered: null });

      await expect(fetchResolutionLabelTargets(API_URL)).rejects.toThrow('no targets');
    });

    it('throws when a label target has no date, rather than dropping it', async () => {
      mockFetchOnce({ success: true, targets: [{ type: 'event', value: 'c'.repeat(64) }], truncated: false, oldest_covered: null });

      await expect(fetchResolutionLabelTargets(API_URL)).rejects.toThrow('no date');
    });

    it("keeps a label target's listAt, the newest label from before the cutoff", async () => {
      const target = { type: 'event', value: 'c'.repeat(64), at: 1_799_000_000, listAt: 1_759_999_000 };
      mockFetchOnce({ success: true, targets: [target], truncated: false, oldest_covered: null });

      const result = await fetchResolutionLabelTargets(API_URL);

      expect(result.targets).toEqual([target]);
    });

    it('throws when a label target has a listAt that is not a date', async () => {
      mockFetchOnce({
        success: true,
        targets: [{ type: 'event', value: 'c'.repeat(64), at: 1_799_000_000, listAt: 'soon' }],
        truncated: false,
        oldest_covered: null,
      });

      await expect(fetchResolutionLabelTargets(API_URL)).rejects.toThrow('no date');
    });

    it('throws when the label-target read reports failure', async () => {
      mockFetchOnce({ success: false, error: 'Relay query timed out before EOSE' });

      await expect(fetchResolutionLabelTargets(API_URL)).rejects.toThrow(
        'Relay query timed out before EOSE'
      );
    });

    it('reports an absent label bound as null rather than NaN', async () => {
      mockFetchOnce({ success: true, targets: [], truncated: false, oldest_covered: null });

      const result = await fetchResolutionLabelTargets(API_URL);

      expect(result.oldestCovered).toBeNull();
    });
  });
  describe('previewSuspensionMessage', () => {
    const PK = 'ab'.repeat(32);
    const SUSPENSION = { duration: { value: 3, unit: 'days' as const }, message: { reason: 'harassment_dms' as const, note: 'Invented.\nTwo lines.' } };
    function mockFetchOnce(body: unknown, ok = true, status = 200) {
      mockFetch.mockResolvedValueOnce({ ok, status, statusText: '', json: async () => body });
    }

    it('posts the account and the suspension to the preview route', async () => {
      mockFetchOnce({ text: 'Hi' });
      await previewSuspensionMessage(API_URL, PK, SUSPENSION);
      expect(mockFetch).toHaveBeenCalledWith(`${API_URL}/api/suspensions/message-preview`, expect.objectContaining({ method: 'POST' }));
      const init = mockFetch.mock.calls[0][1] as RequestInit;
      expect(JSON.parse(init.body as string)).toEqual({ pubkey: PK, suspension: SUSPENSION });
    });

    it('returns the text', async () => {
      mockFetchOnce({ text: 'Hi\nthere' });
      expect(await previewSuspensionMessage(API_URL, PK, SUSPENSION)).toEqual({ text: 'Hi\nthere' });
    });

    it.each([
      { cause: 'timeout', seconds: 3 }, { cause: 'status', status: 503 }, { cause: 'no_route' }, { cause: 'database' },
    ])('returns the cause %j', async (unavailable) => {
      mockFetchOnce({ unavailable });
      expect(await previewSuspensionMessage(API_URL, PK, SUSPENSION)).toEqual({ unavailable });
    });

    it.each([
      ['an empty object', {}],
      ['a non-string text', { text: 5 }],
      ['an unknown cause', { unavailable: { cause: 'maybe' } }],
      ['a cause that is only text', { unavailable: 'error' }],
      ['null', null],
    ])('reads %s as a relay-manager error', async (_name, body) => {
      mockFetchOnce(body);
      expect(await previewSuspensionMessage(API_URL, PK, SUSPENSION)).toEqual({ unavailable: { cause: 'internal' } });
    });

    // Each one as the real client throws it.
    const rejection = () => previewSuspensionMessage(API_URL, PK, SUSPENSION).then(() => { throw new Error('answered'); }, previewFailureFrom);

    it.each([404, 401, 500])('names the status when the worker refuses with %i', async (status) => {
      mockFetchOnce({ success: false, error: 'private words' }, false, status);
      expect(await rejection()).toEqual({ cause: 'worker_status', status });
    });

    it('says the worker never answered when the request fails, as it does offline', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      expect(await rejection()).toEqual({ cause: 'worker_no_answer' });
    });

    it('says the worker never answered when the request times out', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
      expect(await rejection()).toEqual({ cause: 'worker_no_answer' });
    });

    it('calls an answer that is not JSON a relay-manager error', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Sign in</html>', { status: 200 }));
      expect(await rejection()).toEqual({ cause: 'internal' });
    });

    it('rejects with ApiError on a non-2xx', async () => {
      mockFetchOnce({ success: false, error: 'bad', code: 'invalid_pubkey' }, false, 400);
      await expect(previewSuspensionMessage(API_URL, PK, SUSPENSION)).rejects.toBeInstanceOf(ApiError);
    });

    it('raises no sign-in prompt when the login is refused', async () => {
      const prompted = vi.fn();
      const unsubscribe = subscribeModeratorLoginRequired(prompted);
      mockFetchOnce({ success: false, error: 'login', code: 'moderator_login_required' }, false, 401);
      await expect(previewSuspensionMessage(API_URL, PK, SUSPENSION)).rejects.toMatchObject({ code: 'moderator_login_required' });
      unsubscribe();
      expect(prompted).not.toHaveBeenCalled();
    });
  });
});
