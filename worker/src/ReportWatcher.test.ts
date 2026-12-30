// ABOUTME: Tests for ReportWatcher Durable Object
// ABOUTME: Tests start/stop/status and WebSocket functionality

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { ReportWatcher, type ReportWatcherEnv, type ReportEvent, type ReportWatcherStatus, type AutoHideConfig } from './ReportWatcher';
import { AUTO_HIDE_ACTION } from '../../shared/autohide';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';

vi.mock('./relay-profile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./relay-profile')>();
  return {
    ...actual,
    fetchAccountIdentity: vi.fn().mockResolvedValue({ completed: true, profile: null }),
  };
});

vi.mock('./keycast-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./keycast-client')>();
  return {
    ...actual,
    getUserStatus: vi.fn().mockResolvedValue({ success: false, error: 'not configured' }),
  };
});
import { getUserStatus } from './keycast-client';
import { fetchAccountIdentity } from './relay-profile';

// Mock WebSocket instances created during tests
let mockWebSockets: MockWebSocket[] = [];

// Mock WebSocket class
class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  url: string;

  private listeners: Map<string, Array<(event: unknown) => void>> = new Map();

  constructor(url: string, _protocols?: string | string[]) {
    this.url = url;
    mockWebSockets.push(this);

    // Simulate async connection
    setTimeout(() => {
      if (this.readyState === MockWebSocket.CONNECTING) {
        this.readyState = MockWebSocket.OPEN;
        this.emit('open', {});
      }
    }, 0);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, []);
    }
    this.listeners.get(type)!.push(listener);
  }

  send = vi.fn();

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.emit('close', { code: 1000, reason: 'Normal closure' });
  }

  // Test helpers
  emit(type: string, event: unknown): void {
    const handlers = this.listeners.get(type) || [];
    for (const handler of handlers) {
      handler(event);
    }
  }

  simulateMessage(data: string): void {
    this.emit('message', { data });
  }

  simulateClose(code = 1000, reason = ''): void {
    this.readyState = MockWebSocket.CLOSED;
    this.emit('close', { code, reason });
  }
}

// Mock DurableObjectState
function createMockState() {
  const storage = new Map<string, unknown>();
  let alarmTime: number | null = null;
  let concurrencyGate: Promise<unknown> = Promise.resolve();

  const state = {
    id: { toString: () => 'test-id' },
    storage: {
      get: vi.fn(async <T>(key: string) => storage.get(key) as T | undefined),
      put: vi.fn(async (key: string, value: unknown) => {
        storage.set(key, value);
      }),
      delete: vi.fn(async (key: string) => storage.delete(key)),
      list: vi.fn(async ({ prefix = '', limit = Infinity }: { prefix?: string; limit?: number } = {}) =>
        new Map([...storage].filter(([key]) => key.startsWith(prefix)).slice(0, limit))),
      setAlarm: vi.fn(async (time: number) => {
        alarmTime = time;
      }),
      getAlarm: vi.fn(async () => alarmTime),
      deleteAlarm: vi.fn(async () => {
        alarmTime = null;
      }),
    },
    blockConcurrencyWhile: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => {
      const result = concurrencyGate.then(fn);
      concurrencyGate = result.catch(() => undefined);
      return result;
    }),
    waitUntil: vi.fn(),
  };
  Object.assign(state.storage, { transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(state.storage) });
  return state as unknown as DurableObjectState;
}

// Mock environment
function createMockEnv(overrides: Partial<ReportWatcherEnv> = {}): ReportWatcherEnv {
  return {
    // Valid test nsec (DO NOT USE IN PRODUCTION - this is a throwaway test key)
    NOSTR_NSEC: 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5',
    // Funnelcake serves NIP-86 at root path
    MANAGEMENT_PATH: '/',
    RELAY_URL: 'wss://relay.test.com',
    AUTO_HIDE_ENABLED: 'false',
    ...overrides,
  };
}

// Get the last created mock WebSocket
function getLastMockWebSocket(): MockWebSocket | null {
  return mockWebSockets.length > 0 ? mockWebSockets[mockWebSockets.length - 1] : null;
}

// A stable 64-character hex id for a short label: intake skips a report whose
// e tag is not one (#315).
function hexOf(label: string): string {
  const hex = Array.from(new TextEncoder().encode(label), b => b.toString(16).padStart(2, '0')).join('');
  return hex.padEnd(64, '0').slice(0, 64);
}

describe('ReportWatcher', () => {
  let watcher: ReportWatcher;
  let mockState: DurableObjectState;
  let mockEnv: ReportWatcherEnv;
  let originalWebSocket: typeof globalThis.WebSocket;

  beforeEach(() => {
    // Clear mock WebSockets
    mockWebSockets = [];

    // Save original WebSocket and replace with mock
    originalWebSocket = globalThis.WebSocket;
    (globalThis as unknown as Record<string, unknown>).WebSocket = MockWebSocket;

    mockState = createMockState();
    mockEnv = createMockEnv();
    watcher = new ReportWatcher(mockState, mockEnv);
  });

  afterEach(() => {
    // Restore original WebSocket
    globalThis.WebSocket = originalWebSocket;
  });

  describe('fetch /status', () => {
    it('should return initial status when not started', async () => {
      const request = new Request('https://do/status', { method: 'GET' });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(200);

      const body = await response.json() as { success: boolean; status: ReportWatcherStatus };
      expect(body.success).toBe(true);
      expect(body.status.running).toBe(false);
      expect(body.status.connected).toBe(false);
      expect(body.status.connectedAt).toBeNull();
      expect(body.status.lastEventAt).toBeNull();
      expect(body.status.eventsProcessed).toBe(0);
      expect(body.status.autoHideEnabled).toBe(false);
      expect(body.status.reconnectAttempts).toBe(0);
    });

    it('should reflect AUTO_HIDE_ENABLED from env', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({ AUTO_HIDE_ENABLED: 'true' });
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      const request = new Request('https://do/status', { method: 'GET' });
      const response = await watcher.fetch(request);
      const body = await response.json() as { status: { autoHideEnabled: boolean } };

      expect(body.status.autoHideEnabled).toBe(true);
    });
  });

  describe('event visibility coordination', () => {
    // A bare RegExp.test coerces its argument, so an array holding a valid id
    // would pass it and reach the relay and the decision log. Ids must also be
    // lowercase. Every route hands ids over in lowercase, except a resolution
    // label's `e` tag on /api/publish (see hex.ts).
    it.each([
      ['eventId as an array', { eventId: ['ab'.repeat(32)] }],
      ['moderatorPubkey as an array', { moderatorPubkey: ['cd'.repeat(32)] }],
      ['reportId as an array', { reportId: ['cd'.repeat(32)] }],
      ['reporterPubkey as an array', { reporterPubkey: ['cd'.repeat(32)] }],
      ['an uppercase eventId', { eventId: 'AB'.repeat(32) }],
      ['an uppercase moderatorPubkey', { moderatorPubkey: 'CD'.repeat(32) }],
      ['an uppercase reportId', { reportId: 'CD'.repeat(32) }],
      ['an uppercase reporterPubkey', { reporterPubkey: 'CD'.repeat(32) }],
    ])(
      'rejects %s before touching the relay or D1',
      async (_case, overrides) => {
        const statements: string[] = [];
        const db = {
          batch: vi.fn(async (batch: D1PreparedStatement[]) => Promise.all(batch.map(statement => statement.run()))),
          prepare: vi.fn().mockImplementation((sql: string) => {
            statements.push(sql);
            return {
              bind: vi.fn().mockReturnValue({
                run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
                first: vi.fn().mockResolvedValue(null),
              }),
              run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
            };
          }),
        } as unknown as D1Database;
        mockState = createMockState();
        mockEnv = createMockEnv({ DB: db });
        watcher = new ReportWatcher(mockState, mockEnv);
        const relayFetch = vi.fn();
        vi.stubGlobal('fetch', relayFetch);

        const response = await watcher.fetch(new Request('https://do/event-visibility', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ eventId: 'ab'.repeat(32), relayAction: 'hide', ...overrides }),
        }));

        expect(response.status).toBe(400);
        expect(statements).toEqual([]);
        expect(relayFetch).not.toHaveBeenCalled();
      },
    );

    it('records a resolution review without mutating relay visibility or direction', async () => {
      const statements: string[] = [];
      const db = {
        batch: vi.fn(async (statements: D1PreparedStatement[]) => Promise.all(statements.map(statement => statement.run()))),
        prepare: vi.fn().mockImplementation((sql: string) => {
          statements.push(sql);
          return {
            bind: vi.fn().mockReturnValue({
              run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
              first: vi.fn().mockResolvedValue(null),
            }),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
          };
        }),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      const relayFetch = vi.fn();
      vi.stubGlobal('fetch', relayFetch);

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId: 'ab'.repeat(32),
          relayAction: 'review',
          humanAction: 'dismissed',
        }),
      }));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, recorded: true });
      expect(relayFetch).not.toHaveBeenCalled();
      const reviewUpsert = statements.find(sql => sql.includes('INSERT INTO moderation_targets'));
      expect(reviewUpsert).toBeDefined();
      expect(reviewUpsert).not.toContain('last_human_action');
    });

    it.each([
      ['an active auto-hide', null, 'auto_hidden', 1],
      ['a later manual delete', 'delete_event', 'auto_hidden', 0],
      ['a confirmed auto-hide', null, 'auto_hide_confirmed', 0],
      ['an already restored auto-hide', null, 'auto_hide_restored', 0],
    ] as const)('dismisses %s without overriding a newer visibility decision', async (_case, lastHumanAction, autoHideAction, expectedAllows) => {
      const statements: string[] = [];
      const db = {
        batch: vi.fn(async (batch: D1PreparedStatement[]) => Promise.all(batch.map(statement => statement.run()))),
        prepare: vi.fn().mockImplementation((sql: string) => {
          statements.push(sql);
          return {
            bind: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
                ? { last_human_action: lastHumanAction, auto_hide_action: autoHideAction }
                : null),
              run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
            }),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
          };
        }),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      const relayFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: true }), { status: 200 }));
      vi.stubGlobal('fetch', relayFetch);

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId: 'ac'.repeat(32),
          relayAction: 'review',
          humanAction: 'false-positive',
        }),
      }));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, recorded: true });
      expect(relayFetch).toHaveBeenCalledTimes(expectedAllows);
      expect(statements.some(sql => sql.includes('auto_hide_action'))).toBe(true);
      expect(statements.filter(sql => sql.includes('INSERT INTO moderation_decisions'))).toHaveLength(expectedAllows);
    });

    it('still records the review when active auto-hide state cannot be read', async () => {
      const db = {
        batch: vi.fn(async (statements: D1PreparedStatement[]) => Promise.all(statements.map(statement => statement.run()))),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockImplementation(async () => {
              if (sql.includes('AS auto_hide_action')) throw new Error('state read failed');
              return null;
            }),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      const relayFetch = vi.fn();
      vi.stubGlobal('fetch', relayFetch);

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId: 'ad'.repeat(32),
          relayAction: 'review',
          humanAction: 'dismissed',
        }),
      }));

      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ success: false, error: 'state read failed', recorded: true });
      expect(relayFetch).not.toHaveBeenCalled();
    });

    it('restores and records a review that resolves an unknown successful auto-hide', async () => {
      const decisionActions: string[] = [];
      const db = {
        batch: vi.fn(async (batch: D1PreparedStatement[]) => Promise.all(batch.map(statement => statement.run()))),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockImplementation((...args: unknown[]) => {
            if (sql.includes('INSERT INTO moderation_decisions')) decisionActions.push(String(args[1]));
            return {
              first: vi.fn().mockResolvedValue(null),
              run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
            };
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      const relayFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: true }), { status: 200 }));
      vi.stubGlobal('fetch', relayFetch);
      const eventId = 'a1'.repeat(32);
      await mockState.storage.put(`event-visibility:${eventId}`, 'unresolved-hide');

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'review', humanAction: 'false-positive' }),
      }));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, recorded: true });
      expect(relayFetch).toHaveBeenCalledTimes(1);
      expect(decisionActions).toContain('auto_hide_restored');
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBeUndefined();
    });

    it('retains unresolved state when review cannot restore the relay event', async () => {
      const db = {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(null),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        }),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 500, statusText: 'relay unavailable' })));
      const eventId = 'a4'.repeat(32);
      await mockState.storage.put(`event-visibility:${eventId}`, 'unresolved-hide');

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'review', humanAction: 'dismissed' }),
      }));

      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ success: false, recorded: true });
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBe('unresolved-hide');
    });

    it('confirms an unresolved successful auto-hide when no restore won', async () => {
      const decisionActions: string[] = [];
      const db = {
        batch: vi.fn(async (batch: D1PreparedStatement[]) => Promise.all(batch.map(statement => statement.run()))),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockImplementation((...args: unknown[]) => {
            if (sql.includes('INSERT INTO moderation_decisions')) decisionActions.push(String(args[1]));
            return {
              first: vi.fn().mockResolvedValue(null),
              run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
            };
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      const eventId = 'a2'.repeat(32);
      await mockState.storage.put(`event-visibility:${eventId}`, 'unresolved-hide');

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'confirm' }),
      }));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, recorded: true });
      expect(decisionActions).toContain('auto_hide_confirmed');
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBeUndefined();
    });

    it('retains unresolved state when confirmation cannot read restore direction', async () => {
      const db = {
        batch: vi.fn(),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockImplementation(() => {
              if (sql.includes('last_human_action IN')) return Promise.reject(new Error('direction unavailable'));
              return Promise.resolve(null);
            }),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      const eventId = 'a3'.repeat(32);
      await mockState.storage.put(`event-visibility:${eventId}`, 'unresolved-hide');

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'confirm' }),
      }));

      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ success: false, recorded: false, error: 'Human restore state is unavailable' });
      expect(db.batch).not.toHaveBeenCalled();
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBe('unresolved-hide');
    });

    it('keeps unresolved confirmation in conflict when a human restore won', async () => {
      const db = {
        batch: vi.fn(),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('last_human_action IN') ? { 1: 1 } : null),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      const eventId = 'a5'.repeat(32);
      await mockState.storage.put(`event-visibility:${eventId}`, 'unresolved-hide');

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'confirm' }),
      }));

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ success: false, recorded: false, conflict: true });
      expect(db.batch).not.toHaveBeenCalled();
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBe('unresolved-hide');
    });

    it.each([
      ['confirm then restore', ['confirm', 'review'], [200, 200], 0, 'auto_hide_confirmed'],
      ['restore then confirm', ['review', 'confirm'], [200, 409], 1, 'auto_hide_restored'],
    ] as const)('serializes %s without confirming visible content', async (_case, operations, statuses, expectedAllows, finalAction) => {
      let autoHideAction = 'auto_hidden';
      const db = {
        batch: vi.fn(async (batch: D1PreparedStatement[]) => Promise.all(batch.map(statement => statement.run()))),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockImplementation((...args: unknown[]) => ({
            first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
              ? { last_human_action: null, auto_hide_action: autoHideAction }
              : null),
            run: vi.fn().mockImplementation(async () => {
              if (sql.includes('INSERT INTO moderation_decisions')) autoHideAction = String(args[1]);
              return { success: true, meta: { changes: 1 } };
            }),
          })),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      const relayFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: true }), { status: 200 }));
      vi.stubGlobal('fetch', relayFetch);
      const eventId = 'ae'.repeat(32);
      const request = (relayAction: 'confirm' | 'review') => watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction, humanAction: relayAction === 'review' ? 'dismissed' : undefined }),
      }));

      const responses = await Promise.all(operations.map(request));

      expect(responses.map(response => response.status)).toEqual(statuses);
      expect(relayFetch).toHaveBeenCalledTimes(expectedAllows);
      expect(autoHideAction).toBe(finalAction);
    });

    it('rejects confirmation after the relay restored even when the atomic D1 record failed', async () => {
      const db = {
        batch: vi.fn().mockRejectedValue(new Error('restore record failed')),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
              ? { last_human_action: null, auto_hide_action: 'auto_hidden' }
              : null),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      mockState = createMockState();
      watcher = new ReportWatcher(mockState, createMockEnv({ DB: db }));
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: true }), { status: 200 })));
      const eventId = 'af'.repeat(32);
      const send = (relayAction: 'review' | 'confirm') => watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction, humanAction: relayAction === 'review' ? 'dismissed' : undefined }),
      }));

      const restore = await send('review');
      await (watcher as unknown as {
        executeAutoHide(event: ReportEvent, category: string, targetId: string, tier: string): Promise<void>;
      }).executeAutoHide({ id: 'report', pubkey: 'reporter' } as ReportEvent, 'sexual_minors', eventId, 'Immediate');
      const confirm = await send('confirm');

      expect(restore.status).toBe(502);
      expect(await restore.json()).toMatchObject({ success: false, recorded: false });
      expect(confirm.status).toBe(409);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(db.batch).toHaveBeenCalledTimes(1);
    });

    it('atomically records an explicit restore of active auto-hidden content', async () => {
      const statements: string[] = [];
      const decisionArgs: unknown[][] = [];
      const db = {
        batch: vi.fn().mockResolvedValue([]),
        prepare: vi.fn().mockImplementation((sql: string) => {
          statements.push(sql);
          return {
            bind: vi.fn().mockImplementation((...args: unknown[]) => {
              if (sql.includes('INSERT INTO moderation_decisions')) decisionArgs.push(args);
              return {
                first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
                  ? { last_human_action: null, auto_hide_action: 'auto_hidden' }
                  : null),
                run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
              };
            }),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
          };
        }),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: true }), { status: 200 })));

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId: 'b0'.repeat(32),
          relayAction: 'allow',
          humanAction: 'allow_event',
          reason: 'False positive',
          moderatorPubkey: 'b'.repeat(64),
        }),
      }));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, recorded: true });
      expect(db.batch).toHaveBeenCalledTimes(1);
      expect(statements.some(sql => sql.includes('INSERT INTO moderation_decisions'))).toBe(true);
      expect(decisionArgs).toContainEqual([
        'b0'.repeat(32),
        'auto_hide_restored',
        'False positive',
        'b'.repeat(64),
        '',
        '',
      ]);
    });

    it('atomically records dismissal restore attribution', async () => {
      const decisionArgs: unknown[][] = [];
      const db = {
        batch: vi.fn().mockResolvedValue([]),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockImplementation((...args: unknown[]) => {
            if (sql.includes('INSERT INTO moderation_decisions')) decisionArgs.push(args);
            return {
              first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
                ? { last_human_action: null, auto_hide_action: 'auto_hidden' }
                : null),
              run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
            };
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: true }), { status: 200 })));

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId: 'b2'.repeat(32),
          relayAction: 'review',
          humanAction: 'false-positive',
          reason: 'Moderator comment',
          moderatorPubkey: 'c'.repeat(64),
        }),
      }));

      expect(response.status).toBe(200);
      expect(decisionArgs).toContainEqual([
        'b2'.repeat(32),
        'auto_hide_restored',
        'Moderator comment',
        'c'.repeat(64),
        '',
        '',
      ]);
    });

    it('rejects malformed attribution before a coordinator relay call', async () => {
      const relayFetch = vi.fn();
      vi.stubGlobal('fetch', relayFetch);

      const send = (body: Record<string, unknown>) => watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId: 'b3'.repeat(32), relayAction: 'confirm', ...body }),
      }));
      const responses = await Promise.all([
        send({ moderatorPubkey: ['forged'] }),
        send({ reportId: 'forged' }),
        send({ reporterPubkey: 'forged' }),
      ]);

      expect(responses.map(response => response.status)).toEqual([400, 400, 400]);
      expect(relayFetch).not.toHaveBeenCalled();
    });

    it('does not let a raw allowevent bypass historical dedup for a later report', async () => {
      const db = {
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('action IN (?, ?)') ? { present: 1 } : null),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db, AUTO_HIDE_ENABLED: 'true' }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const relayMethods: string[] = [];
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
        relayMethods.push((JSON.parse(raw) as { method: string }).method);
        return new Response(JSON.stringify({ result: true }), { status: 200 });
      }));
      const eventId = 'b1'.repeat(32);

      const allow = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'allow' }),
      }));
      await (watcher as unknown as {
        handleReportEvent(event: ReportEvent): Promise<void>;
      }).handleReportEvent({
        id: 'report',
        pubkey: 'reporter',
        kind: 1984,
        created_at: 1,
        content: 'report',
        tags: [
          ['report', 'sexual_minors'],
          ['e', eventId],
          ['client', 'diVine'],
        ],
      });

      expect(allow.status).toBe(200);
      expect(relayMethods).toEqual(['allowevent', 'banevent']);
    });

    it('re-admits a report after raw allow exposes a confirmed auto-hide', async () => {
      let humanReviewed = false;
      let autoHideAction = 'auto_hidden';
      const db = {
        batch: vi.fn().mockImplementation(async () => {
          humanReviewed = true;
          autoHideAction = 'auto_hide_confirmed';
          return [];
        }),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockImplementation(async () => {
              if (sql.includes('AS auto_hide_action')) {
                return { last_human_action: null, auto_hide_action: autoHideAction };
              }
              if (sql.includes('last_human_action IN')) return null;
              if (sql.includes('ever_human_reviewed')) return humanReviewed ? { present: 1 } : null;
              if (sql.includes('action IN (?, ?)')) return { present: 1 };
              return null;
            }),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db, AUTO_HIDE_ENABLED: 'true' }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const relayMethods: string[] = [];
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
        relayMethods.push((JSON.parse(raw) as { method: string }).method);
        return new Response(JSON.stringify({ result: true }), { status: 200 });
      }));
      const eventId = 'b4'.repeat(32);

      const confirm = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'confirm' }),
      }));
      await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'allow' }),
      }));
      await (watcher as unknown as { handleReportEvent(event: ReportEvent): Promise<void> }).handleReportEvent({
        id: 'd1'.repeat(32),
        pubkey: 'd2'.repeat(32),
        kind: 1984,
        created_at: 1,
        content: 'report',
        tags: [['report', 'sexual_minors'], ['e', eventId], ['client', 'diVine']],
      });

      expect(confirm.status).toBe(200);
      expect(relayMethods).toEqual(['allowevent', 'banevent']);
    });

    it('does not re-hide an explicitly restored event after a redundant raw allow', async () => {
      const db = {
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(
              sql.includes('ever_human_reviewed') || sql.includes('last_human_action IN')
                ? { present: 1 }
                : null,
            ),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db, AUTO_HIDE_ENABLED: 'true' }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const relayMethods: string[] = [];
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
        relayMethods.push((JSON.parse(raw) as { method: string }).method);
        return new Response(JSON.stringify({ result: true }), { status: 200 });
      }));
      const eventId = 'b7'.repeat(32);

      await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'allow' }),
      }));
      await (watcher as unknown as { handleReportEvent(event: ReportEvent): Promise<void> }).handleReportEvent({
        id: 'd5'.repeat(32),
        pubkey: 'd6'.repeat(32),
        kind: 1984,
        created_at: 1,
        content: 'report',
        tags: [['report', 'sexual_minors'], ['e', eventId], ['client', 'diVine']],
      });

      expect(relayMethods).toEqual(['allowevent']);
    });

    it('rejects confirmation while a raw allow is visible', async () => {
      const db = {
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
              ? { last_human_action: null, auto_hide_action: 'auto_hidden' }
              : null),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      const relayFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: true }), { status: 200 }));
      vi.stubGlobal('fetch', relayFetch);
      const eventId = 'b5'.repeat(32);

      await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'allow' }),
      }));
      const confirm = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'confirm' }),
      }));

      expect(confirm.status).toBe(409);
      expect(relayFetch).toHaveBeenCalledTimes(1);
    });

    it('replaces a stale hide tombstone when raw allow makes content visible', async () => {
      const db = {
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('action IN (?, ?)') ? { present: 1 } : null),
            run: vi.fn().mockImplementation(async () => {
              if (sql.includes('INSERT INTO moderation_targets')) throw new Error('direction failed');
              return { success: true, meta: { changes: 1 } };
            }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db, AUTO_HIDE_ENABLED: 'true' }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const relayMethods: string[] = [];
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
        relayMethods.push((JSON.parse(raw) as { method: string }).method);
        return new Response(JSON.stringify({ result: true }), { status: 200 });
      }));
      const eventId = 'b6'.repeat(32);

      await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'hide', humanAction: 'hide_event' }),
      }));
      await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'allow' }),
      }));
      await (watcher as unknown as { handleReportEvent(event: ReportEvent): Promise<void> }).handleReportEvent({
        id: 'd3'.repeat(32),
        pubkey: 'd4'.repeat(32),
        kind: 1984,
        created_at: 1,
        content: 'report',
        tags: [['report', 'sexual_minors'], ['e', eventId], ['client', 'diVine']],
      });

      expect(relayMethods).toEqual(['banevent', 'allowevent', 'banevent']);
    });

    it('allows confirmation after a newer manual hide direction', async () => {
      const db = {
        batch: vi.fn(async (batch: D1PreparedStatement[]) => Promise.all(batch.map(statement => statement.run()))),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
              ? { last_human_action: 'hide_event', auto_hide_action: 'auto_hidden' }
              : null),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId: 'ba'.repeat(32), relayAction: 'confirm' }),
      }));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, recorded: true });
    });

    it('confirms unresolved ledger state after a manual hide consumed its tombstone', async () => {
      const db = {
        batch: vi.fn(async (batch: D1PreparedStatement[]) => Promise.all(batch.map(statement => statement.run()))),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
              ? { last_human_action: 'delete_event', auto_hide_action: 'auto_hide_unresolved' }
              : null),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId: 'b9'.repeat(32), relayAction: 'confirm' }),
      }));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, recorded: true });
    });

    it('does not overclaim confirmation when its atomic D1 record fails', async () => {
      const db = {
        batch: vi.fn().mockRejectedValue(new Error('batch failed')),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
              ? { last_human_action: null, auto_hide_action: 'auto_hidden' }
              : null),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));

      const response = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId: 'bb'.repeat(32), relayAction: 'confirm' }),
      }));

      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ success: false, recorded: false });
    });

    it('does not restore after a coordinated hide whose direction failed to record', async () => {
      let failDirection = true;
      const db = {
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue(sql.includes('AS auto_hide_action')
              ? { last_human_action: null, auto_hide_action: 'auto_hidden' }
              : null),
            run: vi.fn().mockImplementation(async () => {
              if (failDirection && sql.includes('INSERT INTO moderation_targets')) throw new Error('direction failed');
              return { success: true, meta: { changes: 1 } };
            }),
          }),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      watcher = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      const relayFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: true }), { status: 200 }));
      vi.stubGlobal('fetch', relayFetch);
      const eventId = 'bc'.repeat(32);
      const send = (relayAction: 'hide' | 'review', humanAction?: string) => watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction, humanAction }),
      }));

      const hide = await send('hide', 'delete_event');
      failDirection = false;
      await send('hide');
      await (watcher as unknown as {
        executeAutoHide(event: ReportEvent, category: string, targetId: string, tier: string): Promise<void>;
      }).executeAutoHide({ id: 'report', pubkey: 'reporter' } as ReportEvent, 'sexual_minors', eventId, 'Immediate');
      const dismiss = await send('review', 'dismissed');

      expect(await hide.json()).toMatchObject({ success: true, recorded: false });
      expect(await dismiss.json()).toMatchObject({ success: true, recorded: true });
      expect(relayFetch).toHaveBeenCalledTimes(3);
    });

    it('serializes a newer human delete after auto-hide compensation', async () => {
      const order: string[] = [];
      const db = {
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockImplementation((...args: unknown[]) => ({
            first: vi.fn().mockResolvedValue(sql.includes('last_human_action') ? { present: 1 } : null),
            run: vi.fn().mockImplementation(async () => {
              if (sql.includes('INSERT INTO moderation_targets')) order.push(`db:${String(args[2])}`);
              return { success: true, meta: { changes: 1 } };
            }),
          })),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
        const method = (JSON.parse(raw) as { method: string }).method;
        order.push(`relay:${method}`);
        return new Response(JSON.stringify({ result: true }), { status: 200 });
      }));

      const eventId = 'cd'.repeat(32);
      const autoHide = (watcher as unknown as {
        executeAutoHide(event: ReportEvent, category: string, targetId: string, tier: string): Promise<void>;
      }).executeAutoHide({ id: 'report', pubkey: 'reporter' } as ReportEvent, 'sexual_minors', eventId, 'Immediate');
      const humanDelete = watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId,
          relayAction: 'hide',
          reason: 'Deleted by moderator',
          humanAction: 'delete_event',
        }),
      }));

      const [, deleteResponse] = await Promise.all([autoHide, humanDelete]);
      expect(deleteResponse.status).toBe(200);
      expect(order.filter(entry => entry.startsWith('relay:'))).toEqual([
        'relay:banevent',
        'relay:allowevent',
        'relay:banevent',
      ]);
      expect(order[order.length - 1]).toBe('db:delete_event');
    });

    it('keeps a newer coordinated hide authoritative over an older allow and admitted auto-hide', async () => {
      const order: string[] = [];
      let latestHumanAction: string | null = null;
      const db = {
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockImplementation((...args: unknown[]) => ({
            first: vi.fn().mockImplementation(async () => {
              if (sql.includes('ever_human_reviewed')) return latestHumanAction ? { present: 1 } : null;
              if (sql.includes('last_human_action')) {
                return ['allow_event', 'restore_event', 'auto_hide_restored'].includes(latestHumanAction || '')
                  ? { present: 1 }
                  : null;
              }
              return null;
            }),
            run: vi.fn().mockImplementation(async () => {
              if (sql.includes('INSERT INTO moderation_targets') && typeof args[2] === 'string') {
                latestHumanAction = args[2];
                order.push(`db:${latestHumanAction}`);
              }
              return { success: true, meta: { changes: 1 } };
            }),
          })),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
        })),
      } as unknown as D1Database;
      mockState = createMockState();
      mockEnv = createMockEnv({ DB: db });
      watcher = new ReportWatcher(mockState, mockEnv);
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
        order.push(`relay:${(JSON.parse(raw) as { method: string }).method}`);
        return new Response(JSON.stringify({ result: true }), { status: 200 });
      }));

      const eventId = 'ef'.repeat(32);
      const request = (relayAction: 'allow' | 'hide', humanAction: string) => watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction, humanAction }),
      }));
      const allowResponse = await request('allow', 'allow_event');
      const hideResponse = await request('hide', 'delete_event');
      await (watcher as unknown as {
        executeAutoHide(event: ReportEvent, category: string, targetId: string, tier: string): Promise<void>;
      }).executeAutoHide({ id: 'report', pubkey: 'reporter' } as ReportEvent, 'sexual_minors', eventId, 'Immediate');

      expect(allowResponse.status).toBe(200);
      expect(hideResponse.status).toBe(200);
      expect(order).toEqual([
        'relay:allowevent',
        'db:allow_event',
        'relay:banevent',
        'db:delete_event',
      ]);
      expect(latestHumanAction).toBe('delete_event');
    });
  });

  describe('fetch /start', () => {
    it('should start the watcher', async () => {
      const request = new Request('https://do/start', { method: 'POST' });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(200);

      const body = await response.json() as { success: boolean; message: string; status: ReportWatcherStatus };
      expect(body.success).toBe(true);
      expect(body.message).toBe('Started');
      expect(body.status.running).toBe(true);
    });

    it('should create WebSocket connection', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));

      const ws = getLastMockWebSocket();
      expect(ws).not.toBeNull();
      expect(ws!.url).toBe('wss://relay.test.com');
    });

    it('should persist state after starting', async () => {
      const request = new Request('https://do/start', { method: 'POST' });
      await watcher.fetch(request);

      expect(mockState.storage.put).toHaveBeenCalledWith('watcherState', expect.objectContaining({
        running: true,
      }));
    });

    it('should schedule health check alarm', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));

      expect(mockState.storage.setAlarm).toHaveBeenCalled();
    });

    it('should return already running if called twice', async () => {
      const startRequest = new Request('https://do/start', { method: 'POST' });
      await watcher.fetch(startRequest);

      const response = await watcher.fetch(startRequest);
      const body = await response.json() as { message: string };

      expect(body.message).toBe('Already running');
    });
  });

  describe('deliberate stop marker', () => {
    const post = (path: string) => new Request(`https://do${path}`, { method: 'POST' });
    const status = async (w: ReportWatcher) =>
      ((await (await w.fetch(new Request('https://do/status'))).json()) as { status: ReportWatcherStatus }).status;
    const reload = async () => {
      const w = new ReportWatcher(mockState, mockEnv);
      await mockState.blockConcurrencyWhile(async () => {});
      return w;
    };

    afterEach(() => vi.restoreAllMocks());

    it('is null for a watcher that was never started', async () => {
      expect((await status(watcher)).deliberatelyStoppedAt).toBeNull();
    });

    it('records the stop time in milliseconds (like connectedAt) on /stop', async () => {
      await watcher.fetch(post('/start'));
      vi.spyOn(Date, 'now').mockReturnValue(1_795_595_801_234);
      await watcher.fetch(post('/stop'));
      expect((await status(watcher)).deliberatelyStoppedAt).toBe(1_795_595_801_234);
    });

    it('records a /stop sent to a watcher that was never started, and it survives a reload', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_795_595_801_234);
      const res = await watcher.fetch(post('/stop'));
      expect(((await res.json()) as { message: string }).message).toBe('Already stopped');
      expect((await status(watcher)).deliberatelyStoppedAt).toBe(1_795_595_801_234);
      const s = await status(await reload());
      expect(s.running).toBe(false);
      expect(s.deliberatelyStoppedAt).toBe(1_795_595_801_234);
    });

    it('keeps the original stop time when /stop is repeated', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_795_595_801_000);
      await watcher.fetch(post('/start'));
      await watcher.fetch(post('/stop'));
      now.mockReturnValue(1_795_595_999_000);
      await watcher.fetch(post('/stop'));
      expect((await status(watcher)).deliberatelyStoppedAt).toBe(1_795_595_801_000);
    });

    it('clears the persisted stop marker on /start', async () => {
      await watcher.fetch(post('/start'));
      await watcher.fetch(post('/stop'));
      await watcher.fetch(post('/start'));
      expect((await status(watcher)).deliberatelyStoppedAt).toBeNull();
      const restarted = await status(await reload());
      expect(restarted.running).toBe(true);
      expect(restarted.deliberatelyStoppedAt).toBeNull();
    });

    it('survives a reload of the Durable Object', async () => {
      await watcher.fetch(post('/start'));
      await watcher.fetch(post('/stop'));
      const at = (await status(watcher)).deliberatelyStoppedAt;
      expect(at).not.toBeNull();
      const s = await status(await reload());
      expect(s.running).toBe(false);
      expect(s.deliberatelyStoppedAt).toBe(at);
    });

    describe('/recover (the health check nudge)', () => {
      it('leaves a deliberately stopped watcher stopped, and says so', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(1_795_595_801_234);
        await watcher.fetch(post('/start'));
        await watcher.fetch(post('/stop'));
        const res = await watcher.fetch(post('/recover'));
        expect(res.status).toBe(200);
        const body = await res.json() as { success: boolean; message: string; status: ReportWatcherStatus };
        expect(body.success).toBe(true);
        expect(body.message).toMatch(/deliberately stopped/i);
        expect(body.message).toContain('2026-11-25T08:36:41.234Z');
        expect(body.status.running).toBe(false);
        expect(body.status.deliberatelyStoppedAt).toBe(1_795_595_801_234);
        expect(getLastMockWebSocket()?.readyState).toBe(MockWebSocket.CLOSED);
      });

      it('keeps the stop across a reload', async () => {
        await watcher.fetch(post('/start'));
        await watcher.fetch(post('/stop'));
        const at = (await status(watcher)).deliberatelyStoppedAt;
        const reloaded = await reload();
        await reloaded.fetch(post('/recover'));
        const s = await status(reloaded);
        expect(s.running).toBe(false);
        expect(s.deliberatelyStoppedAt).toBe(at);
      });

      it('starts a watcher that was never started, like /start', async () => {
        const body = await (await watcher.fetch(post('/recover'))).json() as { message: string; status: ReportWatcherStatus };
        expect(body.message).toBe('Started');
        expect(body.status.running).toBe(true);
        expect(getLastMockWebSocket()).not.toBeNull();
      });

      it('is a no-op on a running watcher', async () => {
        await watcher.fetch(post('/start'));
        const body = await (await watcher.fetch(post('/recover'))).json() as { message: string };
        expect(body.message).toBe('Already running');
      });

      it('/start still resumes a deliberately stopped watcher and clears the marker', async () => {
        await watcher.fetch(post('/start'));
        await watcher.fetch(post('/stop'));
        await watcher.fetch(post('/recover'));
        const body = await (await watcher.fetch(post('/start'))).json() as { status: ReportWatcherStatus };
        expect(body.status.running).toBe(true);
        expect(body.status.deliberatelyStoppedAt).toBeNull();
      });

      it('only answers POST', async () => {
        expect((await watcher.fetch(new Request('https://do/recover'))).status).toBe(404);
      });
    });

    describe('state saved by a worker that predates the marker', () => {
      // Before the marker existed, watcherState was written only by /start, /stop
      // and after an auto-hide, so a stored running:false is a deliberate stop.
      it('treats stored running:false without the field as a deliberate stop, stamped at load time, and persists it', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(1_795_595_801_234);
        await mockState.storage.put('watcherState', { running: false, eventsProcessed: 7, eventsAutoHidden: 2 });
        const s = await status(await reload());
        expect(s.running).toBe(false);
        expect(s.deliberatelyStoppedAt).toBe(1_795_595_801_234);
        expect(await mockState.storage.get('watcherState')).toMatchObject({
          running: false, deliberatelyStoppedAt: 1_795_595_801_234, eventsProcessed: 7, eventsAutoHidden: 2,
        });
      });

      it('keeps the load-time stamp on a later reload (not re-stamped)', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(1_795_595_801_234);
        await mockState.storage.put('watcherState', { running: false, eventsProcessed: 0, eventsAutoHidden: 0 });
        await reload();
        vi.spyOn(Date, 'now').mockReturnValue(1_795_999_999_000);
        expect((await status(await reload())).deliberatelyStoppedAt).toBe(1_795_595_801_234);
      });

      it('/recover leaves such a stop stopped', async () => {
        await mockState.storage.put('watcherState', { running: false, eventsProcessed: 0, eventsAutoHidden: 0 });
        const w = await reload();
        const body = await (await w.fetch(post('/recover'))).json() as { message: string; status: ReportWatcherStatus };
        expect(body.message).toMatch(/deliberately stopped/i);
        expect(body.status.running).toBe(false);
        expect(getLastMockWebSocket()).toBeNull();
      });

      it('stored running:true gets no marker and connects', async () => {
        await mockState.storage.put('watcherState', { running: true, eventsProcessed: 0, eventsAutoHidden: 0 });
        const s = await status(await reload());
        expect(s.running).toBe(true);
        expect(s.deliberatelyStoppedAt).toBeNull();
        expect(getLastMockWebSocket()).not.toBeNull();
      });

      it('a stored null (current build) stays null', async () => {
        await mockState.storage.put('watcherState', { running: false, eventsProcessed: 0, eventsAutoHidden: 0, deliberatelyStoppedAt: null });
        expect((await status(await reload())).deliberatelyStoppedAt).toBeNull();
      });

      it('no stored state at all stays eligible for /recover', async () => {
        const body = await (await (await reload()).fetch(post('/recover'))).json() as { message: string; status: ReportWatcherStatus };
        expect(body.message).toBe('Started');
        expect(body.status.running).toBe(true);
      });
    });
  });

  describe('fetch /stop', () => {
    it('should stop the watcher', async () => {
      // First start it
      const startRequest = new Request('https://do/start', { method: 'POST' });
      await watcher.fetch(startRequest);

      // Then stop it
      const stopRequest = new Request('https://do/stop', { method: 'POST' });
      const response = await watcher.fetch(stopRequest);

      expect(response.status).toBe(200);

      const body = await response.json() as { success: boolean; message: string; status: ReportWatcherStatus };
      expect(body.success).toBe(true);
      expect(body.message).toBe('Stopped');
      expect(body.status.running).toBe(false);
      expect(body.status.connected).toBe(false);
    });

    it('should close WebSocket connection', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));

      // Wait for connection
      await new Promise(resolve => setTimeout(resolve, 10));

      // Get reference to WebSocket before stopping
      const ws = getLastMockWebSocket();

      await watcher.fetch(new Request('https://do/stop', { method: 'POST' }));

      expect(ws?.readyState).toBe(MockWebSocket.CLOSED);
    });

    it('should return already stopped if not running', async () => {
      const request = new Request('https://do/stop', { method: 'POST' });
      const response = await watcher.fetch(request);
      const body = await response.json() as { message: string };

      expect(body.message).toBe('Already stopped');
    });

    it('should persist state after stopping', async () => {
      // Start first
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));

      // Then stop
      await watcher.fetch(new Request('https://do/stop', { method: 'POST' }));

      // Check the last call to put was with stopped state
      const putCalls = (mockState.storage.put as ReturnType<typeof vi.fn>).mock.calls;
      const lastCall = putCalls[putCalls.length - 1];
      expect(lastCall[1]).toMatchObject({
        running: false,
      });
    });
  });

  describe('fetch unknown path', () => {
    it('should return 404 for unknown paths', async () => {
      const request = new Request('https://do/unknown', { method: 'GET' });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(404);

      const body = await response.json() as { error: string };
      expect(body.error).toBe('Not found');
    });
  });

  describe('WebSocket subscription', () => {
    it('should subscribe to kind 1984 on connection', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));

      // Wait for connection and subscription
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      expect(ws!.send).toHaveBeenCalledWith(
        expect.stringContaining('"kinds":[1984]')
      );
    });

    it('should send CLOSE on disconnect', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Manually set readyState to OPEN for test
      const ws = getLastMockWebSocket();
      ws!.readyState = MockWebSocket.OPEN;

      await watcher.fetch(new Request('https://do/stop', { method: 'POST' }));

      expect(ws!.send).toHaveBeenCalledWith(
        expect.stringContaining('CLOSE')
      );
    });
  });

  // A relay that accepts the socket but never acknowledges the live REQ would
  // leave the watcher on a dead subscription: nothing arrives and, without
  // EOSE, the heartbeat must not move. The watchdog drops that socket so the
  // backoff reconnect resubscribes and catch-up plans the gap.
  describe('live subscription EOSE watchdog', () => {
    const LIVE_EOSE_TIMEOUT_MS = 60_000;
    const eose = (ws: MockWebSocket) => ws.simulateMessage(JSON.stringify(['EOSE', 'auto-hide-reports']));
    const status = async () =>
      ((await (await watcher.fetch(new Request('https://do/status'))).json()) as { status: ReportWatcherStatus }).status;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    const reconnectDelay = async () => (await mockState.storage.getAlarm())! - Date.now();

    it('closes a socket whose live subscription has no EOSE 60 s after the REQ', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      const ws = getLastMockWebSocket()!;
      expect(ws.readyState).toBe(MockWebSocket.OPEN);

      await vi.advanceTimersByTimeAsync(LIVE_EOSE_TIMEOUT_MS - 1);
      expect(ws.readyState).toBe(MockWebSocket.OPEN);
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.readyState).toBe(MockWebSocket.CLOSED);
      expect(await status()).toMatchObject({ connected: false, reconnectAttempts: 1 });
    });

    it('repeated stalls keep growing the reconnect backoff', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(LIVE_EOSE_TIMEOUT_MS);
      expect(await status()).toMatchObject({ connected: false, reconnectAttempts: 1 });
      const first = await reconnectDelay();

      // The reconnect alarm opens a new socket, whose REQ also gets no EOSE.
      await watcher.alarm();
      await vi.advanceTimersByTimeAsync(0);
      expect(getLastMockWebSocket()!.readyState).toBe(MockWebSocket.OPEN);
      await vi.advanceTimersByTimeAsync(LIVE_EOSE_TIMEOUT_MS);
      expect(await status()).toMatchObject({ connected: false, reconnectAttempts: 2 });
      const second = await reconnectDelay();
      expect(first).toBeLessThanOrEqual(1000);
      expect(second).toBeGreaterThan(1500);
    });

    it('schedules the reconnect itself when the hung peer never answers the close', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      const ws = getLastMockWebSocket()!;
      // A black-holed relay: close() starts the handshake, no close event comes.
      ws.close = () => { ws.readyState = MockWebSocket.CLOSING; };
      await vi.advanceTimersByTimeAsync(LIVE_EOSE_TIMEOUT_MS);
      expect(await status()).toMatchObject({ connected: false, reconnectAttempts: 1 });
      expect(await reconnectDelay()).toBeLessThanOrEqual(1000);
      // The subscription is closed before the socket.
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify(['CLOSE', 'auto-hide-reports']));

      // The close event finally arrives: no second reconnect.
      ws.simulateClose(1006, 'late');
      expect(await status()).toMatchObject({ reconnectAttempts: 1 });
    });

    it('arms before sending the REQ, so a send that throws still gets the socket dropped', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      const ws = getLastMockWebSocket()!;
      ws.send.mockImplementation(() => { throw new Error('send failed'); });
      await vi.advanceTimersByTimeAsync(0);
      expect(ws.readyState).toBe(MockWebSocket.OPEN);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(LIVE_EOSE_TIMEOUT_MS);
      expect(ws.readyState).toBe(MockWebSocket.CLOSED);
      expect(await status()).toMatchObject({ connected: false, reconnectAttempts: 1 });
    });

    it('a replaced socket\'s late open sends no REQ on either socket', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      const old = getLastMockWebSocket()!;
      (watcher as unknown as { connectToRelay(): void }).connectToRelay();
      await vi.advanceTimersByTimeAsync(0);
      const tracked = getLastMockWebSocket()!;
      const reqs = (ws: MockWebSocket) => ws.send.mock.calls.filter(([data]) => String(data).startsWith('["REQ"')).length;
      expect(reqs(old)).toBe(1);
      expect(reqs(tracked)).toBe(1);

      old.emit('open', {});
      expect(reqs(old)).toBe(1);
      expect(reqs(tracked)).toBe(1);
    });

    it('does not fire once the live subscription has reached EOSE', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      const ws = getLastMockWebSocket()!;
      await vi.advanceTimersByTimeAsync(10_000);
      eose(ws);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(LIVE_EOSE_TIMEOUT_MS * 2);
      expect(ws.readyState).toBe(MockWebSocket.OPEN);
    });

    it('an EOSE for another subscription id does not disarm it', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      const ws = getLastMockWebSocket()!;
      ws.simulateMessage(JSON.stringify(['EOSE', 'some-other-sub']));
      await vi.advanceTimersByTimeAsync(LIVE_EOSE_TIMEOUT_MS);
      expect(ws.readyState).toBe(MockWebSocket.CLOSED);
    });

    it('an old socket\'s watchdog never closes the socket that replaced it', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      const old = getLastMockWebSocket()!;
      await vi.advanceTimersByTimeAsync(30_000);
      (watcher as unknown as { connectToRelay(): void }).connectToRelay();
      await vi.advanceTimersByTimeAsync(0);
      const tracked = getLastMockWebSocket()!;
      expect(tracked).not.toBe(old);

      // The old socket's 60 s passes; the new one is 30 s into its own.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(tracked.readyState).toBe(MockWebSocket.OPEN);
      // Its own watchdog still runs.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(tracked.readyState).toBe(MockWebSocket.CLOSED);
    });

    it('a replaced socket\'s late open does not disarm the tracked socket\'s watchdog', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      const old = getLastMockWebSocket()!;
      (watcher as unknown as { connectToRelay(): void }).connectToRelay();
      await vi.advanceTimersByTimeAsync(0);
      const tracked = getLastMockWebSocket()!;
      await vi.advanceTimersByTimeAsync(10_000);
      old.emit('open', {});
      await vi.advanceTimersByTimeAsync(LIVE_EOSE_TIMEOUT_MS - 10_000);
      expect(tracked.readyState).toBe(MockWebSocket.CLOSED);
    });

    it('is cleared by a stop', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await watcher.fetch(new Request('https://do/stop', { method: 'POST' }));
      expect(vi.getTimerCount()).toBe(0);
    });

    it('is cleared when its socket closes', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      getLastMockWebSocket()!.simulateClose(1006, 'dropped');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('message handling', () => {
    it('should process report events', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'abc123',
        pubkey: 'reporter_pubkey_here',
        kind: 1984,
        content: 'This is CSAM',
        tags: [
          ['e', 'a80952b40bc05e4af0d7a9921b47c7a1ba6b5ffda3b05ab76e07443d35b1c26c'],
          ['p', '719141117552f5841894a674ef0887333d8606abe9c0ffea136bc3e829c12bdc'],
          ['report', 'sexual_minors'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify([
        'EVENT',
        'auto-hide-reports',
        reportEvent,
      ]));

      // Check status shows events processed
      const response = await watcher.fetch(new Request('https://do/status', { method: 'GET' }));
      const body = await response.json() as { status: { eventsProcessed: number; lastEventAt: number } };

      expect(body.status.eventsProcessed).toBe(1);
      expect(body.status.lastEventAt).toBeGreaterThan(0);
    });

    it('should process report events with NIP-32 label tags', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      // NIP-32 label format: ["L", "MOD"], ["l", "<category>", "MOD"]
      const reportEvent: ReportEvent = {
        id: 'def456',
        pubkey: 'reporter_pubkey_here',
        kind: 1984,
        content: 'This is CSAM (label format)',
        tags: [
          ['e', 'a80952b40bc05e4af0d7a9921b47c7a1ba6b5ffda3b05ab76e07443d35b1c26c'],
          ['p', '719141117552f5841894a674ef0887333d8606abe9c0ffea136bc3e829c12bdc'],
          ['L', 'MOD'],
          ['l', 'sexual_minors', 'MOD'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify([
        'EVENT',
        'auto-hide-reports',
        reportEvent,
      ]));

      // Check status shows events processed
      const response = await watcher.fetch(new Request('https://do/status', { method: 'GET' }));
      const body = await response.json() as { status: { eventsProcessed: number; lastEventAt: number } };

      expect(body.status.eventsProcessed).toBe(1);
      expect(body.status.lastEventAt).toBeGreaterThan(0);
    });

    it('should ignore events for other subscriptions', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      ws!.simulateMessage(JSON.stringify([
        'EVENT',
        'other-subscription',
        { id: 'abc', kind: 1984, pubkey: 'x', content: '', tags: [], created_at: 0 },
      ]));

      const response = await watcher.fetch(new Request('https://do/status', { method: 'GET' }));
      const body = await response.json() as { status: { eventsProcessed: number } };

      expect(body.status.eventsProcessed).toBe(0);
    });
  });

  describe('state restoration', () => {
    it('should restore running state from storage', async () => {
      // Pre-populate storage
      const storedState = {
        running: true,
        eventsProcessed: 42,
      };
      (mockState.storage.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce(storedState);

      // Create new watcher (triggers restore)
      const restoredWatcher = new ReportWatcher(mockState, mockEnv);

      // Wait for blockConcurrencyWhile to complete
      await new Promise(resolve => setTimeout(resolve, 10));

      // Check status
      const request = new Request('https://do/status', { method: 'GET' });
      const response = await restoredWatcher.fetch(request);
      const body = await response.json() as { status: { running: boolean; eventsProcessed: number } };

      expect(body.status.running).toBe(true);
      expect(body.status.eventsProcessed).toBe(42);
    });

    it('should reconnect on restoration if was running', async () => {
      const storedState = {
        running: true,
        eventsProcessed: 0,
      };
      (mockState.storage.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce(storedState);

      // Create new watcher (triggers restore and reconnect)
      new ReportWatcher(mockState, mockEnv);

      // Wait for blockConcurrencyWhile to complete
      await new Promise(resolve => setTimeout(resolve, 10));

      // Should have created a WebSocket
      expect(getLastMockWebSocket()).not.toBeNull();
    });
  });

  describe('alarm handler', () => {
    it('should reconnect if connection lost', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Simulate connection loss
      const oldWs = getLastMockWebSocket();
      oldWs!.readyState = MockWebSocket.CLOSED;

      // Trigger alarm
      await watcher.alarm();

      // Should have created a new WebSocket
      expect(getLastMockWebSocket()).not.toBe(oldWs);
    });

    it('should skip alarm if not running', async () => {
      const wsCountBefore = mockWebSockets.length;

      // Trigger alarm without starting
      await watcher.alarm();

      // Should not have created a WebSocket
      expect(mockWebSockets.length).toBe(wsCountBefore);
    });
  });

  describe('auto-hide logic', () => {
    let mockFetch: ReturnType<typeof vi.fn>;
    let mockDbRun: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ result: true }),
      });
      vi.stubGlobal('fetch', mockFetch);

      mockDbRun = vi.fn().mockResolvedValue({ success: true });
      mockState = createMockState();
      mockEnv = createMockEnv({ AUTO_HIDE_ENABLED: 'true' });
      mockEnv.DB = {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            run: mockDbRun,
            first: vi.fn().mockResolvedValue(null),
          }),
        }),
      } as unknown as D1Database;
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));
    });

    it('should skip auto-hide when AUTO_HIDE_ENABLED is false', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({ AUTO_HIDE_ENABLED: 'false' });
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report123',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'CSAM report',
        tags: [
          ['e', 'a80952b40bc05e4af0d7a9921b47c7a1ba6b5ffda3b05ab76e07443d35b1c26c'],
          ['report', 'sexual_minors'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Should NOT have called fetch (banevent)
      expect(mockFetch).not.toHaveBeenCalled();
    });

    // NIP-01 ids are lowercase hex, and the relay bans and the decision log
    // match ids exactly, so a report's e tag is lowercased once at intake (#315).
    async function sendCsamReport(tags: string[][]) {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));
      getLastMockWebSocket()!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'c5'.repeat(32),
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'CSAM report',
        tags: [...tags, ['report', 'sexual_minors'], ['client', 'diVine']],
        created_at: Math.floor(Date.now() / 1000),
      }]));
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    it('hides an event reported in uppercase hex under its lowercase id', async () => {
      const eventId = 'ab'.repeat(32);
      await sendCsamReport([['e', eventId.toUpperCase()]]);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.method).toBe('banevent');
      expect(body.params[0]).toBe(eventId);
      // The human-review check and the decision log read and write the same id.
      const bindArgs = vi.mocked(mockEnv.DB!.prepare('').bind).mock.calls.flat();
      expect(bindArgs).toContain(eventId);
      expect(bindArgs).not.toContain(eventId.toUpperCase());
    });

    it('skips auto-hide for an e tag that is not a 64-character hex id', async () => {
      await sendCsamReport([['e', 'not-an-event-id']]);

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('does not hide the reported pubkey as an event when the e tag has no value', async () => {
      // A valueless e tag fell through to the p tag's value, which went to
      // the relay as an event id to ban.
      await sendCsamReport([['e', ''], ['p', 'cd'.repeat(32)]]);

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should skip auto-hide for non-qualifying categories', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report123',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'Spam report',
        tags: [
          ['e', 'a80952b40bc05e4af0d7a9921b47c7a1ba6b5ffda3b05ab76e07443d35b1c26c'],
          ['report', 'spam'],  // Not in auto-hide categories
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Should NOT have called fetch (banevent)
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should call banevent when enabled for qualifying category from trusted client', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report123',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'CSAM report',
        tags: [
          ['e', 'd7c15d3fdd387c1da8eaa611dae5dab89da152f80ec43085e9cdf7335bdc4df4'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should have called fetch (banevent)
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, options] = mockFetch.mock.calls[0];
      // Funnelcake serves NIP-86 at root path
      expect(url).toBe('https://relay.test.com/');
      expect(options.method).toBe('POST');

      const body = JSON.parse(options.body);
      expect(body.method).toBe('banevent');
      expect(body.params[0]).toBe('d7c15d3fdd387c1da8eaa611dae5dab89da152f80ec43085e9cdf7335bdc4df4');
    });

    // A list report goes to human review. Full-length hex, never truncated.
    const LIST_AUTHOR = 'f'.repeat(64);

    it('sends a list report to human review instead of auto-hiding it', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'list_report',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'List report',
        tags: [
          ['e', '62d9ea6a6a35385252e144be6dfce2b39ec15495d305b3e507bdbe3e2139e753'],
          ['p', LIST_AUTHOR],
          ['a', `30005:${LIST_AUTHOR}:faves`],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      }]));
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(mockFetch).not.toHaveBeenCalled();
      const bindArgs = (mockEnv.DB!.prepare('') as unknown as { bind: ReturnType<typeof vi.fn> })
        .bind.mock.calls.flat();
      expect(bindArgs).toContain(AUTO_HIDE_ACTION.skipped);
      expect(bindArgs).toContain('sexual_minors: list report, human review');
      // The category would have hidden a video on this one report, so the
      // skip raises an alert rather than waiting silently in the queue.
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringMatching(/^\[ALERT\].*list report.*sexual_minors/),
      );
      consoleError.mockRestore();
    });

    it('sends a list report to human review when its coordinate is uppercase hex', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'list_report_uppercase',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'List report',
        tags: [
          ['e', '62d9ea6a6a35385252e144be6dfce2b39ec15495d305b3e507bdbe3e2139e753'],
          ['p', LIST_AUTHOR],
          ['a', `30005:${LIST_AUTHOR.toUpperCase()}:faves`],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      }]));
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('still auto-hides a report whose a tag names something other than a list', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'video_report_with_a',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'Video report',
        tags: [
          ['e', '314973fab3b9e740732fee280c9857cee03a80f911e35f0718b86aae744b65b7'],
          ['a', `34236:${LIST_AUTHOR}:clip`],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      }]));
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).method).toBe('banevent');
    });

    it('should log decision to D1 on successful auto-hide', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report456',
        pubkey: 'reporter_pubkey_abc',
        kind: 1984,
        content: 'CSAM report',
        tags: [
          ['e', '0580073dff52d1c1925c1d3492121db835808045616e9a65805135efb2454e90'],
          ['l', 'sexual_minors', 'MOD'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should have logged to D1
      expect(mockEnv.DB!.prepare).toHaveBeenCalledWith(
        expect.stringContaining('moderation_decisions')
      );
      expect(mockDbRun).toHaveBeenCalled();
    });

    it('should increment eventsAutoHidden counter on success', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report789',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM',
        tags: [
          ['e', 'e784ab22005c5dc8bd8634c0d098a9eccf19ed842d11017299f451131ebb30d5'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Check status shows eventsAutoHidden
      const response = await watcher.fetch(new Request('https://do/status', { method: 'GET' }));
      const body = await response.json() as { status: { eventsAutoHidden: number } };

      expect(body.status.eventsAutoHidden).toBe(1);
    });

    it('should log failure when banevent fails', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      });

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report_fail',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM',
        tags: [
          ['e', 'e784ab22005c5dc8bd8634c0d098a9eccf19ed842d11017299f451131ebb30d5'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should have logged failure to D1
      expect(mockDbRun).toHaveBeenCalled();

      // eventsAutoHidden should still be 0
      const response = await watcher.fetch(new Request('https://do/status', { method: 'GET' }));
      const body = await response.json() as { status: { eventsAutoHidden: number } };
      expect(body.status.eventsAutoHidden).toBe(0);
    });

    it('should skip processing if event is already auto-hidden (deduplication)', async () => {
      // Mock D1: no human resolution, but already auto-hidden
      mockEnv.DB = {
        prepare: vi.fn().mockImplementation((_sql: string) => ({
          bind: vi.fn().mockReturnValue({
            run: mockDbRun,
            first: vi.fn().mockResolvedValue(
              _sql.includes('moderation_targets') ? null : { 1: 1 }
            ),
          }),
        })),
      } as unknown as D1Database;

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'duplicate_report',
        pubkey: 'reporter',
        kind: 1984,
        content: 'Duplicate CSAM report',
        tags: [
          ['e', 'b336c622ef13d6bab9bc878cb5baf79d9d313bd35b22a98cdf552b1e586b26ee'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should NOT have called fetch (banevent) - event already hidden
      expect(mockFetch).not.toHaveBeenCalled();

      // eventsAutoHidden should be 0 (no new events hidden)
      const response = await watcher.fetch(new Request('https://do/status', { method: 'GET' }));
      const body = await response.json() as { status: { eventsAutoHidden: number } };
      expect(body.status.eventsAutoHidden).toBe(0);
    });

    it('should skip auto-hide for reports without a client tag', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'no_client_report',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report without client tag',
        tags: [
          ['e', 'e784ab22005c5dc8bd8634c0d098a9eccf19ed842d11017299f451131ebb30d5'],
          ['report', 'sexual_minors'],
          // No client tag
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should NOT have called fetch (banevent)
      expect(mockFetch).not.toHaveBeenCalled();

      // Should have logged a skip decision to D1
      expect(mockDbRun).toHaveBeenCalled();
    });

    it('should skip auto-hide for reports without an e tag (malformed)', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'no_e_tag_report',
        pubkey: 'reporter',
        kind: 1984,
        content: 'Report with no e tag',
        tags: [
          ['p', '3b5b64f2a44b655b0a91898ceae15b1c5c5c3562206d43947d1ba652c936cd9f'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should NOT have called fetch (banevent) — no event to ban
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should skip auto-hide for reports from untrusted clients', async () => {
      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'untrusted_client_report',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report from unknown client',
        tags: [
          ['e', 'e784ab22005c5dc8bd8634c0d098a9eccf19ed842d11017299f451131ebb30d5'],
          ['report', 'sexual_minors'],
          ['client', 'some-random-app'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should NOT have called fetch (banevent)
      expect(mockFetch).not.toHaveBeenCalled();

      // Should have logged a skip decision to D1
      expect(mockDbRun).toHaveBeenCalled();
    });

    // divine-mobile sends `Divine`; TRUSTED_CLIENTS carries the stylized `diVine`.
    it('should accept a trusted client whose casing differs (divine-mobile sends "Divine")', async () => {
      for (const clientName of ['Divine', 'DIVINE', ' divine ', 'Divine-Web']) {
        mockFetch.mockClear();
        mockFetch.mockResolvedValue({ ok: true, json: async () => ({ result: true }) });

        await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
        await new Promise(resolve => setTimeout(resolve, 10));
        const ws = getLastMockWebSocket();

        ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
          id: `case_insensitive_${clientName.trim()}`,
          pubkey: 'reporter',
          kind: 1984,
          content: 'CSAM report',
          tags: [
            ['e', hexOf(`target_${clientName.trim()}`)],
            ['report', 'sexual_minors'],
            ['client', clientName],
          ],
          created_at: Math.floor(Date.now() / 1000),
        }]));
        await new Promise(resolve => setTimeout(resolve, 50));

        // banevent must have been called: the report was NOT dropped by the gate
        expect(mockFetch, `client '${clientName}' should be trusted`).toHaveBeenCalled();
      }
    });

    it('should still reject a genuinely untrusted client regardless of casing', async () => {
      for (const clientName of ['Some-Random-App', 'notdivine', 'divine-evil']) {
        mockFetch.mockClear();

        await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
        await new Promise(resolve => setTimeout(resolve, 10));
        const ws = getLastMockWebSocket();

        ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
          id: `reject_${clientName}`,
          pubkey: 'reporter',
          kind: 1984,
          content: 'CSAM report',
          tags: [
            ['e', hexOf(`target_reject_${clientName}`)],
            ['report', 'sexual_minors'],
            ['client', clientName],
          ],
          created_at: Math.floor(Date.now() / 1000),
        }]));
        await new Promise(resolve => setTimeout(resolve, 50));

        expect(mockFetch, `client '${clientName}' must not be trusted`).not.toHaveBeenCalled();
      }
    });

    it('should accept reports from all configured trusted clients', async () => {
      for (const clientName of ['diVine', 'divine-web', 'divine-mobile']) {
        // Reset mocks for each iteration
        mockFetch.mockClear();
        mockFetch.mockResolvedValue({
          ok: true,
          json: async () => ({ result: true }),
        });
        mockDbRun.mockClear();
        mockEnv.DB = {
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnValue({
              run: mockDbRun,
              first: vi.fn().mockResolvedValue(null),
            }),
          }),
        } as unknown as D1Database;

        // Create fresh watcher for each client
        watcher = new ReportWatcher(mockState, mockEnv);
        await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
        await new Promise(resolve => setTimeout(resolve, 10));

        const ws = getLastMockWebSocket();
        const reportEvent: ReportEvent = {
          id: `report_${clientName}`,
          pubkey: 'reporter',
          kind: 1984,
          content: 'CSAM report',
          tags: [
            ['e', hexOf(`target_${clientName}`)],
            ['report', 'sexual_minors'],
            ['client', clientName],
          ],
          created_at: Math.floor(Date.now() / 1000),
        };

        ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
        await new Promise(resolve => setTimeout(resolve, 50));

        // Should have called fetch (banevent) for each trusted client
        expect(mockFetch).toHaveBeenCalledTimes(1);
      }
    });

    it('should skip auto-hide when target has human resolution', async () => {
      // Mock D1: moderation_targets returns a row (human reviewed),
      // moderation_decisions returns null (not already auto-hidden)
      mockEnv.DB = {
        prepare: vi.fn().mockImplementation((_sql: string) => ({
          bind: vi.fn().mockReturnValue({
            run: mockDbRun,
            first: vi.fn().mockResolvedValue(
              _sql.includes('moderation_targets') ? { 1: 1 } : null
            ),
          }),
        })),
      } as unknown as D1Database;

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report_human_reviewed',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report on already-reviewed content',
        tags: [
          ['e', '0e30f4e10fbb2305dcd4b0cddeb52c8d8da3bf0bb2c6af22ff69f167267b9e4f'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should NOT have called fetch (banevent) — human decision stands
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should proceed with auto-hide when no human resolution exists', async () => {
      // Mock D1: moderation_targets returns null (no human review),
      // moderation_decisions returns null (not already auto-hidden)
      mockEnv.DB = {
        prepare: vi.fn().mockImplementation((_sql: string) => ({
          bind: vi.fn().mockReturnValue({
            run: mockDbRun,
            first: vi.fn().mockResolvedValue(null),
          }),
        })),
      } as unknown as D1Database;

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report_no_human_review',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report on fresh content',
        tags: [
          ['e', '83cc7c6789788372dc50cb4e760351a11ede4c2b871c0e07efae3e0ed01534a4'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // SHOULD have called fetch (banevent) — no human decision, proceed
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('reverses an auto-hide when a human-review mark appears during the relay call', async () => {
      const prepare = vi.fn().mockImplementation((sql: string) => ({
        bind: vi.fn().mockReturnValue({
          run: mockDbRun,
          first: vi.fn().mockImplementation(() => {
            if (sql.includes('SELECT 1 FROM moderation_targets')) {
              return Promise.resolve(sql.includes('last_human_action') ? { 1: 1 } : null);
            }
            return Promise.resolve(null);
          }),
        }),
        run: mockDbRun,
      }));
      mockEnv.DB = {
        prepare,
      } as unknown as D1Database;

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      getLastMockWebSocket()!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'report_raced_restore',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report racing a restore',
        tags: [
          ['e', 'a3774dd812aca13ba046b51eaf754169ebd582ec24013c9d4992f1017dc7bf75'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      } satisfies ReportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      const methods = mockFetch.mock.calls.map(([, options]) => JSON.parse(options.body).method);
      expect(methods).toEqual(['banevent', 'allowevent']);
      expect(prepare.mock.calls.some(([sql]) => sql.includes('INSERT INTO moderation_decisions'))).toBe(true);
      const status = await watcher.fetch(new Request('https://do/status'));
      expect(await status.json()).toMatchObject({ status: { eventsAutoHidden: 0 } });
    });

    it('retains unresolved restore state when post-ban compensation fails', async () => {
      const decisions: string[] = [];
      let retrySettled = false;
      const eventId = 'e1'.repeat(32);
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ result: true }) })
        .mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Internal Server Error' })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ result: true }) });
      mockEnv.DB = {
        batch: vi.fn().mockImplementation(async () => {
          decisions.push('auto_hide_restored');
          retrySettled = true;
          return [{ success: true }, { success: true }];
        }),
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockImplementation((...args: unknown[]) => ({
            run: vi.fn().mockImplementation(async () => {
              if (sql.includes('INSERT INTO moderation_decisions')) decisions.push(args[2] as string);
              return { success: true };
            }),
            first: vi.fn().mockImplementation(() => {
              if (sql.includes('SELECT action FROM moderation_decisions')) {
                return Promise.resolve({
                  last_human_action: 'allow_event',
                  auto_hide_action: 'auto_hide_restore_failed',
                });
              }
              if (sql.includes('SELECT 1 FROM moderation_targets')) {
                return Promise.resolve(sql.includes('last_human_action') || retrySettled ? { 1: 1 } : null);
              }
              return Promise.resolve(null);
            }),
          })),
          run: mockDbRun,
        })),
      } as unknown as D1Database;

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      getLastMockWebSocket()!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'report_failed_restore_compensation',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report racing a restore whose compensation fails',
        tags: [
          ['e', eventId],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      } satisfies ReportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      const methods = mockFetch.mock.calls.map(([, options]) => JSON.parse(options.body).method);
      expect(methods).toEqual(['banevent', 'allowevent']);
      expect(decisions).toContain('auto_hide_restore_failed');
      expect(decisions).not.toContain('auto_hidden');
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBe('allow');
      const status = await watcher.fetch(new Request('https://do/status'));
      expect(await status.json()).toMatchObject({ status: { eventsAutoHidden: 0 } });

      const retry = await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'allow', humanAction: 'allow_event' }),
      }));
      expect(await retry.json()).toMatchObject({ success: true, recorded: true });
      expect(decisions).toContain('auto_hide_restored');
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBeUndefined();
      await (watcher as unknown as { handleReportEvent(event: ReportEvent): Promise<void> }).handleReportEvent({
        id: 'later_report_after_failed_compensation',
        pubkey: 'reporter',
        kind: 1984,
        created_at: 1,
        content: 'later report',
        tags: [['report', 'sexual_minors'], ['e', eventId], ['client', 'diVine']],
      });

      expect(mockFetch.mock.calls.map(([, options]) => JSON.parse(options.body).method))
        .toEqual(['banevent', 'allowevent', 'allowevent']);
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBeUndefined();
    });

    it('does not reverse an auto-hide when the latest human action is not a restore', async () => {
      mockEnv.DB = {
        prepare: vi.fn().mockImplementation((_sql: string) => ({
          bind: vi.fn().mockReturnValue({
            run: mockDbRun,
            first: vi.fn().mockResolvedValue(null),
          }),
          run: mockDbRun,
        })),
      } as unknown as D1Database;

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      getLastMockWebSocket()!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'report_raced_hide',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report racing a hide',
        tags: [
          ['e', '672ca215bda9c1f17274a4b671cd37f52977df1b96aefef731cede8a98e58ce5'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      } satisfies ReportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      const methods = mockFetch.mock.calls.map(([, options]) => JSON.parse(options.body).method);
      expect(methods).toEqual(['banevent']);
      const status = await watcher.fetch(new Request('https://do/status'));
      expect(await status.json()).toMatchObject({ status: { eventsAutoHidden: 1 } });
    });

    it('does not report a successful auto-hide when the post-ban restore read fails', async () => {
      const decisions: string[] = [];
      const eventId = 'e2'.repeat(32);
      mockEnv.DB = {
        prepare: vi.fn().mockImplementation((sql: string) => ({
          bind: vi.fn().mockImplementation((...args: unknown[]) => ({
            run: vi.fn().mockImplementation(async () => {
              if (sql.includes('INSERT INTO moderation_decisions')) decisions.push(args[2] as string);
              return { success: true };
            }),
            first: vi.fn().mockImplementation(() => {
              if (sql.includes('last_human_action')) return Promise.reject(new Error('D1 direction read failed'));
              return Promise.resolve(null);
            }),
          })),
          run: mockDbRun,
        })),
      } as unknown as D1Database;

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      getLastMockWebSocket()!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'report_unknown_raced_restore',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report racing an unavailable restore read',
        tags: [
          ['e', eventId],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      } satisfies ReportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      const methods = mockFetch.mock.calls.map(([, options]) => JSON.parse(options.body).method);
      expect(methods).toEqual(['banevent']);
      expect(decisions).toContain('auto_hide_unresolved');
      expect(decisions).not.toContain('auto_hidden');
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBe('unresolved-hide');
      const status = await watcher.fetch(new Request('https://do/status'));
      expect(await status.json()).toMatchObject({ status: { eventsAutoHidden: 0 } });

      await watcher.fetch(new Request('https://do/event-visibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, relayAction: 'allow' }),
      }));
      await (watcher as unknown as { handleReportEvent(event: ReportEvent): Promise<void> }).handleReportEvent({
        id: 'later_report_after_unknown_restore',
        pubkey: 'reporter',
        kind: 1984,
        created_at: 1,
        content: 'later report',
        tags: [['report', 'sexual_minors'], ['e', eventId], ['client', 'diVine']],
      });

      expect(mockFetch.mock.calls.map(([, options]) => JSON.parse(options.body).method))
        .toEqual(['banevent', 'allowevent', 'banevent']);
      expect(await mockState.storage.get(`event-visibility:${eventId}`)).toBe('unresolved-hide');

      const hiddenEventId = 'e3'.repeat(32);
      await mockState.storage.put(`event-visibility:${hiddenEventId}`, 'hide');
      await (watcher as unknown as { handleReportEvent(event: ReportEvent): Promise<void> }).handleReportEvent({
        id: 'report_preserving_hide_after_unknown',
        pubkey: 'reporter',
        kind: 1984,
        created_at: 1,
        content: 'report with an existing hide tombstone',
        tags: [['report', 'sexual_minors'], ['e', hiddenEventId], ['client', 'diVine']],
      });

      expect(await mockState.storage.get(`event-visibility:${hiddenEventId}`)).toBe('hide-unresolved');
    });

    it('should skip auto-hide when DB is unavailable', async () => {
      mockEnv.DB = undefined as unknown as D1Database;

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report_no_db',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report with no DB',
        tags: [
          ['e', 'db5fee9349dbfcf17a96110ce04e4e2f2979e739669fe5c927cec835326c5797'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should skip auto-hide when hasHumanResolution query fails', async () => {
      // Mock D1: moderation_targets query throws, moderation_decisions returns null
      mockEnv.DB = {
        prepare: vi.fn().mockImplementation((_sql: string) => ({
          run: mockDbRun,
          bind: vi.fn().mockReturnValue({
            run: mockDbRun,
            first: vi.fn().mockImplementation(() => {
              if (_sql.includes('moderation_targets')) {
                return Promise.reject(new Error('D1 query failed'));
              }
              return Promise.resolve(null);
            }),
          }),
        })),
      } as unknown as D1Database;

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'report_db_error',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM report with DB error',
        tags: [
          ['e', '1a6ec69bc2ddfc4c093aecafed181fd51a8a8051c0845fd6376eba04318bb322'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // A transient D1 failure must not override a possible human decision.
      expect(mockFetch).not.toHaveBeenCalled();
      expect(vi.mocked(mockEnv.DB!.prepare).mock.calls.some(([sql]) =>
        String(sql).includes('INSERT INTO moderation_decisions'))).toBe(true);
    });

    it('should respect custom TRUSTED_CLIENTS config', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({
        AUTO_HIDE_ENABLED: 'true',
        TRUSTED_CLIENTS: 'custom-app,another-app',
      });
      mockEnv.DB = {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            run: mockDbRun,
            first: vi.fn().mockResolvedValue(null),
          }),
        }),
      } as unknown as D1Database;
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();

      // Report from default client (diVine) should be rejected with custom config
      const reportEvent: ReportEvent = {
        id: 'divine_report',
        pubkey: 'reporter',
        kind: 1984,
        content: 'CSAM',
        tags: [
          ['e', 'e784ab22005c5dc8bd8634c0d098a9eccf19ed842d11017299f451131ebb30d5'],
          ['report', 'sexual_minors'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));
      await new Promise(resolve => setTimeout(resolve, 50));

      // diVine is NOT in custom trusted list
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('tier-aware auto-hide', () => {
    let mockFetch: ReturnType<typeof vi.fn>;
    let mockDb: {
      prepare: ReturnType<typeof vi.fn>;
    };

    function createMockDbResult(rows: unknown[] = []) {
      return {
        bind: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue(rows.length > 0 ? rows[0] : null),
        run: vi.fn().mockResolvedValue({ success: true }),
        all: vi.fn().mockResolvedValue({ results: rows }),
      };
    }

    function createReport(category: string, clientName: string = 'diVine'): ReportEvent {
      return {
        id: 'report-' + Math.random().toString(36).slice(2),
        pubkey: 'reporter-pubkey-' + Math.random().toString(36).slice(2),
        kind: 1984,
        content: 'test report',
        tags: [
          ['e', 'f38c246446b2099a7345404d2dc83d85b592777ae4b76e70cdd1f7f7cca62e16'],
          ['p', '223e255dcbb76985e4188a449ec0d909e4a6326c21dfec8f495ce4b77a60698a'],
          ['l', category, 'social.nos.ontology'],
          ['client', clientName],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };
    }

    beforeEach(async () => {
      mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ result: true }),
      });
      vi.stubGlobal('fetch', mockFetch);

      mockDb = {
        prepare: vi.fn().mockReturnValue(createMockDbResult()),
      };

      mockState = createMockState();
      mockEnv = createMockEnv({
        AUTO_HIDE_ENABLED: 'true',
        TRUSTED_CLIENTS: 'diVine,divine-web',
        DB: mockDb as unknown as D1Database,
      });
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));
    });

    it('should log auto_hide_pending for threshold-tier category below threshold', async () => {
      const countResult = createMockDbResult();
      countResult.first = vi.fn().mockResolvedValue({ count: 1 });

      mockDb.prepare = vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('COUNT(DISTINCT')) {
          return countResult;
        }
        return createMockDbResult();
      });

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const report = createReport('NS-sexualContent', 'diVine');
      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', report]));

      await new Promise(resolve => setTimeout(resolve, 50));

      const insertCalls = mockDb.prepare.mock.calls.filter(
        (call: string[]) => call[0]?.includes?.('INSERT') && call[0]?.includes?.('moderation_decisions')
      );
      expect(insertCalls.length).toBeGreaterThan(0);

      // Should NOT have called banEvent (below threshold)
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should auto-hide threshold-tier category when count reaches threshold', async () => {
      const countResult = createMockDbResult();
      countResult.first = vi.fn().mockResolvedValue({ count: 2 });

      mockDb.prepare = vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('COUNT(DISTINCT')) {
          return countResult;
        }
        return createMockDbResult();
      });

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const report = createReport('NS-sexualContent', 'diVine');
      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', report]));

      await new Promise(resolve => setTimeout(resolve, 50));

      // Should have called banEvent (threshold met)
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Should have pending + auto_hidden inserts
      const insertCalls = mockDb.prepare.mock.calls.filter(
        (call: string[]) => call[0]?.includes?.('INSERT') && call[0]?.includes?.('moderation_decisions')
      );
      expect(insertCalls.length).toBeGreaterThanOrEqual(2);
    });

    it('never auto-hides a list report, even once enough people report it', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const countResult = createMockDbResult();
      countResult.first = vi.fn().mockResolvedValue({ count: 2 });
      mockDb.prepare = vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('COUNT(DISTINCT')) {
          return countResult;
        }
        return createMockDbResult();
      });

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const report = createReport('NS-sexualContent', 'diVine');
      report.tags.push(['a', `30000:${'f'.repeat(64)}:crew`]);
      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', report]));
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(mockFetch).not.toHaveBeenCalled();
      // Threshold-tier categories wait for review without an alert. Filtered
      // to list-report alerts: earlier tests' async work can log others here.
      const listAlerts = consoleError.mock.calls
        .map(([message]) => String(message))
        .filter(message => message.startsWith('[ALERT]') && message.includes('list report'));
      expect(listAlerts).toEqual([]);
      consoleError.mockRestore();
    });

    it('should not require trusted client for threshold tier by default', async () => {
      const countResult = createMockDbResult();
      countResult.first = vi.fn().mockResolvedValue({ count: 2 });

      mockDb.prepare = vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('COUNT(DISTINCT')) {
          return countResult;
        }
        return createMockDbResult();
      });

      await watcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      // Untrusted client, threshold-tier category
      const report = createReport('NS-sexualContent', 'Amethyst');
      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', report]));

      await new Promise(resolve => setTimeout(resolve, 50));

      // Should still process (threshold tier doesn't require trusted client by default)
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('auto-hide config', () => {
    it('should seed default config from env vars on first boot', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({
        AUTO_HIDE_ENABLED: 'true',
        TRUSTED_CLIENTS: 'diVine,divine-web',
      });
      watcher = new ReportWatcher(mockState, mockEnv);

      await new Promise(resolve => setTimeout(resolve, 10));

      const request = new Request('https://do/config', { method: 'GET' });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(200);

      const body = await response.json() as { success: boolean; config: AutoHideConfig };
      expect(body.success).toBe(true);
      expect(body.config.enabled).toBe(true);
      expect(body.config.trustedClients).toEqual(['diVine', 'divine-web']);
      expect(body.config.tiers).toHaveLength(2);
      expect(body.config.tiers[0].kind).toBe('immediate');
      expect(body.config.tiers[0].name).toBe('Immediate');
      expect(body.config.tiers[0].categories).toContain('csam');
      expect(body.config.tiers[0].threshold).toBe(1);
      expect(body.config.tiers[0].requireTrustedClient).toBe(true);
      expect(body.config.tiers[1].kind).toBe('threshold');
      expect(body.config.tiers[1].name).toBe('Threshold');
      expect(body.config.tiers[1].threshold).toBe(2);
      expect(body.config.tiers[1].requireTrustedClient).toBe(false);
    });

    it('should return stored config when it exists', async () => {
      mockState = createMockState();
      const storedConfig: AutoHideConfig = {
        enabled: false,
        trustedClients: ['TestClient'],
        tiers: [
          { kind: 'immediate', name: 'Immediate', categories: ['csam'], threshold: 1, requireTrustedClient: true },
          { kind: 'threshold', name: 'Threshold', categories: ['NS-spam'], threshold: 5, requireTrustedClient: true },
        ],
      };
      // storage.get is an overloaded method (single key vs. key array). The DO only
      // calls the single-key form, so cast the single-key impl onto the mocked overload.
      vi.mocked(mockState.storage.get).mockImplementation(
        (async (key: string) => {
          if (key === 'autoHideConfig') return storedConfig;
          return undefined;
        }) as unknown as DurableObjectStorage['get'],
      );

      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      const request = new Request('https://do/config', { method: 'GET' });
      const response = await watcher.fetch(request);
      const body = await response.json() as { config: AutoHideConfig };

      expect(body.config.enabled).toBe(false);
      expect(body.config.trustedClients).toEqual(['TestClient']);
      expect(body.config.tiers[1].threshold).toBe(5);
    });

    it('should migrate legacy stored config missing tier kinds', async () => {
      mockState = createMockState();
      const legacyStoredConfig = {
        enabled: true,
        trustedClients: ['diVine'],
        tiers: [
          { name: 'Immediate', categories: ['csam'], threshold: 1, requireTrustedClient: true },
          { name: 'Threshold', categories: ['NS-spam'], threshold: 3, requireTrustedClient: false },
        ],
      };
      vi.mocked(mockState.storage.get).mockImplementation(
        (async (key: string) => {
          if (key === 'autoHideConfig') return legacyStoredConfig;
          return undefined;
        }) as unknown as DurableObjectStorage['get'],
      );

      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      const request = new Request('https://do/config', { method: 'GET' });
      const response = await watcher.fetch(request);
      const body = await response.json() as { config: AutoHideConfig };

      expect(body.config.tiers[0].kind).toBe('immediate');
      expect(body.config.tiers[1].kind).toBe('threshold');
      expect(mockState.storage.put).toHaveBeenCalledWith('autoHideConfig', {
        enabled: true,
        trustedClients: ['diVine'],
        tiers: [
          { kind: 'immediate', name: 'Immediate', categories: ['csam'], threshold: 1, requireTrustedClient: true },
          { kind: 'threshold', name: 'Threshold', categories: ['NS-spam'], threshold: 3, requireTrustedClient: false },
        ],
      });
    });

    it('should save valid config via PUT /config', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({ AUTO_HIDE_ENABLED: 'true' });
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      const newConfig: AutoHideConfig = {
        enabled: true,
        trustedClients: ['diVine', 'divine-web', 'divine-mobile'],
        tiers: [
          { kind: 'immediate', name: 'Immediate', categories: ['csam', 'NS-csam'], threshold: 1, requireTrustedClient: true },
          { kind: 'threshold', name: 'Threshold', categories: ['NS-sexualContent'], threshold: 3, requireTrustedClient: false },
        ],
      };

      const request = new Request('https://do/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newConfig),
      });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(200);
      const body = await response.json() as { success: boolean; config: AutoHideConfig };
      expect(body.success).toBe(true);
      expect(body.config.tiers[1].threshold).toBe(3);

      expect(mockState.storage.put).toHaveBeenCalledWith('autoHideConfig', newConfig);
    });

    it('should reject threshold tier with threshold < 2', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({ AUTO_HIDE_ENABLED: 'true' });
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      const badConfig: AutoHideConfig = {
        enabled: true,
        trustedClients: ['diVine'],
        tiers: [
          { kind: 'immediate', name: 'Immediate', categories: ['csam'], threshold: 1, requireTrustedClient: true },
          { kind: 'threshold', name: 'Threshold', categories: ['NS-spam'], threshold: 1, requireTrustedClient: false },
        ],
      };

      const request = new Request('https://do/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badConfig),
      });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(400);
      const body = await response.json() as { error: string };
      expect(body.error).toContain('threshold');
    });

    it('should reject immediate tier with threshold other than 1', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({ AUTO_HIDE_ENABLED: 'true' });
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      const badConfig: AutoHideConfig = {
        enabled: true,
        trustedClients: ['diVine'],
        tiers: [
          { kind: 'immediate', name: 'Immediate', categories: ['csam'], threshold: 2, requireTrustedClient: true },
          { kind: 'threshold', name: 'Threshold', categories: ['NS-spam'], threshold: 3, requireTrustedClient: false },
        ],
      };

      const request = new Request('https://do/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badConfig),
      });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(400);
      const body = await response.json() as { error: string };
      expect(body.error).toContain('exactly 1');
    });

    it('should reject tier with invalid kind', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({ AUTO_HIDE_ENABLED: 'true' });
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      const badConfig = {
        enabled: true,
        trustedClients: ['diVine'],
        tiers: [
          { kind: 'fast', name: 'Immediate', categories: ['csam'], threshold: 1, requireTrustedClient: true },
        ],
      };

      const request = new Request('https://do/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badConfig),
      });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(400);
      const body = await response.json() as { error: string };
      expect(body.error).toContain('kind');
    });

    it('should reject duplicate categories across tiers', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({ AUTO_HIDE_ENABLED: 'true' });
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      const badConfig: AutoHideConfig = {
        enabled: true,
        trustedClients: ['diVine'],
        tiers: [
          { kind: 'immediate', name: 'Immediate', categories: ['csam', 'NS-spam'], threshold: 1, requireTrustedClient: true },
          { kind: 'threshold', name: 'Threshold', categories: ['NS-spam'], threshold: 2, requireTrustedClient: false },
        ],
      };

      const request = new Request('https://do/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badConfig),
      });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(400);
      const body = await response.json() as { error: string };
      expect(body.error).toContain('duplicate');
    });

    it('should reject config with no trusted clients when a tier requires them', async () => {
      mockState = createMockState();
      mockEnv = createMockEnv({ AUTO_HIDE_ENABLED: 'true' });
      watcher = new ReportWatcher(mockState, mockEnv);
      await new Promise(resolve => setTimeout(resolve, 10));

      const badConfig: AutoHideConfig = {
        enabled: true,
        trustedClients: [],
        tiers: [
          { kind: 'immediate', name: 'Immediate', categories: ['csam'], threshold: 1, requireTrustedClient: true },
          { kind: 'threshold', name: 'Threshold', categories: ['NS-spam'], threshold: 2, requireTrustedClient: false },
        ],
      };

      const request = new Request('https://do/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badConfig),
      });
      const response = await watcher.fetch(request);

      expect(response.status).toBe(400);
      const body = await response.json() as { error: string };
      expect(body.error).toContain('trusted');
    });
  });

  describe('age review case creation', () => {
    let ageWatcher: ReportWatcher;
    let ageEnv: ReportWatcherEnv;
    let ageState: DurableObjectState;
    let mockDbRun: ReturnType<typeof vi.fn>;
    let mockDbFirst: ReturnType<typeof vi.fn>;
    const mockGetUserStatus = getUserStatus as ReturnType<typeof vi.fn>;

    function makeMockDb() {
      mockDbRun = vi.fn().mockResolvedValue({ success: true });
      mockDbFirst = vi.fn().mockResolvedValue(null);
      const boundMock = { run: mockDbRun, first: mockDbFirst };
      const stmtMock = {
        run: mockDbRun,
        first: mockDbFirst,
        bind: vi.fn().mockReturnValue(boundMock),
      };
      return {
        prepare: vi.fn().mockReturnValue(stmtMock),
      } as unknown as D1Database;
    }

    beforeEach(async () => {
      mockGetUserStatus.mockReset();
      mockGetUserStatus.mockResolvedValue({ success: false, error: 'not configured' });

      ageState = createMockState();
      ageEnv = createMockEnv({
        AUTO_HIDE_ENABLED: 'false',
        KEYCAST_URL: 'https://login.test.divine.video',
        KEYCAST_SERVICE_TOKEN: 'test-token',
      } as Partial<ReportWatcherEnv>);
      ageEnv.DB = makeMockDb();
      ageWatcher = new ReportWatcher(ageState, ageEnv);
      await new Promise(resolve => setTimeout(resolve, 10));
    });

    it('should create age review case for NS-underageUser reports and await completion', async () => {
      mockGetUserStatus.mockResolvedValue({
        success: true,
        pubkey: 'c44eb89bd15ff001a13e9af88e7112b1294ea60faba747c19d3d30e3fc2911ee',
        status: 'active',
        verified_minor: false,
      });

      await ageWatcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'underage_report_1',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'Underage user report',
        tags: [
          ['p', 'c44eb89bd15ff001a13e9af88e7112b1294ea60faba747c19d3d30e3fc2911ee'],
          ['l', 'NS-underageUser', 'social.nos.ontology'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));

      await vi.waitFor(() => {
        const prepareCalls = (ageEnv.DB!.prepare as ReturnType<typeof vi.fn>).mock.calls;
        const insertCall = prepareCalls.find(
          (c: unknown[]) => typeof c[0] === 'string' && c[0].includes('INSERT INTO age_review_cases')
        );
        expect(insertCall).toBeDefined();
      }, { timeout: 2000 });
    });

    it('still creates the age review case when the report also carries a CSAM label', async () => {
      await ageWatcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      getLastMockWebSocket()!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'underage_report_with_csam_label',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'Underage user report',
        tags: [
          ['p', 'c44eb89bd15ff001a13e9af88e7112b1294ea60faba747c19d3d30e3fc2911ee'],
          ['l', 'NS-underageUser', 'social.nos.ontology'],
          ['l', 'csam', 'MOD'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      }]));

      await vi.waitFor(() => {
        expect((ageEnv.DB!.prepare as ReturnType<typeof vi.fn>).mock.calls.some(
          (c: unknown[]) => typeof c[0] === 'string' && c[0].includes('INSERT INTO age_review_cases')
        )).toBe(true);
      }, { timeout: 2000 });
    });

    // Identity capture (#213). A suspended account's content is hidden from relay
    // queries, so the readable name has to be recorded when the case opens; it
    // cannot be resolved on read afterwards.
    function bindCallsFor(fragment: string): unknown[][] {
      const prepareMock = ageEnv.DB!.prepare as ReturnType<typeof vi.fn>;
      const matched = prepareMock.mock.calls
        .map((c, i) => ({ sql: String(c[0]), stmt: prepareMock.mock.results[i]?.value }))
        .filter((entry) => entry.sql.includes(fragment));
      return matched.flatMap((entry) =>
        (entry.stmt?.bind as ReturnType<typeof vi.fn> | undefined)?.mock.calls ?? []
      );
    }

    async function sendUnderageReport(reportId: string, reportedPubkey: string) {
      await ageWatcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));
      getLastMockWebSocket()!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: reportId,
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'Underage user report',
        tags: [
          ['p', reportedPubkey],
          ['l', 'NS-underageUser', 'social.nos.ontology'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      }]));
      await vi.waitFor(() => {
        expect((ageEnv.DB!.prepare as ReturnType<typeof vi.fn>).mock.calls.some(
          (c: unknown[]) => typeof c[0] === 'string' && c[0].includes('INSERT INTO age_review_cases')
        )).toBe(true);
      }, { timeout: 2000 });
    }

    /**
     * Identity binds on the main INSERT, by position:
     * 7 name, 8 nip05, 9 vine username, 10 identity_captured_at.
     * The last three binds belong to the atomic active-case predicate.
     * Membership assertions cannot distinguish these -- the row already binds
     * a deadline ISO timestamp, so a "some bind looks like a date" check passes
     * even when identity_captured_at is dropped entirely.
     */
    function identityBinds(expectedArity = 14) {
      // The SQL filter also matches the dedup SELECT and the decision log, and
      // flattening them together silently shifts every position. Pick the bind
      // call belonging to the INSERT itself, by its arity.
      const call = bindCallsFor('INSERT INTO age_review_cases')
        .find((binds: unknown[]) => binds.length === expectedArity);
      if (!call) throw new Error(`no INSERT bind call with ${expectedArity} params`);
      const [, , , , , , , name, nip05, vineUsername, capturedAt] = call as unknown[];
      return expectedArity === 14
        ? { name, nip05, vineUsername, capturedAt }
        // Auto-clear binds fewer leading columns: id, pubkey, reporter, report, then identity.
        : { name: call[4], nip05: call[5], vineUsername: call[6], capturedAt: call[7] };
    }

    // Cases are looked up by lowercase pubkey everywhere, so a p tag in
    // uppercase is lowercased before the duplicate check and the insert (#313).
    it('opens the case under the lowercase pubkey when the p tag is written in uppercase', async () => {
      const pubkey = 'cd'.repeat(32);
      await sendUnderageReport('d1'.repeat(32), pubkey.toUpperCase());

      const insert = bindCallsFor('INSERT INTO age_review_cases').find(binds => binds.length === 14);
      expect(insert?.[1]).toBe(pubkey);
      expect(bindCallsFor('age_review_cases').flat()).not.toContain(pubkey.toUpperCase());
    });

    it('refuses to open a case for a pubkey that is not lowercase hex, whoever calls it', async () => {
      await (ageWatcher as unknown as {
        createAgeReviewCase(event: ReportEvent, reportedPubkey: string): Promise<void>;
      }).createAgeReviewCase({
        id: 'd3'.repeat(32), pubkey: 'reporter_pubkey', kind: 1984, content: '',
        tags: [['l', 'NS-underageUser', 'social.nos.ontology']], created_at: Math.floor(Date.now() / 1000),
      }, 'CD'.repeat(32));

      expect(bindCallsFor('age_review_cases')).toEqual([]);
    });

    it('opens no case for a p tag that is not a 64-character hex id, and says why', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
      await ageWatcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));
      getLastMockWebSocket()!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', {
        id: 'd2'.repeat(32),
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'Underage user report',
        tags: [['p', 'not-a-pubkey'], ['l', 'NS-underageUser', 'social.nos.ontology'], ['client', 'diVine']],
        created_at: Math.floor(Date.now() / 1000),
      }]));
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(bindCallsFor('age_review_cases')).toEqual([]);
      // Intake skips it; the case-opening backstop is never reached.
      expect(consoleError).not.toHaveBeenCalledWith(expect.stringMatching(/Refusing to open an age review case/));
      // The drop is recorded, as the e-tag skip is.
      expect(consoleLog).toHaveBeenCalledWith(expect.stringMatching(/p tag is not a 64-character hex id, skipping age review/));
      consoleError.mockRestore();
      consoleLog.mockRestore();
    });

    it('records the captured handle on the case', async () => {
      mockGetUserStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false });
      vi.mocked(fetchAccountIdentity).mockResolvedValue({
        completed: true,
        profile: { name: 'Some One', nip05: 'x@y.z', isVineImport: false, vineUsername: undefined },
      });

      await sendUnderageReport('identity_report_1', '11'.repeat(32));

      expect(fetchAccountIdentity).toHaveBeenCalledWith('11'.repeat(32), expect.anything());
      const { name, nip05 } = identityBinds();
      expect(name).toBe('Some One');
      expect(nip05).toBe('x@y.z');
    });

    it('stamps identity_captured_at when the relay answered but had no profile', async () => {
      mockGetUserStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false });
      vi.mocked(fetchAccountIdentity).mockResolvedValue({ completed: true, profile: null });

      await sendUnderageReport('identity_report_2', '22'.repeat(32));

      const insertSql = (ageEnv.DB!.prepare as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((sql) => sql.includes('INSERT INTO age_review_cases'));
      expect(insertSql).toContain('identity_captured_at');

      // "Looked, found nothing" -- distinct from "never looked", which is what
      // the backfill uses to decide which rows to retry.
      const { name, capturedAt } = identityBinds();
      expect(name).toBeNull();
      expect(capturedAt).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/));
    });

    /**
     * The case this whole column exists for. A relay that times out or refuses
     * the socket has told us nothing about the account, so stamping would mark
     * the row "already looked" and exclude it from the backfill permanently --
     * just as enforcement is about to hide the profile for good.
     */
    it('leaves identity_captured_at null when the lookup never completed', async () => {
      mockGetUserStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false });
      vi.mocked(fetchAccountIdentity).mockResolvedValue({ completed: false, profile: null });

      await sendUnderageReport('identity_report_5', '55'.repeat(32));

      expect(identityBinds().capturedAt).toBeNull();
    });

    it('leaves identity_captured_at null when the lookup throws', async () => {
      mockGetUserStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false });
      vi.mocked(fetchAccountIdentity).mockRejectedValue(new Error('relay down'));

      await sendUnderageReport('identity_report_3', '33'.repeat(32));

      expect(mockDbRun).toHaveBeenCalled();
      expect(identityBinds().capturedAt).toBeNull();
    });

    // The auto-clear branch is a second, independent copy of the capture and
    // stamp logic. Asserting membership here would let a bind reorder or a
    // reintroduced unconditional stamp pass unnoticed on this path while the
    // main path stayed covered, so it gets the same positional treatment.
    it('records the captured identity on the auto-clear path too', async () => {
      mockGetUserStatus.mockResolvedValue({
        success: true, pubkey: '44'.repeat(32), status: 'active', verified_minor: true,
      });
      vi.mocked(fetchAccountIdentity).mockResolvedValue({
        completed: true,
        profile: { name: 'Cleared Person', nip05: 'x@y.z', isVineImport: false, vineUsername: 'ogname' },
      });

      await sendUnderageReport('identity_report_4', '44'.repeat(32));

      const { name, nip05, vineUsername, capturedAt } = identityBinds(8);
      expect(name).toBe('Cleared Person');
      expect(nip05).toBe('x@y.z');
      expect(vineUsername).toBe('ogname');
      expect(capturedAt).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/));
    });

    it('leaves identity_captured_at null on the auto-clear path when the lookup never completed', async () => {
      mockGetUserStatus.mockResolvedValue({
        success: true, pubkey: '66'.repeat(32), status: 'active', verified_minor: true,
      });
      vi.mocked(fetchAccountIdentity).mockResolvedValue({ completed: false, profile: null });

      await sendUnderageReport('identity_report_6', '66'.repeat(32));

      expect(identityBinds(8).capturedAt).toBeNull();
    });

    function routeRegistryLookup(result: unknown | Error) {
      const prepare = ageEnv.DB!.prepare as ReturnType<typeof vi.fn>;
      const fallback = prepare.getMockImplementation() as ((sql: string) => unknown) | undefined;
      prepare.mockImplementation((sql: string) => {
        if (sql.includes('protected_minor_account_bindings')) {
          const first = result instanceof Error ? vi.fn().mockRejectedValue(result) : vi.fn().mockResolvedValue(result);
          return { bind: vi.fn().mockReturnValue({ first, run: mockDbRun }), first, run: mockDbRun };
        }
        return fallback ? fallback(sql) : { run: mockDbRun, first: mockDbFirst, bind: vi.fn().mockReturnValue({ run: mockDbRun, first: mockDbFirst }) };
      });
    }

    function ageInsertSql(): string {
      return (ageEnv.DB!.prepare as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String(c[0])).find((sql) => sql.includes('INSERT INTO age_review_cases'))!;
    }

    // The decision log names which source proved the approval, so an audit can
    // tell a registry hit from keycast's flag.
    async function autoClearReason(): Promise<string> {
      let reason: string | undefined;
      await vi.waitFor(() => {
        reason = bindCallsFor('INSERT INTO moderation_decisions').flat()
          .find((arg): arg is string => typeof arg === 'string' && arg.startsWith('Under-16 report auto-cleared'));
        expect(reason).toBeDefined();
      }, { timeout: 2000 });
      return reason!;
    }

    it('auto-clears an account with an active protected-minor subject without asking keycast', async () => {
      routeRegistryLookup({ subject_id: '11111111-1111-4111-8111-111111111111' });
      await sendUnderageReport('registry_hit_1', 'c'.repeat(64));
      const insertSql = ageInsertSql();
      expect(insertSql).toContain("'cleared'");
      // An auto-clear observes an existing approval; it is not a new decision, so it records no
      // clear_resolution (the latest-decision rule in pendingSubjectClears counts only explicit approvals).
      expect(insertSql).not.toContain("'approved_minor'");
      expect(mockGetUserStatus).not.toHaveBeenCalled();
      expect(await autoClearReason()).toMatch(/^Under-16 report auto-cleared: verified minor via registry \(case [0-9a-f-]{36}\)$/);
    });

    it('falls back to keycast when the registry lookup throws', async () => {
      routeRegistryLookup(new Error('D1 unavailable'));
      mockGetUserStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: true });
      await sendUnderageReport('registry_throw_1', 'd'.repeat(64));
      expect(ageInsertSql()).toContain("'cleared'");
      expect(mockGetUserStatus).toHaveBeenCalled();
      expect(await autoClearReason()).toMatch(/^Under-16 report auto-cleared: verified minor via keycast \(case [0-9a-f-]{36}\)$/);
    });

    // Any failed keycast lookup reads as "not an approved minor", so a timeout here
    // could open a deadline case on a protected minor. This call must wait.
    it('asks keycast with no timeout, since a timed-out lookup would read as no approval', async () => {
      routeRegistryLookup(new Error('D1 unavailable'));
      mockGetUserStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: true });
      await sendUnderageReport('registry_throw_2', 'f'.repeat(64));
      await vi.waitFor(() => expect(mockGetUserStatus).toHaveBeenCalled(), { timeout: 2000 });
      for (const call of mockGetUserStatus.mock.calls) expect(call[2]?.timeoutMs).toBeUndefined();
    });

    it('opens a normal case when neither the registry nor keycast knows the account', async () => {
      routeRegistryLookup(null);
      mockGetUserStatus.mockResolvedValue({ success: true, status: 'active', verified_minor: false });
      await sendUnderageReport('registry_miss_1', 'e'.repeat(64));
      expect(ageInsertSql()).not.toContain("'cleared'");
    });

    it('should auto-clear age review case for verified minors', async () => {
      mockGetUserStatus.mockResolvedValue({
        success: true,
        pubkey: '5c7a5a5147fa4c2e43bfd47ae36628ea72c2c21a1ddc27ea8508c15b7158033e',
        status: 'active',
        verified_minor: true,
      });

      await ageWatcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'underage_report_2',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'Underage user report',
        tags: [
          ['p', '5c7a5a5147fa4c2e43bfd47ae36628ea72c2c21a1ddc27ea8508c15b7158033e'],
          ['l', 'NS-underageUser', 'social.nos.ontology'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));

      await vi.waitFor(() => {
        const prepareCalls = (ageEnv.DB!.prepare as ReturnType<typeof vi.fn>).mock.calls;
        const insertCall = prepareCalls.find(
          (c: unknown[]) => typeof c[0] === 'string' && c[0].includes('INSERT INTO age_review_cases')
        );
        expect(insertCall).toBeDefined();
        expect(insertCall![0]).toContain('cleared');
      }, { timeout: 2000 });
    });

    it('should attach message handler work to DO lifecycle via waitUntil', async () => {
      mockGetUserStatus.mockResolvedValue({
        success: true,
        pubkey: '994850da99c932c4af038e8ea378db25bd91d4b485532bb829b8cb504f72a9f7',
        status: 'active',
        verified_minor: false,
      });

      await ageWatcher.fetch(new Request('https://do/start', { method: 'POST' }));
      await new Promise(resolve => setTimeout(resolve, 10));

      const ws = getLastMockWebSocket();
      const reportEvent: ReportEvent = {
        id: 'lifecycle_report_1',
        pubkey: 'reporter_pubkey',
        kind: 1984,
        content: 'Underage user report',
        tags: [
          ['p', '994850da99c932c4af038e8ea378db25bd91d4b485532bb829b8cb504f72a9f7'],
          ['l', 'NS-underageUser', 'social.nos.ontology'],
          ['client', 'diVine'],
        ],
        created_at: Math.floor(Date.now() / 1000),
      };

      ws!.simulateMessage(JSON.stringify(['EVENT', 'auto-hide-reports', reportEvent]));

      await vi.waitFor(() => {
        expect((ageState.waitUntil as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);
      }, { timeout: 2000 });
    });
  });

  describe('report arrival log (#324)', () => {
    const TARGET_PK = 'c4'.repeat(32);

    function arrivalDb(opts: { failArrival?: boolean; failRefs?: boolean } = {}) {
      const arrivalBinds: unknown[][] = [];
      const metaBinds: unknown[][] = [];
      const batches: Array<Array<{ sql: string; args: unknown[] }>> = [];
      const runSql: string[] = [];
      const db = {
        prepare: vi.fn().mockImplementation((sql: string) => {
          const isArrival = sql.includes('INSERT OR IGNORE INTO report_arrivals');
          const run = vi.fn().mockImplementation(async () => {
            runSql.push(sql);
            return { success: true, meta: { changes: 1 } };
          });
          return {
            run,
            first: vi.fn().mockResolvedValue(null),
            bind: vi.fn().mockImplementation((...args: unknown[]) => {
              if (isArrival) arrivalBinds.push(args);
              if (sql.includes('report_index_meta')) metaBinds.push(args);
              return { sql, args, run, first: vi.fn().mockResolvedValue(null), all: vi.fn().mockResolvedValue({ results: [] }) };
            }),
          };
        }),
        batch: vi.fn().mockImplementation(async (statements: Array<{ sql: string; args: unknown[] }>) => {
          batches.push(statements);
          if (opts.failArrival) throw new Error('d1 down');
          if (opts.failRefs && statements.some(st => st.sql.includes('report_index_refs'))) throw new Error('refs down');
          return statements.map(() => ({ success: true, results: [] }));
        }),
      } as unknown as D1Database;
      return { db, arrivalBinds, metaBinds, batches, runSql };
    }

    function signedReport(tags: string[][]): ReportEvent {
      return finalizeEvent(
        { kind: 1984, created_at: 1, content: 'r', tags },
        generateSecretKey(),
      ) as unknown as ReportEvent;
    }

    async function feed(w: ReportWatcher, event: ReportEvent) {
      await (w as unknown as { handleReportEvent(e: ReportEvent): Promise<void> }).handleReportEvent(event);
    }

    it.each(['direct', 'unverified', 'mixed', 'post', 'child', 'threat', 'duplicate', 'mixed-case', 'mobile'])('limits automatic age contact to verified account reports (%s)', async mode => {
      const { db, runSql } = arrivalDb();
      const w = new ReportWatcher(createMockState(), createMockEnv({ DB: db, AGE_CHECK_FROM: '2026-01-01T00:00:00Z' }));
      const tags = [['p', TARGET_PK], ['report', 'NS-underageUser']];
      if (mode === 'mixed-case' || mode === 'mobile') {
        tags[0].push(mode === 'mobile' ? 'other' : 'CSAM');
        tags[1] = ['l', 'NS-underageUser', 'social.nos.ontology'];
      }
      if (mode === 'mixed') tags.push(['l', 'NS-csam', 'social.nos.ontology']);
      if (mode === 'child') tags.push(['l', 'NS-childSafety', 'social.nos.ontology']);
      if (mode === 'threat') tags.push(['l', 'credible_threats', 'MOD']);
      if (mode === 'duplicate') tags.push(['report', 'NS-childSafety']);
      if (mode === 'post') tags.push(['e', 'ab'.repeat(32)]);
      const event = JSON.parse(JSON.stringify(finalizeEvent(
        { kind: 1984, created_at: Math.floor(Date.now() / 1000), content: '', tags }, generateSecretKey(),
      )));
      if (mode === 'unverified') event.sig = '0'.repeat(128);
      await feed(w, event);
      const insert = runSql.find(sql => sql.includes('INSERT INTO age_review_cases'));
      expect(insert).toBeDefined();
      expect(insert?.includes("'queued'")).toBe(mode === 'direct' || mode === 'mobile');
    });

    it('records a verified report once, with its id and a seconds timestamp', async () => {
      const { db, arrivalBinds } = arrivalDb();
      const w = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const before = Math.floor(Date.now() / 1000);
      const event = signedReport([['p', TARGET_PK], ['report', 'spam']]);
      await feed(w, event);
      expect(arrivalBinds).toHaveLength(1);
      expect(arrivalBinds[0][0]).toBe(event.id);
      expect(arrivalBinds[0][1] as number).toBeGreaterThanOrEqual(before);
      expect(arrivalBinds[0][1] as number).toBeLessThan(before + 60);
    });

    it('records nothing for an event that fails signature verification', async () => {
      const { db, arrivalBinds } = arrivalDb();
      const w = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const event = signedReport([['p', TARGET_PK], ['report', 'spam']]);
      // Round-trip through JSON as a relay frame would: finalizeEvent marks the
      // object verified, and a spread would copy that mark past the tamper.
      await feed(w, { ...JSON.parse(JSON.stringify(event)), content: 'tampered' } as ReportEvent);
      expect(arrivalBinds).toHaveLength(0);
    });

    it('still runs auto-hide and the age-review path when the arrival write throws', async () => {
      const { db } = arrivalDb({ failArrival: true });
      const w = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const internals = w as unknown as {
        processAutoHide: (...a: unknown[]) => Promise<void>;
        createAgeReviewCase: (...a: unknown[]) => Promise<void>;
      };
      const autoHide = vi.spyOn(internals, 'processAutoHide').mockResolvedValue(undefined);
      const ageReview = vi.spyOn(internals, 'createAgeReviewCase').mockResolvedValue(undefined);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const targetEvent = 'e5'.repeat(32);
      await feed(w, signedReport([['e', targetEvent], ['p', TARGET_PK], ['l', 'NS-underageUser', 'social.nos.ontology']]));
      expect(autoHide).toHaveBeenCalledTimes(1);
      expect(ageReview).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(expect.stringMatching(/arrival/i), expect.anything());
      consoleError.mockRestore();
    });

    it('writes the arrival and the index row in one atomic batch, refs separately', async () => {
      const { db, batches, runSql } = arrivalDb();
      const w = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      await feed(w, signedReport([['p', TARGET_PK], ['report', 'spam']]));
      const first = batches.find(b => b.some(st => st.sql.includes('report_arrivals')))!;
      const sqls = first.map(st => st.sql);
      expect(sqls.filter(q => q.includes('INSERT OR IGNORE INTO report_arrivals'))).toHaveLength(1);
      expect(sqls.filter(q => q.includes('INTO report_index\n') || /INTO report_index\s*\(/.test(q))).toHaveLength(1);
      expect(sqls.some(q => q.includes('report_index_refs'))).toBe(false);
      expect(batches.some(b => b !== first && b.every(st => st.sql.includes('report_index_refs')))).toBe(true);
      expect(runSql.filter(q => q.includes('INSERT OR IGNORE INTO report_arrivals'))).toHaveLength(0);
    });

    it('records the arrival and index row for a report with 2,000 e tags, every batch within 50 statements, all refs present', async () => {
      const { db, batches } = arrivalDb();
      const w = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const tags = Array.from({ length: 2000 }, (_, i) => ['e', i.toString(16).padStart(64, '0')]);
      await feed(w, signedReport(tags));
      for (const b of batches) expect(b.length).toBeLessThanOrEqual(50);
      const all = batches.flat();
      expect(all.filter(st => st.sql.includes('INSERT OR IGNORE INTO report_arrivals'))).toHaveLength(1);
      expect(all.filter(st => /INTO report_index\s*\(/.test(st.sql))).toHaveLength(1);
      const refRows = all.filter(st => st.sql.includes('report_index_refs')).reduce((n, st) => n + st.args.length / 3, 0);
      expect(refRows).toBe(2000);
    });

    it('still records the report and runs auto-hide and age review when the refs batch throws', async () => {
      const { db, batches } = arrivalDb({ failRefs: true });
      const w = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const internals = w as unknown as {
        processAutoHide: (...a: unknown[]) => Promise<void>;
        createAgeReviewCase: (...a: unknown[]) => Promise<void>;
      };
      const autoHide = vi.spyOn(internals, 'processAutoHide').mockResolvedValue(undefined);
      const ageReview = vi.spyOn(internals, 'createAgeReviewCase').mockResolvedValue(undefined);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      await feed(w, signedReport([['e', 'e5'.repeat(32)], ['p', TARGET_PK], ['l', 'NS-underageUser', 'social.nos.ontology']]));
      const first = batches[0];
      expect(first.some(st => st.sql.includes('INSERT OR IGNORE INTO report_arrivals'))).toBe(true);
      expect(first.some(st => /INTO report_index\s*\(/.test(st.sql))).toBe(true);
      expect(consoleError).toHaveBeenCalledWith(expect.stringMatching(/refs/i), expect.anything());
      expect(autoHide).toHaveBeenCalledTimes(1);
      expect(ageReview).toHaveBeenCalledTimes(1);
      consoleError.mockRestore();
    });

    it('stamps watcher_last_alive_at on the health alarm only while connected, after the catch-up window is saved and the live subscription reached EOSE', async () => {
      const { db, metaBinds } = arrivalDb();
      const state = createMockState();
      const w = new ReportWatcher(state, createMockEnv({ DB: db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const internals = w as unknown as {
        running: boolean; ws: { readyState: number } | null; catchUpPlannedForConnection: boolean; liveSubscriptionAcked: boolean;
      };
      internals.running = true;
      internals.ws = { readyState: WebSocket.OPEN };
      internals.liveSubscriptionAcked = true;

      internals.catchUpPlannedForConnection = false;
      await w.alarm();
      expect(metaBinds).toHaveLength(0);

      // Planned, but the live subscription has not reached EOSE yet.
      internals.catchUpPlannedForConnection = true;
      internals.liveSubscriptionAcked = false;
      await w.alarm();
      expect(metaBinds).toHaveLength(0);

      internals.liveSubscriptionAcked = true;
      const before = Math.floor(Date.now() / 1000);
      await w.alarm();
      expect(metaBinds).toHaveLength(1);
      expect(metaBinds[0][0]).toBe('watcher_last_alive_at');
      expect(metaBinds[0][1] as number).toBeGreaterThanOrEqual(before);
      expect(metaBinds[0][1] as number).toBeLessThan(before + 60);

      // A closed socket is not a live listener; the alarm reconnects but must not stamp.
      metaBinds.length = 0;
      internals.ws = { readyState: WebSocket.CLOSED };
      vi.spyOn(w as unknown as { connectToRelay(): void }, 'connectToRelay').mockImplementation(() => {});
      await w.alarm();
      expect(metaBinds).toHaveLength(0);
    });

    it('stop records a deliberate-stop marker', async () => {
      const state = createMockState();
      const w = new ReportWatcher(state, createMockEnv({ DB: arrivalDb().db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      (w as unknown as { running: boolean }).running = true;
      const before = Math.floor(Date.now() / 1000);
      await w.fetch(new Request('https://do/stop', { method: 'POST' }));
      const marker = await state.storage.get<number>('report-watcher-deliberate-stop');
      expect(marker).toBeGreaterThanOrEqual(before);
      expect(marker).toBeLessThan(before + 60);
    });

    it('a failed marker write leaves /stop working: 200, watcher stopped, state persisted', async () => {
      const state = createMockState();
      const w = new ReportWatcher(state, createMockEnv({ DB: arrivalDb().db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      (w as unknown as { running: boolean }).running = true;
      const put = state.storage.put as unknown as MockInstance<(k: string, v: unknown) => Promise<void>>;
      const realPut = put.getMockImplementation()!;
      put.mockImplementation(async (key: string, value: unknown) => {
        if (key === 'report-watcher-deliberate-stop') throw new Error('storage down');
        return realPut(key, value);
      });
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await w.fetch(new Request('https://do/stop', { method: 'POST' }));
      expect(res.status).toBe(200);
      expect((w as unknown as { running: boolean }).running).toBe(false);
      expect(await state.storage.get('report-watcher-deliberate-stop')).toBeUndefined();
      expect(await state.storage.get('watcherState')).toMatchObject({ running: false });
      expect(consoleError).toHaveBeenCalledWith(expect.stringMatching(/deliberate-stop/), expect.anything());
      consoleError.mockRestore();
    });

    it('with sideEffects false records the arrival and index and skips auto-hide and age review', async () => {
      const { db, batches } = arrivalDb();
      const w = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const internals = w as unknown as {
        processAutoHide: (...a: unknown[]) => Promise<void>;
        createAgeReviewCase: (...a: unknown[]) => Promise<void>;
        handleReportEvent(e: ReportEvent, o: { sideEffects: boolean; source: string }): Promise<void>;
      };
      const autoHide = vi.spyOn(internals, 'processAutoHide').mockResolvedValue(undefined);
      const ageReview = vi.spyOn(internals, 'createAgeReviewCase').mockResolvedValue(undefined);
      await internals.handleReportEvent(
        signedReport([['e', 'e5'.repeat(32)], ['p', TARGET_PK], ['l', 'NS-underageUser', 'social.nos.ontology']]),
        { sideEffects: false, source: 'catchup' },
      );
      expect(batches.length).toBeGreaterThanOrEqual(1);
      expect(autoHide).not.toHaveBeenCalled();
      expect(ageReview).not.toHaveBeenCalled();
    });

    it('records nothing and does not throw without a DB binding', async () => {
      const w = new ReportWatcher(createMockState(), createMockEnv());
      await new Promise(resolve => setTimeout(resolve, 10));
      await expect(feed(w, signedReport([['p', TARGET_PK], ['report', 'spam']]))).resolves.toBeUndefined();
    });

    it('rethrows arrival and index batch errors for catch-up without running side effects', async () => {
      const { db } = arrivalDb({ failArrival: true });
      const w = new ReportWatcher(createMockState(), createMockEnv({ DB: db }));
      await new Promise(resolve => setTimeout(resolve, 10));
      const internals = w as unknown as {
        eventsProcessed: number;
        processAutoHide: (...a: unknown[]) => Promise<void>;
        createAgeReviewCase: (...a: unknown[]) => Promise<void>;
        handleReportEvent(e: ReportEvent, o: { source: string; preClaimed: boolean }): Promise<void>;
      };
      const autoHide = vi.spyOn(internals, 'processAutoHide').mockResolvedValue(undefined);
      const ageReview = vi.spyOn(internals, 'createAgeReviewCase').mockResolvedValue(undefined);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(
        internals.handleReportEvent(
          signedReport([['e', 'e5'.repeat(32)], ['p', TARGET_PK], ['l', 'NS-underageUser', 'social.nos.ontology']]),
          { source: 'catchup', preClaimed: true },
        ),
      ).rejects.toThrow('d1 down');
      expect(autoHide).not.toHaveBeenCalled();
      expect(ageReview).not.toHaveBeenCalled();
      expect(internals.eventsProcessed).toBe(0);
      consoleError.mockRestore();
    });
  });
});
