// ABOUTME: Tests for Zendesk sync reliability fixes
// ABOUTME: Covers parse-report regex variants and solved-ticket Zendesk payload behavior

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './index';
import { syncZendeskAfterAction, getLinkedTickets, closeTicketById } from './zendesk-sync';
import { echoedFragments } from './test-helpers/secret-echo';
import { secretsMatch } from './secret-compare';
import { __clearModeratorLoginCache } from './moderator-identity';

// The real comparison, wrapped so tests can see the webhook check goes through it.
vi.mock('./secret-compare', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./secret-compare')>();
  return { ...actual, secretsMatch: vi.fn(actual.secretsMatch) };
});

const WEBHOOK_SECRET = 'test-parse-report-secret';
const TEST_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5';
const LINKED_TICKET_ID = 926;

// A runtime ctx always has waitUntil (surviveDisconnect registers with it).
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.OPEN;
  private listeners: Map<string, Array<(event: unknown) => void>> = new Map();

  constructor(_url: string) {
    setTimeout(() => this.emit('open', {}), 0);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)!.push(listener);
  }

  send(data: string): void {
    const parsed = JSON.parse(data);
    if (parsed[0] === 'EVENT') {
      setTimeout(() => {
        this.emit('message', { data: JSON.stringify(['OK', parsed[1]?.id || 'test', true, '']) });
      }, 0);
    }
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }

  private emit(type: string, event: unknown): void {
    for (const handler of this.listeners.get(type) || []) handler(event);
  }
}

function makeEnv(overrides: Record<string, unknown> = {}) {
  return {
    NOSTR_NSEC: TEST_NSEC,
    ALLOWED_ORIGINS: 'https://relay.admin.divine.video',
    RELAY_URL: 'wss://relay.divine.video',
    ZENDESK_PARSE_REPORT_SECRET: WEBHOOK_SECRET,
    ZENDESK_SUBDOMAIN: 'rabblelabs',
    ZENDESK_API_TOKEN: 'test-token',
    ZENDESK_EMAIL: 'test@divine.video',
    ZENDESK_FIELD_CATEGORY: '14559549220879',
    ZENDESK_FIELD_ISSUE: '14560383908879',
    DB: {
      prepare: () => ({
        bind: (..._args: unknown[]) => ({
          first: async () => null,
          run: async () => ({ success: true }),
          all: async () => ({ results: [] }),
        }),
        run: async () => ({ success: true }),
        all: async () => ({ results: [] }),
        first: async () => null,
      }),
      exec: async () => ({}),
      batch: async () => [],
      dump: async () => new ArrayBuffer(0),
    },
    ...overrides,
  } as never;
}

function createMockDB(ticketIds: number[] = [LINKED_TICKET_ID]) {
  const sqlLog: { sql: string; bindings: unknown[] }[] = [];
  const linkedRows = ticketIds.map((id) => ({ ticket_id: id }));

  const db = {
    prepare: vi.fn().mockImplementation((sql: string) => ({
      bind: vi.fn().mockImplementation((...args: unknown[]) => {
        sqlLog.push({ sql, bindings: args });

        // The linked-ticket lookup: matches both the event_id and author_pubkey
        // variants, which are now case-insensitive (lower(...)) and read via .all().
        if (
          sql.includes('FROM zendesk_tickets WHERE lower(event_id)') ||
          sql.includes('FROM zendesk_tickets WHERE lower(author_pubkey)')
        ) {
          return {
            first: vi.fn().mockResolvedValue(linkedRows[0] ?? null),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
            all: vi.fn().mockResolvedValue({ results: linkedRows }),
          };
        }

        if (sql.includes('SELECT status FROM zendesk_tickets WHERE ticket_id')) {
          return {
            first: vi.fn().mockResolvedValue({ status: 'open' }),
            run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
            all: vi.fn().mockResolvedValue({ results: [] }),
          };
        }

        return {
          first: vi.fn().mockResolvedValue(null),
          run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
          all: vi.fn().mockResolvedValue({ results: [] }),
        };
      }),
      run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
      first: vi.fn().mockResolvedValue(null),
      all: vi.fn().mockResolvedValue({ results: [] }),
    })),
    exec: vi.fn().mockResolvedValue({}),
    batch: vi.fn().mockResolvedValue([]),
    dump: vi.fn().mockResolvedValue(new ArrayBuffer(0)),
  };

  return { db, sqlLog };
}

function makeParseReportRequest(description: string, ticketId = 12345) {
  return new Request('https://api-relay-prod.divine.video/api/zendesk/parse-report', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Key': WEBHOOK_SECRET,
    },
    body: JSON.stringify({ ticket_id: ticketId, description }),
  });
}

const PUBLISH_ADMIN_KEY = 'test-admin-key';

function makeResolutionPublishRequest(targetEventId: string) {
  return new Request('https://api-relay-prod.divine.video/api/publish', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': PUBLISH_ADMIN_KEY,
    },
    body: JSON.stringify({
      kind: 1985,
      content: '',
      tags: [
        ['L', 'moderation/resolution'],
        ['l', 'reviewed', 'moderation/resolution'],
        ['e', targetEventId],
      ],
    }),
  });
}

describe('handleParseReport regex', () => {
  const EVENT_ID = 'ab13eb2c66bea4cd8f538798054d23a02d5dca879401be5045b8482590e2482c';
  const PUBKEY = '92aad7891d89ec67d3527ad2d25205a342cb2c121817dde5b0e2f5af2fb37101';

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ result: true }),
      text: async () => '',
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses divine-mobile plain text format', async () => {
    const description = [
      'Content Report - NIP-56',
      '',
      `Event ID: ${EVENT_ID}`,
      `Author Pubkey: ${PUBKEY}`,
      '',
      'Violation Type: other',
    ].join('\n');

    const response = await worker.fetch(makeParseReportRequest(description), makeEnv(), ctx);
    const data = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(data.event_id).toBe(EVENT_ID);
    expect(data.author_pubkey).toBe(PUBKEY);
    expect(data.violation_type).toBe('other');
  });

  it('parses divine-web markdown bold format', async () => {
    const description = [
      `**Content Type:** video`,
      `**Reason:** violence`,
      `**Event ID:** ${EVENT_ID}`,
      `**Reported Pubkey:** ${PUBKEY}`,
      `**Content URL:** https://media.divine.video/abc`,
    ].join('\n');

    const response = await worker.fetch(makeParseReportRequest(description), makeEnv(), ctx);
    const data = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(data.event_id).toBe(EVENT_ID);
    expect(data.author_pubkey).toBe(PUBKEY);
  });

  it('parses Reported Pubkey (web) same as Author Pubkey (mobile)', async () => {
    const description = `Reported Pubkey: ${PUBKEY}\nEvent ID: ${EVENT_ID}`;

    const response = await worker.fetch(makeParseReportRequest(description), makeEnv(), ctx);
    const data = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(data.author_pubkey).toBe(PUBKEY);
  });

  it('parses multi-word violation types without crossing lines', async () => {
    const description = [
      `Event ID: ${EVENT_ID}`,
      `Violation Type: Sexual Content`,
      `Author Pubkey: ${PUBKEY}`,
    ].join('\n');

    const response = await worker.fetch(makeParseReportRequest(description), makeEnv(), ctx);
    const data = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(data.violation_type).toBe('Sexual Content');
  });

  it('returns 400 when no event_id or pubkey can be parsed', async () => {
    const description = 'This is a report with no identifiers';

    const response = await worker.fetch(makeParseReportRequest(description), makeEnv(), ctx);
    expect(response.status).toBe(400);
  });

  it('rejects requests without valid webhook key', async () => {
    const request = new Request('https://api-relay-prod.divine.video/api/zendesk/parse-report', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Key': 'wrong-secret',
      },
      body: JSON.stringify({ ticket_id: 999, description: `Event ID: ${EVENT_ID}` }),
    });

    const response = await worker.fetch(request, makeEnv(), ctx);
    expect(response.status).toBe(401);
  });
});

// REQ-responding WebSocket mock (mirrors relay-profile.test.ts) so the real
// queryRelay resolves with the given events. Used to exercise author derivation.
function mockRelay(events: Array<Record<string, unknown>>) {
  vi.spyOn(globalThis, 'WebSocket').mockImplementation((function () {
    const listeners = new Map<string, Array<(value?: unknown) => void>>();
    let subId = 'parse-report-test';
    queueMicrotask(() => {
      listeners.get('open')?.forEach((h) => h());
      for (const event of events) {
        listeners.get('message')?.forEach((h) => h({ data: JSON.stringify(['EVENT', subId, event]) }));
      }
      listeners.get('message')?.forEach((h) => h({ data: JSON.stringify(['EOSE', subId]) }));
    });
    return {
      addEventListener: (e: string, h: (value?: unknown) => void) => {
        listeners.set(e, [...(listeners.get(e) || []), h]);
      },
      send: vi.fn((payload: string) => {
        const parsed = JSON.parse(payload);
        if (parsed[0] === 'REQ') subId = parsed[1];
      }),
      close: vi.fn(),
    };
  } as unknown as typeof WebSocket));
}

describe('handleParseReport keeps secret values out of logs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs no part of the webhook key or the zendesk-named header values', async () => {
    // Synthetic random hex. No two values share an 8-character run, so a
    // match names the header it came from.
    const webhookKey = '3f9c1e7a52d84b06e1a7c9f2';
    const headerValues: Record<string, string> = {
      'X-Webhook-Key': webhookKey,
      'X-Zendesk-Webhook-Signature': '8b2d6f0a4e91c37d5a0f8e64',
      'X-Zendesk-Webhook-Signature-Timestamp': 'c47e09b3f1d26a85b9e3074c',
      'X-Zendesk-Webhook-Id': '61a5d8c2e07f93b4d2c6a1e8',
    };
    const windows = Object.values(headerValues).map(
      (v) => new Set(Array.from({ length: v.length - 7 }, (_, i) => v.slice(i, i + 8))),
    );
    for (let a = 0; a < windows.length; a++) {
      for (let b = a + 1; b < windows.length; b++) {
        expect([...windows[a]].filter((w) => windows[b].has(w))).toEqual([]);
      }
    }
    const spies = (['log', 'info', 'warn', 'error', 'debug', 'dir', 'trace', 'table'] as const)
      .map((method) => vi.spyOn(console, method).mockImplementation(() => {}));

    const request = new Request('https://api-relay-prod.divine.video/api/zendesk/parse-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headerValues },
      // No ticket_id: the handler answers 400 after verifying the key, without
      // touching the relay or Zendesk.
      body: JSON.stringify({}),
    });
    const response = await worker.fetch(request, makeEnv({ ZENDESK_PARSE_REPORT_SECRET: webhookKey }), ctx);

    expect(response.status).toBe(400);
    const logged = spies.flatMap((spy) => spy.mock.calls.flat());
    for (const value of Object.values(headerValues)) {
      expect(echoedFragments(logged, value)).toEqual([]);
    }
  });
});

describe('handleParseReport author derivation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('derives author_pubkey from the reported event when the description omits it, and lowercases ids', async () => {
    const eventId = 'e'.repeat(64);
    const author = 'a'.repeat(64);
    // Relay returns the reported event, authored by `author`.
    mockRelay([{ id: eventId, kind: 32, pubkey: author, tags: [], content: '' }]);

    // Uppercase event id in the description, and NO pubkey line.
    const description = `Event ID: ${eventId.toUpperCase()}\nReason: spam`;

    const response = await worker.fetch(makeParseReportRequest(description, 900), makeEnv(), ctx);
    const data = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(data.event_id).toBe(eventId);        // lowercased on store/return
    expect(data.author_pubkey).toBe(author);     // derived from the event
  });
});

describe('handleParseReport concurrent duplicate', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not post a second Zendesk note when its insert loses the race', async () => {
    const author = 'a'.repeat(64);
    mockRelay([]);
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
    const db = {
      prepare: (sql: string) => ({
        bind: (..._args: unknown[]) => ({
          first: async () => null,
          run: async () => ({ success: true, meta: { changes: sql.includes('INSERT INTO zendesk_tickets') ? 0 : 1 } }),
          all: async () => ({ results: [] }),
        }),
        run: async () => ({ success: true, meta: { changes: 0 } }),
        first: async () => null,
        all: async () => ({ results: [] }),
      }),
      exec: async () => ({}),
      batch: async () => [],
      dump: async () => new ArrayBuffer(0),
    };

    const response = await worker.fetch(
      makeParseReportRequest(`Author Pubkey: ${author}`, 901),
      makeEnv({ DB: db }),
      ctx,
    );

    expect(response.status).toBe(200);
    expect((await response.json() as { skipped?: boolean }).skipped).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

function makeLinkedTicketsDB(
  eventRows: Array<{ ticket_id: number; status: string }>,
  pubkeyRows: Array<{ ticket_id: number; status: string }>,
) {
  return {
    prepare: (sql: string) => ({
      bind: (..._a: unknown[]) => ({
        all: async () => {
          if (sql.includes('lower(event_id)')) return { results: eventRows };
          if (sql.includes('lower(author_pubkey)')) return { results: pubkeyRows };
          return { results: [] };
        },
        run: async () => ({ success: true }),
        first: async () => null,
      }),
      run: async () => ({ success: true }),
      all: async () => ({ results: [] }),
      first: async () => null,
    }),
  } as never;
}

describe('getLinkedTickets', () => {
  it('returns deduped linked tickets for event and/or pubkey, with agent urls', async () => {
    const db = makeLinkedTicketsDB(
      [{ ticket_id: 1, status: 'open' }, { ticket_id: 3, status: 'open' }],
      [{ ticket_id: 2, status: 'resolved' }, { ticket_id: 3, status: 'open' }],
    );
    const tickets = await getLinkedTickets(makeEnv({ DB: db }), { eventId: 'A'.repeat(64), pubkey: 'B'.repeat(64) });

    expect(tickets.map(t => t.ticket_id).sort((a, b) => a - b)).toEqual([1, 2, 3]); // 3 deduped
    expect(tickets.find(t => t.ticket_id === 1)?.url).toBe('https://rabblelabs.zendesk.com/agent/tickets/1');
    expect(tickets.find(t => t.ticket_id === 2)?.status).toBe('resolved');
  });

  it('rejects the lookup when no Zendesk subdomain can produce valid ticket links', async () => {
    const db = makeLinkedTicketsDB([{ ticket_id: 1, status: 'open' }], []);

    await expect(
      getLinkedTickets(makeEnv({ DB: db, ZENDESK_SUBDOMAIN: undefined }), { eventId: 'A'.repeat(64) }),
    ).rejects.toThrow(/subdomain is not configured/);
  });
});

describe('closeTicketById', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', MockWebSocket);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('solves the ticket in Zendesk + D1 without writing a moderation decision', async () => {
    const { db, sqlLog } = createMockDB();
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, text: async () => '' });
    vi.stubGlobal('fetch', mockFetch);

    await closeTicketById(makeEnv({ DB: db, ZENDESK_GROUP_ID: '15225535020687' }), 555, 'b'.repeat(64));

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toBe('https://rabblelabs.zendesk.com/api/v2/tickets/555');
    expect(JSON.parse(options.body as string).ticket.status).toBe('solved');

    const update = sqlLog.find(entry => entry.sql.includes('UPDATE zendesk_tickets'));
    expect(update?.sql).toContain("resolution_action = 'manual_close'");
    expect(update?.bindings).toEqual(['b'.repeat(64), 555]);

    // Zendesk-only: closing a ticket must never fabricate a content decision.
    expect(sqlLog.some(entry => entry.sql.includes('moderation_decisions'))).toBe(false);
  });

  it('throws and does NOT mark D1 resolved when the Zendesk solve fails', async () => {
    const { db, sqlLog } = createMockDB();
    const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' });
    vi.stubGlobal('fetch', mockFetch);

    await expect(
      closeTicketById(makeEnv({ DB: db }), 555, 'b'.repeat(64)),
    ).rejects.toThrow(/Zendesk solve did not succeed/);

    // A failed solve must leave the ticket open in D1 so the UI keeps the Close button.
    expect(sqlLog.some(entry => entry.sql.includes('UPDATE zendesk_tickets'))).toBe(false);
  });
});

describe('addZendeskInternalNote solve payload', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends solved status, group routing, and required custom fields for resolution actions', async () => {
    const { db, sqlLog } = createMockDB();
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ result: true }),
      text: async () => '',
    });
    vi.stubGlobal('fetch', mockFetch);

    const targetEventId = 'ab13eb2c66bea4cd8f538798054d23a02d5dca879401be5045b8482590e2482c';
    const response = await worker.fetch(
      makeResolutionPublishRequest(targetEventId),
      makeEnv({ DB: db, ZENDESK_GROUP_ID: '15225535020687', ADMIN_API_KEY: PUBLISH_ADMIN_KEY, REPORT_WATCHER: {
        idFromName: () => 'singleton',
        get: () => ({ fetch: async () => Response.json({ success: true, recorded: true }) }),
      } }),
      ctx,
    );

    expect(response.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toBe(`https://rabblelabs.zendesk.com/api/v2/tickets/${LINKED_TICKET_ID}`);
    expect(options.method).toBe('PUT');

    const payload = JSON.parse(options.body as string);
    expect(payload.ticket.status).toBe('solved');
    // Routes to the configured group (Trust & Safety), never a personal assignee.
    expect(payload.ticket.group_id).toBe(15225535020687);
    expect(payload.ticket.assignee_email).toBeUndefined();
    expect(payload.ticket.custom_fields).toEqual([
      { id: 14559549220879, value: 'trust___safety' },
      { id: 14560383908879, value: 'other_content_report' },
    ]);
    expect(payload.ticket.comment.public).toBe(false);

    const resolvedUpdate = sqlLog.find(entry => entry.sql.includes('UPDATE zendesk_tickets'));
    expect(resolvedUpdate).toBeDefined();
    expect(resolvedUpdate?.bindings).toEqual(['reviewed', expect.any(String), LINKED_TICKET_ID]);
  });

  it.each(['hide_event', 'allow_event', 'sexual_quarantine_restore', 'sexual_quarantine_remove'])('resolves a linked ticket for final human action %s', async (action) => {
    const { db, sqlLog } = createMockDB();
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, text: async () => '' });
    vi.stubGlobal('fetch', mockFetch);

    await syncZendeskAfterAction(
      makeEnv({ DB: db, ZENDESK_GROUP_ID: '15225535020687' }),
      action,
      'event',
      'ab13eb2c66bea4cd8f538798054d23a02d5dca879401be5045b8482590e2482c',
      '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e',
    );

    const payload = JSON.parse(mockFetch.mock.calls[0][1].body as string);
    expect(payload.ticket.status).toBe('solved');
    const resolvedUpdate = sqlLog.find(entry => entry.sql.includes('UPDATE zendesk_tickets'));
    expect(resolvedUpdate?.bindings).toEqual([action, expect.any(String), LINKED_TICKET_ID]);
  });

  it('closes every open ticket linked to the same target, not just the first', async () => {
    const { db, sqlLog } = createMockDB([111, 222]);
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, text: async () => '' });
    vi.stubGlobal('fetch', mockFetch);

    await syncZendeskAfterAction(
      makeEnv({ DB: db, ZENDESK_GROUP_ID: '15225535020687' }),
      'ban_pubkey',
      'pubkey',
      'a'.repeat(64),
      'b'.repeat(64),
    );

    // One Zendesk solve PUT per linked ticket.
    const putTicketIds = mockFetch.mock.calls.map(call => String(call[0]).split('/').pop());
    expect(putTicketIds.sort()).toEqual(['111', '222']);

    // One D1 resolution UPDATE per linked ticket (ticket_id is the last binding).
    const updatedIds = sqlLog
      .filter(entry => entry.sql.includes('UPDATE zendesk_tickets'))
      .map(entry => entry.bindings[entry.bindings.length - 1])
      .sort();
    expect(updatedIds).toEqual([111, 222]);
  });

  it('leaves the ticket open (no D1 resolve) when the Zendesk solve fails', async () => {
    const { db, sqlLog } = createMockDB([111]);
    const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 502, text: async () => 'down' });
    vi.stubGlobal('fetch', mockFetch);

    await syncZendeskAfterAction(
      makeEnv({ DB: db }),
      'ban_pubkey', 'pubkey', 'a'.repeat(64), 'b'.repeat(64),
    );

    // The Zendesk solve was attempted...
    expect(mockFetch).toHaveBeenCalledTimes(1);
    // ...but failed, so D1 must NOT be marked resolved — the panel keeps the Close button.
    expect(sqlLog.some(entry => entry.sql.includes('UPDATE zendesk_tickets'))).toBe(false);
  });

  it('keeps timed-out quarantine ticket delivery retryable', async () => {
    vi.useFakeTimers();
    const { db, sqlLog } = createMockDB([111]);
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    })));
    const done = vi.fn();
    void syncZendeskAfterAction(makeEnv({ DB: db }), 'sexual_quarantine_remove', 'event',
      'a'.repeat(64), 'b'.repeat(64), { timeoutMs: 3_000 }).then(done);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(done).toHaveBeenCalledOnce();
    expect(sqlLog.some(entry => entry.sql.includes('UPDATE zendesk_tickets'))).toBe(false);
  });

  it('gives each linked ticket its own timeout', async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 12 }, (_, i) => 300 + i);
    const { db, sqlLog } = createMockDB(ids);
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      setTimeout(() => resolve({ ok: true, text: async () => '' }), 40);
    })));
    // Four at a time, twelve 40ms updates run in three rounds, about 120ms:
    // longer than one 100ms timeout shared between them.
    const sync = syncZendeskAfterAction(makeEnv({ DB: db }), 'sexual_quarantine_remove', 'event',
      'a'.repeat(64), 'b'.repeat(64), { timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(120);
    await sync;
    const updatedIds = sqlLog
      .filter(entry => entry.sql.includes('UPDATE zendesk_tickets'))
      .map(entry => entry.bindings[2] as number)
      .sort((x, y) => x - y);
    expect(updatedIds).toEqual(ids);
  });
});

// The fan-out runs inside the moderation response, which the admin UI gives up
// on after 30s. These pin the bounds (#257): 4 tickets at a time, 5s per ticket
// unless the caller says otherwise, no new ticket started after 15s, and the
// credentials read once per sync rather than once per ticket.
describe('syncZendeskAfterAction bounded fan-out', () => {
  const TARGET = 'a'.repeat(64);
  const ACTOR = 'b'.repeat(64);
  const okResponse = { ok: true, text: async () => '' };

  const updatedTicketIds = (sqlLog: { sql: string; bindings: unknown[] }[]) => sqlLog
    .filter(entry => entry.sql.includes('UPDATE zendesk_tickets'))
    .map(entry => entry.bindings[entry.bindings.length - 1] as number)
    .sort((x, y) => x - y);

  // A Zendesk PUT that answers after `ms`, or rejects when its signal aborts.
  const putAfter = (ms: number) => vi.fn((_url: string, init?: RequestInit) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(okResponse), ms);
    init?.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    });
  }));

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('has at most 4 Zendesk PUTs in flight at once', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => 100 + i);
    const { db, sqlLog } = createMockDB(ids);
    let inFlight = 0;
    let maxInFlight = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
      return okResponse;
    }));

    await syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR);

    expect(maxInFlight).toBe(4);
    expect(updatedTicketIds(sqlLog)).toEqual(ids);
  });

  it('gives up on a ticket after 5s when the caller sets no timeout, and leaves it open', async () => {
    vi.useFakeTimers();
    const { db, sqlLog } = createMockDB([111]);
    const hang = vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    vi.stubGlobal('fetch', hang);
    const done = vi.fn();

    void syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR).then(done);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(hang).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(updatedTicketIds(sqlLog)).toEqual([]);
  });

  it('clears each ticket timeout once its PUT settles', async () => {
    vi.useFakeTimers();
    const { db } = createMockDB([111, 222]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okResponse));

    await syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR);

    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts no new PUT after 15s and leaves the tickets it never tried open', async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 20 }, (_, i) => 200 + i);
    const { db, sqlLog } = createMockDB(ids);
    const put = putAfter(4_000);
    vi.stubGlobal('fetch', put);
    const done = vi.fn();

    void syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR).then(done);
    await vi.advanceTimersByTimeAsync(30_000);

    // Four at a time, every 4s: rounds start at 0, 4, 8 and 12s; at 16s the
    // budget is spent, so the last four tickets are never sent.
    expect(done).toHaveBeenCalledTimes(1);
    const sent = put.mock.calls.map(call => Number(String(call[0]).split('/').pop()));
    expect(sent.sort((x, y) => x - y)).toEqual(ids.slice(0, 16));
    expect(updatedTicketIds(sqlLog)).toEqual(ids.slice(0, 16));
  });

  // The 15s runs from when the sync is called, so the ticket lookup's own time
  // counts against it. Here the lookup takes 3s: rounds start at 3, 7 and 11s,
  // and 15s has passed by the fourth.
  it('counts the time spent finding the tickets against the 15s budget', async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 20 }, (_, i) => 400 + i);
    const { db, sqlLog } = createMockDB(ids);
    const prepare = db.prepare.getMockImplementation()!;
    db.prepare.mockImplementation((sql: string) => {
      const stmt = prepare(sql);
      if (!sql.includes('FROM zendesk_tickets WHERE lower(author_pubkey)')) return stmt;
      const bind = stmt.bind;
      stmt.bind = vi.fn((...args: unknown[]) => {
        const bound = bind(...args);
        const all = bound.all;
        bound.all = vi.fn(async () => {
          await new Promise(resolve => setTimeout(resolve, 3_000));
          return all();
        });
        return bound;
      });
      return stmt;
    });
    const put = putAfter(4_000);
    vi.stubGlobal('fetch', put);
    const done = vi.fn();

    void syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR).then(done);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(done).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(12);
    expect(updatedTicketIds(sqlLog)).toEqual(ids.slice(0, 12));
  });

  // A moderator-facing caller passes the time its response must be sent by.
  // With 10s left: rounds start at 0, 4 and 8s, the third is cut off at 10s
  // rather than running its full 4s, and nothing starts after.
  it('starts no PUT after the caller deadline, and cuts a running one off at it', async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 20 }, (_, i) => 500 + i);
    const { db, sqlLog } = createMockDB(ids);
    const put = putAfter(4_000);
    vi.stubGlobal('fetch', put);
    const done = vi.fn();

    void syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR,
      { deadlineAt: Date.now() + 10_000 }).then(done);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(done).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(12);
    expect(updatedTicketIds(sqlLog)).toEqual(ids.slice(0, 8));
  });

  it('keeps the 15s budget when the caller deadline is later', async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 20 }, (_, i) => 600 + i);
    const { db, sqlLog } = createMockDB(ids);
    const put = putAfter(4_000);
    vi.stubGlobal('fetch', put);

    void syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR,
      { deadlineAt: Date.now() + 40_000 });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(put).toHaveBeenCalledTimes(16);
    expect(updatedTicketIds(sqlLog)).toEqual(ids.slice(0, 16));
  });

  it('skips D1 lookup when the caller deadline has already passed', async () => {
    const { db } = createMockDB([111]);
    const put = vi.fn().mockResolvedValue(okResponse);
    vi.stubGlobal('fetch', put);

    await syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR,
      { deadlineAt: Date.now() - 1 });

    expect(db.prepare).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('skips credentials when finding linked tickets uses the remaining time', async () => {
    vi.useFakeTimers();
    const { db, sqlLog } = createMockDB([111]);
    const prepare = db.prepare.getMockImplementation()!;
    db.prepare.mockImplementation((sql: string) => {
      const stmt = prepare(sql);
      if (sql.includes('FROM zendesk_tickets WHERE')) {
        stmt.bind.mockReturnValue({ all: async () => {
          await new Promise(resolve => setTimeout(resolve, 1_000));
          return { results: [{ ticket_id: 111 }] };
        } });
      }
      return stmt;
    });
    const token = { get: vi.fn(async () => 'test-token') };
    const put = vi.fn().mockResolvedValue(okResponse);
    vi.stubGlobal('fetch', put);

    const sync = syncZendeskAfterAction(makeEnv({ DB: db, ZENDESK_API_TOKEN: token }),
      'ban_pubkey', 'pubkey', TARGET, ACTOR, { deadlineAt: Date.now() + 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    await sync;

    expect(token.get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(updatedTicketIds(sqlLog)).toEqual([]);
  });

  it('releases the body of a successful Zendesk response', async () => {
    const { db } = createMockDB([111, 222]);
    const responses: Response[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => {
      const r = new Response(JSON.stringify({ ticket: {} }), { status: 200 });
      responses.push(r);
      return r;
    }));

    await syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR);

    expect(responses).toHaveLength(2);
    expect(responses.every(r => r.bodyUsed)).toBe(true);
  });

  // suspend_user only adds a note; nothing retries a note that was skipped.
  it('does not promise a retry when the budget runs out on a note-only action', async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 20 }, (_, i) => 700 + i);
    const { db } = createMockDB(ids);
    vi.stubGlobal('fetch', putAfter(4_000));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    void syncZendeskAfterAction(makeEnv({ DB: db }), 'suspend_user', 'pubkey', TARGET, ACTOR);
    await vi.advanceTimersByTimeAsync(30_000);

    const budgetLine = warn.mock.calls.map(c => String(c[0])).find(m => m.includes('not attempted'));
    expect(budgetLine).toBeDefined();
    expect(budgetLine).toContain('4 linked ticket(s)');
    expect(budgetLine).not.toContain('retry');
  });

  it('reads the Zendesk credentials once per sync, not once per ticket', async () => {
    const { db } = createMockDB([1, 2, 3, 4, 5]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okResponse));
    const subdomain = { get: vi.fn(async () => 'rabblelabs') };
    const token = { get: vi.fn(async () => 'test-token') };
    const email = { get: vi.fn(async () => 'test@divine.video') };

    await syncZendeskAfterAction(
      makeEnv({ DB: db, ZENDESK_SUBDOMAIN: subdomain, ZENDESK_API_TOKEN: token, ZENDESK_EMAIL: email }),
      'ban_pubkey', 'pubkey', TARGET, ACTOR,
    );

    expect(subdomain.get).toHaveBeenCalledTimes(1);
    expect(token.get).toHaveBeenCalledTimes(1);
    expect(email.get).toHaveBeenCalledTimes(1);
  });

  it('reads no credentials when the target has no linked ticket', async () => {
    const { db } = createMockDB([]);
    const token = { get: vi.fn(async () => 'test-token') };

    await syncZendeskAfterAction(makeEnv({ DB: db, ZENDESK_API_TOKEN: token }), 'ban_pubkey', 'pubkey', TARGET, ACTOR);

    expect(token.get).not.toHaveBeenCalled();
  });

  it('swallows a credentials read that throws, touching no ticket', async () => {
    const { db, sqlLog } = createMockDB([111]);
    const mockFetch = vi.fn().mockResolvedValue(okResponse);
    vi.stubGlobal('fetch', mockFetch);
    const token = { get: vi.fn(async () => { throw new Error('secrets store unavailable'); }) };

    await expect(syncZendeskAfterAction(
      makeEnv({ DB: db, ZENDESK_API_TOKEN: token }), 'ban_pubkey', 'pubkey', TARGET, ACTOR,
    )).resolves.toBeUndefined();

    expect(token.get).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(updatedTicketIds(sqlLog)).toEqual([]);
  });

  // Ticket 111 is answered first and its D1 write fails while the other PUTs are
  // still out, with more tickets than lanes. A failure that escaped its ticket
  // would stop that lane and end the sync early, before the rest are closed,
  // leaving them to finish (or not) after the response.
  it('keeps closing the other tickets when recording one resolution fails, and returns only after them', async () => {
    const ids = [111, 222, 333, 444, 555, 666];
    const { db } = createMockDB(ids);
    const recordedIds: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!String(url).endsWith('/111')) await new Promise(resolve => setTimeout(resolve, 10));
      return okResponse;
    }));
    const prepare = db.prepare.getMockImplementation()!;
    db.prepare.mockImplementation((sql: string) => {
      const stmt = prepare(sql);
      if (!sql.includes('UPDATE zendesk_tickets')) return stmt;
      const bind = stmt.bind;
      stmt.bind = vi.fn((...args: unknown[]) => {
        const bound = bind(...args);
        const id = args[args.length - 1] as number;
        const run = bound.run;
        bound.run = vi.fn(async () => {
          if (id === 111) throw new Error('D1 write failed');
          await new Promise(resolve => setTimeout(resolve, 10));
          recordedIds.push(id);
          return run();
        });
        return bound;
      });
      return stmt;
    });

    await syncZendeskAfterAction(makeEnv({ DB: db }), 'ban_pubkey', 'pubkey', TARGET, ACTOR);

    expect(recordedIds.sort((x, y) => x - y)).toEqual(ids.slice(1));
  });
});

describe('moderation response with slow or failing Zendesk updates', () => {
  const TARGET_EVENT = 'ab13eb2c66bea4cd8f538798054d23a02d5dca879401be5045b8482590e2482c';

  function publishEnv(db: unknown, overrides: Record<string, unknown> = {}) {
    return makeEnv({ DB: db, ADMIN_API_KEY: PUBLISH_ADMIN_KEY, REPORT_WATCHER: {
      idFromName: () => 'singleton',
      get: () => ({ fetch: async () => Response.json({ success: true, recorded: true }) }),
    }, ...overrides });
  }

  // Advances the fake clock, but holds it while the request is waiting only on
  // real work. NIP-98 signing hashes on Node's thread pool, whose real duration
  // must not count as request time. With no fake timer pending, nothing in the
  // request is waiting on the clock, so let the real event loop run until a
  // timer is set or the answer arrives.
  async function advanceWithIO(totalMs: number, answered: () => boolean) {
    // Worker types do not declare Node's setImmediate.
    const { setImmediate: turn } = globalThis as unknown as { setImmediate: (cb: () => void) => void };
    const nextTurn = () => new Promise<void>(resolve => turn(resolve));
    // Real time (performance is not faked). Only ends a request that hangs, and
    // before the test's own timeout, so this loop never reaches the next test's clock.
    const giveUpAt = performance.now() + 4_000;
    for (let elapsed = 0; elapsed < totalMs; elapsed += 100) {
      for (let i = 0; i < 5; i++) await nextTurn();
      while (!answered() && vi.getTimerCount() === 0) {
        if (performance.now() > giveUpAt) throw new Error('The request hung: no answer and no timer pending');
        await nextTurn();
      }
      await vi.advanceTimersByTimeAsync(100);
    }
  }

  function stubModerationFetch(slowRelay?: { method: string; delayMs: number }) {
    const zendeskSignals: Array<AbortSignal | null | undefined> = [];
    function wait(ms: number, signal: AbortSignal | null | undefined) {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const signal = input instanceof Request ? input.signal : init?.signal;
      if (url.includes('.zendesk.com/')) {
        zendeskSignals.push(signal);
        await wait(4_000, signal);
        return new Response('{}', { status: 200 });
      }
      if (slowRelay) {
        const body = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
        if (body.includes(`"method":"${slowRelay.method}"`)) await wait(slowRelay.delayMs, signal);
      }
      return Response.json({ result: true });
    }));
    return zendeskSignals;
  }

  beforeEach(() => {
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('answers success when Zendesk rejects the close, and leaves the ticket open', async () => {
    const { db, sqlLog } = createMockDB();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'down' }));

    const response = await worker.fetch(makeResolutionPublishRequest(TARGET_EVENT), publishEnv(db), ctx);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
    expect(sqlLog.some(entry => entry.sql.includes('UPDATE zendesk_tickets'))).toBe(false);
  });

  it('answers success when the credentials read throws', async () => {
    const { db } = createMockDB();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: async () => '' }));
    const token = { get: async () => { throw new Error('secrets store unavailable'); } };

    const response = await worker.fetch(makeResolutionPublishRequest(TARGET_EVENT), publishEnv(db, { ZENDESK_API_TOKEN: token }), ctx);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
  });

  // A ban can spend most of the UI's 30s at the relay before the sync starts.
  // The sync's limit runs from when the request arrived (25s), not from when
  // the sync began: with a 14s ban and 4s PUTs, rounds start at 14, 18 and 22s,
  // the third is cut off at 25s, and the moderator gets an answer then. Timed
  // from the sync instead, a fourth round would start at 26s and the answer
  // would come at 30s, when the UI has already given up.
  it('answers a slow ban by 25s from arrival, closing fewer tickets', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const ids = Array.from({ length: 20 }, (_, i) => 800 + i);
    const { db, sqlLog } = createMockDB(ids);
    const zendeskSignals = stubModerationFetch({ method: 'banpubkey', delayMs: 14_000 });
    let respondedAt: number | undefined;
    let response: Response | undefined;
    const arrival = Date.now();

    void worker.fetch(new Request('https://api-relay-prod.divine.video/api/moderate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': PUBLISH_ADMIN_KEY },
      body: JSON.stringify({ action: 'ban_pubkey', pubkey: 'a'.repeat(64), reason: 'spam' }),
    }), makeEnv({ DB: db, ADMIN_API_KEY: PUBLISH_ADMIN_KEY }), { waitUntil: vi.fn() } as unknown as ExecutionContext).then(r => {
      respondedAt = Date.now();
      response = r;
    });
    await advanceWithIO(40_000, () => response !== undefined);

    expect(response?.status).toBe(200);
    expect(respondedAt! - arrival).toBeLessThanOrEqual(25_000);
    expect(zendeskSignals).toHaveLength(12);
    expect(zendeskSignals.filter(signal => signal?.aborted)).toHaveLength(4);
    expect(sqlLog
      .filter(entry => entry.sql.includes('UPDATE zendesk_tickets'))
      .map(entry => entry.bindings[entry.bindings.length - 1] as number)
      .sort((x, y) => x - y)).toEqual(ids.slice(0, 8));
  });

  // Same limit on the resolution-label route: the human-review record takes
  // 22s, so the 4s Zendesk update is cut off at 25s from arrival, not left to
  // finish at 26s.
  it('answers a slow resolution label by 25s from arrival', async () => {
    vi.useFakeTimers();
    const { db, sqlLog } = createMockDB();
    const zendeskSignals = stubModerationFetch();
    let respondedAt: number | undefined;
    let response: Response | undefined;
    const arrival = Date.now();

    void worker.fetch(makeResolutionPublishRequest(TARGET_EVENT), publishEnv(db, { REPORT_WATCHER: {
      idFromName: () => 'singleton',
      get: () => ({ fetch: async () => {
        await new Promise(resolve => setTimeout(resolve, 22_000));
        return Response.json({ success: true, recorded: true });
      } }),
    } }), ctx).then(r => {
      respondedAt = Date.now();
      response = r;
    });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(response?.status).toBe(200);
    expect(respondedAt! - arrival).toBeLessThanOrEqual(25_000);
    expect(zendeskSignals.map(signal => signal?.aborted)).toEqual([true]);
    expect(sqlLog.some(entry => entry.sql.includes('UPDATE zendesk_tickets'))).toBe(false);
  });

  // The other moderator actions carry the same limit. Each one's own work (the
  // visibility coordinator for event actions, the unban call for allow_pubkey)
  // takes 22s, so the 4s Zendesk update is cut off at 25s from arrival.
  it.each([
    { action: 'delete_event', slow: 'coordinator' },
    { action: 'hide_event', slow: 'coordinator' },
    { action: 'allow_event', slow: 'coordinator' },
    { action: 'allow_pubkey', slow: 'unban' },
  ] as const)('answers a slow $action by 25s from arrival', async ({ action, slow }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const { db, sqlLog } = createMockDB();
    const zendeskSignals = stubModerationFetch(slow === 'unban' ? { method: 'unbanpubkey', delayMs: 22_000 } : undefined);
    const target = action === 'allow_pubkey' ? { pubkey: 'a'.repeat(64) } : { eventId: TARGET_EVENT };
    let respondedAt: number | undefined;
    let response: Response | undefined;
    const arrival = Date.now();

    void worker.fetch(new Request('https://api-relay-prod.divine.video/api/moderate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': PUBLISH_ADMIN_KEY },
      body: JSON.stringify({ action, ...target }),
    }), publishEnv(db, { REPORT_WATCHER: {
      idFromName: () => 'singleton',
      get: () => ({ fetch: async () => {
        if (slow === 'coordinator') await new Promise(resolve => setTimeout(resolve, 22_000));
        return Response.json({ success: true, recorded: true });
      } }),
    } }), { waitUntil: vi.fn() } as unknown as ExecutionContext).then(r => {
      respondedAt = Date.now();
      response = r;
    });
    await advanceWithIO(30_000, () => response !== undefined);

    expect(response?.status).toBe(200);
    expect(respondedAt! - arrival).toBeLessThanOrEqual(25_000);
    expect(zendeskSignals.map(signal => signal?.aborted)).toEqual([true]);
    expect(sqlLog.some(entry => entry.sql.includes('UPDATE zendesk_tickets'))).toBe(false);
  });

  it('answers within the per-ticket timeout when Zendesk never replies', async () => {
    vi.useFakeTimers();
    const { db } = createMockDB();
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    })));
    let response: Response | undefined;

    void worker.fetch(makeResolutionPublishRequest(TARGET_EVENT), publishEnv(db), ctx).then(r => { response = r; });
    await vi.advanceTimersByTimeAsync(5_100);

    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({ success: true });
  });
});

describe('POST /api/tickets/:id/close id validation', () => {
  const ADMIN_KEY = 'test-admin-key';

  function close(id: string) {
    const { db } = createMockDB();
    return worker.fetch(
      new Request(`https://api-relay-prod.divine.video/api/tickets/${id}/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
        body: JSON.stringify({}),
      }),
      makeEnv({ ADMIN_API_KEY: ADMIN_KEY, DB: db }),
      ctx,
    );
  }

  beforeEach(() => {
    vi.stubGlobal('WebSocket', MockWebSocket);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Number.parseInt('12abc') is 12, so before this guard the endpoint solved
  // ticket 12 for a request that named no such ticket -- a wrong-ticket close.
  // '9'.repeat(20) rounds past Number.MAX_SAFE_INTEGER into a different id.
  it.each(['12abc', '-5', '1.9', '1e5', '+7', ' 12', '1/close', 'abc', '', '9'.repeat(20)])(
    'rejects %j with 400 and never calls Zendesk',
    async (id) => {
      const mockFetch = vi.fn();
      vi.stubGlobal('fetch', mockFetch);

      const response = await close(id);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ success: false, error: 'Invalid ticket id' });
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it('accepts a plain numeric id and closes that exact ticket', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, text: async () => '' });
    vi.stubGlobal('fetch', mockFetch);

    const response = await close('926');

    expect(response.status).toBe(200);
    expect(mockFetch.mock.calls[0][0]).toBe('https://rabblelabs.zendesk.com/api/v2/tickets/926');
  });

  it('returns 404 without calling Zendesk when the ticket is not linked', async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const response = await worker.fetch(
      new Request('https://api-relay-prod.divine.video/api/tickets/927/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
        body: JSON.stringify({}),
      }),
      makeEnv({ ADMIN_API_KEY: ADMIN_KEY }),
      ctx,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: 'Linked ticket not found' });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('POST /api/tickets/:id/close moderator attribution', () => {
  const ADMIN_KEY = 'test-admin-key';
  const VERIFIED = 'b'.repeat(64);
  const CLAIMED = 'c'.repeat(64);
  // Distinctive on purpose: a short string like 'tok' could match unrelated text.
  const LOGIN_TOKEN = 'login-token-sentinel-9f3a';

  function close(body: unknown, withLogin: boolean) {
    const { db, sqlLog } = createMockDB();
    const zendeskBodies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/nostr')) {
        return new Response(JSON.stringify({ result: VERIFIED }), { status: 200 });
      }
      zendeskBodies.push(String(init?.body ?? ''));
      return { ok: true, text: async () => '' } as Response;
    }));
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY };
    if (withLogin) headers['X-Divine-Login-Token'] = LOGIN_TOKEN;
    return worker
      .fetch(
        new Request('https://api-relay-prod.divine.video/api/tickets/926/close', {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }),
        makeEnv({ ADMIN_API_KEY: ADMIN_KEY, DB: db, MODERATOR_LOGIN_URL: 'https://login.example.test' }),
        ctx,
      )
      .then((response) => ({ response, sqlLog, zendeskBodies }));
  }

  const updateOf = (sqlLog: { sql: string; bindings: unknown[] }[]) =>
    sqlLog.find((entry) => entry.sql.includes('UPDATE zendesk_tickets'));

  // The token is a credential: it must reach neither Zendesk nor a D1 row.
  const expectNoToken = (r: { sqlLog: { bindings: unknown[] }[]; zendeskBodies: string[] }) => {
    expect(JSON.stringify(r.sqlLog)).not.toContain(LOGIN_TOKEN);
    expect(r.zendeskBodies.join('\n')).not.toContain(LOGIN_TOKEN);
  };

  beforeEach(() => {
    __clearModeratorLoginCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('records the verified moderator as resolution_moderator', async () => {
    const result = await close({}, true);
    const { response, sqlLog, zendeskBodies } = result;
    expect(response.status).toBe(200);
    expectNoToken(result);
    expect(updateOf(sqlLog)?.bindings).toEqual([VERIFIED, 926]);
    expect(zendeskBodies.join('\n')).toContain(VERIFIED);
  });

  it('records null without a verified login, which reads as unknown in the note', async () => {
    const { response, sqlLog, zendeskBodies } = await close({}, false);
    expect(response.status).toBe(200);
    expect(updateOf(sqlLog)?.bindings).toEqual([null, 926]);
    expect(zendeskBodies.join('\n')).toContain('unknown');
  });

  it('ignores a body moderatorPubkey', async () => {
    const withLogin = await close({ moderatorPubkey: CLAIMED }, true);
    expect(updateOf(withLogin.sqlLog)?.bindings).toEqual([VERIFIED, 926]);
    expect(withLogin.zendeskBodies.join('\n')).not.toContain(CLAIMED);
    expectNoToken(withLogin);

    const withoutLogin = await close({ moderatorPubkey: CLAIMED }, false);
    expect(updateOf(withoutLogin.sqlLog)?.bindings).toEqual([null, 926]);
    expect(withoutLogin.zendeskBodies.join('\n')).not.toContain(CLAIMED);
  });
});

// A relay mock that holds every REQ answer until released, so a test can assert
// which lookups were in flight at the same time.
function mockRelayGated(events: Array<Record<string, unknown>>) {
  const sent: Array<Record<string, unknown>> = [];
  const pending: Array<() => void> = [];

  vi.spyOn(globalThis, 'WebSocket').mockImplementation((function () {
    const listeners = new Map<string, Array<(value?: unknown) => void>>();
    queueMicrotask(() => listeners.get('open')?.forEach((h) => h()));
    return {
      addEventListener: (e: string, h: (value?: unknown) => void) => {
        listeners.set(e, [...(listeners.get(e) || []), h]);
      },
      send: vi.fn((payload: string) => {
        const parsed = JSON.parse(payload);
        if (parsed[0] !== 'REQ') return;
        const [, subId, filter] = parsed;
        sent.push(filter);
        pending.push(() => {
          const emit = (m: unknown[]) =>
            listeners.get('message')?.forEach((h) => h({ data: JSON.stringify(m) }));
          for (const event of events) {
            const okIds = !filter.ids || filter.ids.includes(event.id);
            const okAuthors = !filter.authors || filter.authors.includes(event.pubkey);
            const okKinds = !filter.kinds || filter.kinds.includes(event.kind);
            if (okIds && okAuthors && okKinds) emit(['EVENT', subId, event]);
          }
          emit(['EOSE', subId]);
        });
      }),
      close: vi.fn(),
    };
  } as unknown as typeof WebSocket));

  return { sent, flush: () => { while (pending.length) pending.shift()!(); } };
}

describe('handleParseReport enrichment concurrency', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('overlaps the event and profile lookups when the description already names the author', async () => {
    const eventId = 'e'.repeat(64);
    const author = 'a'.repeat(64);
    const relay = mockRelayGated([
      { id: eventId, kind: 32, pubkey: author, tags: [], content: '' },
      { id: 'f'.repeat(64), kind: 0, pubkey: author, tags: [], content: '{"name":"someone"}' },
    ]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: async () => '' }));

    const description = `Event ID: ${eventId}\nAuthor Pubkey: ${author}`;
    const pending = worker.fetch(makeParseReportRequest(description, 910), makeEnv(), ctx);

    // Both relay round-trips must be in flight before either is answered. Running
    // them back to back spends ENRICHMENT_TIMEOUT_MS twice on a ticket that needs
    // no author derivation, doubling the budget sized to stay inside Zendesk's
    // webhook delivery timeout.
    await vi.waitFor(() => expect(relay.sent).toHaveLength(2));
    expect(relay.sent.map((f) => ('ids' in f ? 'event' : 'profile')).sort()).toEqual(['event', 'profile']);

    relay.flush();
    const response = await pending;
    expect(response.status).toBe(200);
    expect((await response.json() as Record<string, unknown>).author_pubkey).toBe(author);
  });

  it('still derives the author from the event when the description omits it', async () => {
    const eventId = 'b'.repeat(64);
    const author = 'c'.repeat(64);
    const relay = mockRelayGated([
      { id: eventId, kind: 32, pubkey: author, tags: [], content: '' },
      { id: 'f'.repeat(64), kind: 0, pubkey: author, tags: [], content: '{"name":"someone"}' },
    ]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: async () => '' }));

    const pending = worker.fetch(makeParseReportRequest(`Event ID: ${eventId}`, 911), makeEnv(), ctx);

    // Only the event lookup can start; the profile lookup has no author yet.
    await vi.waitFor(() => expect(relay.sent).toHaveLength(1));
    relay.flush();
    await vi.waitFor(() => expect(relay.sent).toHaveLength(2));
    relay.flush();

    const data = await (await pending).json() as Record<string, unknown>;
    expect(data.author_pubkey).toBe(author);
    expect(relay.sent[1]).toMatchObject({ authors: [author], kinds: [0] });
  });
});

describe('GET /api/tickets surfaces a lookup failure instead of an empty list', () => {
  const ADMIN_KEY = 'test-admin-key';

  it('returns 500 when D1 throws, so the panel can show "couldn\'t check" not "no ticket"', async () => {
    const throwingDb = { prepare: () => { throw new Error('D1 unavailable'); } };
    const response = await worker.fetch(
      new Request(`https://api-relay-prod.divine.video/api/tickets?event=${'e'.repeat(64)}`, {
        method: 'GET',
        headers: { 'X-Admin-Key': ADMIN_KEY },
      }),
      makeEnv({ ADMIN_API_KEY: ADMIN_KEY, DB: throwingDb }),
      ctx,
    );

    expect(response.status).toBe(500);
    expect((await response.json() as { success: boolean }).success).toBe(false);
  });

  it('returns 500 when D1 is not bound', async () => {
    const response = await worker.fetch(
      new Request(`https://api-relay-prod.divine.video/api/tickets?event=${'e'.repeat(64)}`, {
        method: 'GET',
        headers: { 'X-Admin-Key': ADMIN_KEY },
      }),
      makeEnv({ ADMIN_API_KEY: ADMIN_KEY, DB: undefined }),
      ctx,
    );

    expect(response.status).toBe(500);
    expect((await response.json() as { success: boolean }).success).toBe(false);
  });
});

describe('Zendesk webhook authentication compares in constant time', () => {
  // A body the route refuses after the gate (400), so 400 means authorized
  // and 401 means refused.
  const body = JSON.stringify({ ticket_id: 999, description: 'This is a report with no identifiers' });

  function webhookRequest(headers: Record<string, string>) {
    return new Request('https://api-relay-prod.divine.video/api/zendesk/parse-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body,
    });
  }

  async function existingWorkerSignature(timestamp: string): Promise<string> {
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${body}`));
    return btoa(String.fromCharCode(...new Uint8Array(mac)));
  }

  beforeEach(() => vi.mocked(secretsMatch).mockClear());

  it('compares the X-Webhook-Key with secretsMatch, supplied first', async () => {
    const response = await worker.fetch(webhookRequest({ 'X-Webhook-Key': WEBHOOK_SECRET }), makeEnv(), ctx);
    expect(response.status).toBe(400);
    expect(secretsMatch).toHaveBeenCalledWith(WEBHOOK_SECRET, WEBHOOK_SECRET);
  });

  it('compares a wrong-length X-Webhook-Key instead of refusing on its length', async () => {
    const response = await worker.fetch(webhookRequest({ 'X-Webhook-Key': 'short' }), makeEnv(), ctx);
    expect(response.status).toBe(401);
    expect(secretsMatch).toHaveBeenCalledWith('short', WEBHOOK_SECRET);
  });

  it('preserves acceptance of the existing worker signature format', async () => {
    const timestamp = '2026-11-04T12:00:00Z';
    const response = await worker.fetch(webhookRequest({
      'X-Zendesk-Webhook-Signature': await existingWorkerSignature(timestamp),
      'X-Zendesk-Webhook-Signature-Timestamp': timestamp,
    }), makeEnv(), ctx);
    expect(response.status).toBe(400);
  });

  it('compares the Zendesk webhook signature with secretsMatch, supplied first', async () => {
    const timestamp = '2026-11-04T12:00:00Z';
    const response = await worker.fetch(webhookRequest({
      'X-Zendesk-Webhook-Signature': 'not-the-signature',
      'X-Zendesk-Webhook-Signature-Timestamp': timestamp,
    }), makeEnv(), ctx);
    expect(response.status).toBe(401);
    expect(secretsMatch).toHaveBeenCalledWith('not-the-signature', await existingWorkerSignature(timestamp));
  });
});

describe('Zendesk age-review webhook authentication', () => {
  // age-review-reply is the one webhook route whose secret is a Secrets Store
  // binding, which the route resolves before comparing. A body with no
  // ticket_id is refused after the gate (400), so 400 means authorized and 401
  // means refused.
  const AGE_REVIEW_SECRET = 'test-age-review-secret';

  function ageReviewRequest(webhookKey: string) {
    return new Request('https://api-relay-prod.divine.video/api/zendesk/age-review-reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Key': webhookKey },
      body: JSON.stringify({}),
    });
  }

  const env = () => makeEnv({ ZENDESK_AGE_REVIEW_WEBHOOK_SECRET: { get: async () => AGE_REVIEW_SECRET } });

  beforeEach(() => vi.mocked(secretsMatch).mockClear());

  it('compares the key with the resolved secret, not the binding', async () => {
    const response = await worker.fetch(ageReviewRequest(AGE_REVIEW_SECRET), env(), ctx);
    expect(response.status).toBe(400);
    expect(secretsMatch).toHaveBeenCalledWith(AGE_REVIEW_SECRET, AGE_REVIEW_SECRET);
  });

  it('refuses a wrong key', async () => {
    const response = await worker.fetch(ageReviewRequest('wrong'), env(), ctx);
    expect(response.status).toBe(401);
    expect(secretsMatch).toHaveBeenCalledWith('wrong', AGE_REVIEW_SECRET);
  });
});
